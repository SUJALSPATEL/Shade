import type { PoolClient } from 'pg';
import { config } from '../config/env.js';
import type { JobRow } from '../db/repositories/jobs.js';
import { ApiError, errors } from '../http/errors.js';

const MILLION = 1_000_000n;
const micros = (tokens: number, rate: bigint) => (BigInt(tokens) * rate + MILLION - 1n) / MILLION;
function lockScope(tx: PoolClient, key: string) {
  return tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
}

/**
 * Reserve worst-case cost before dispatch; Postgres locks serialize concurrent spend.
 * The worker can hold credentials this process cannot see (a key set only there, or
 * a local sign-in), so a missing provider here must not skip the limit.
 *
 * Callers must already hold the document row: every path takes it before these locks.
 */
export async function reserveModelBudget(jobId: string, attempt: number, userId: string, tx: PoolClient): Promise<void> {
  const { maxTokensPerJob, inputMicrosPerMillionTokens, outputMicrosPerMillionTokens,
    globalDailyLimitMicros, accountDailyLimitMicros } = config.model;
  const rate = inputMicrosPerMillionTokens > outputMicrosPerMillionTokens
    ? inputMicrosPerMillionTokens : outputMicrosPerMillionTokens;
  const amount = micros(maxTokensPerJob, rate);
  if (rate <= 0n || globalDailyLimitMicros <= 0n || accountDailyLimitMicros <= 0n) {
    throw errors.unavailable('Model extraction is disabled until explicit pricing and daily spending limits are configured.');
  }

  const day = new Date().toISOString().slice(0, 10);
  await lockScope(tx, `shade:model-budget:global:${day}`);
  await lockScope(tx, `shade:model-budget:account:${day}:${userId}`);
  const totals = await tx.query<{ global_micros: string; account_micros: string }>(
    `SELECT
       COALESCE(sum(amount_micros), 0)::text AS global_micros,
       COALESCE(sum(amount_micros) FILTER (WHERE user_id = $2), 0)::text AS account_micros
     FROM model_budget_reservations WHERE usage_day = $1`, [day, userId],
  );
  const global = BigInt(totals.rows[0]?.global_micros ?? '0');
  const account = BigInt(totals.rows[0]?.account_micros ?? '0');
  if (global + amount > globalDailyLimitMicros || account + amount > accountDailyLimitMicros) {
    throw errors.quotaExceeded('The daily model spending limit has been reached. Try again after the UTC daily reset.');
  }
  await tx.query(
    `INSERT INTO model_budget_reservations
       (job_id, attempt, user_id, usage_day, amount_micros, input_rate_micros_per_million, output_rate_micros_per_million, state)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'RESERVED')`,
    [jobId, attempt, userId, day, amount.toString(), inputMicrosPerMillionTokens.toString(), outputMicrosPerMillionTokens.toString()],
  );
}

/**
 * Settle only with provider-reported usage. Missing usage conservatively costs the full
 * reservation. Returns the account charged, or null when nothing was reserved.
 *
 * This takes no budget lock: it changes one row, and waiting here while holding the
 * job would deadlock with a new job that holds the document and waits for the lock.
 */
export async function settleModelBudget(
  jobId: string, usage: { inputTokens: number | null; outputTokens: number | null } | null, tx: PoolClient,
): Promise<string | null> {
  const found = await tx.query<{ attempt: number; user_id: string; amount_micros: string; input_rate_micros_per_million: string; output_rate_micros_per_million: string }>(
    `SELECT attempt, user_id, amount_micros::text,
            input_rate_micros_per_million::text, output_rate_micros_per_million::text
       FROM model_budget_reservations WHERE job_id = $1 AND state = 'RESERVED' FOR UPDATE`, [jobId],
  );
  const reservation = found.rows[0];
  if (!reservation) return null;
  const charged = usage && usage.inputTokens !== null && usage.outputTokens !== null
    ? micros(usage.inputTokens, BigInt(reservation.input_rate_micros_per_million))
      + micros(usage.outputTokens, BigInt(reservation.output_rate_micros_per_million))
    : BigInt(reservation.amount_micros);
  await tx.query(
    `UPDATE model_budget_reservations SET amount_micros = $3, state = 'SETTLED', settled_at = now()
      WHERE job_id = $1 AND attempt = $2`, [jobId, reservation.attempt, charged.toString()],
  );
  return reservation.user_id;
}

/** The worker cannot call a model until the API has recorded EXTRACTING. */
const MODEL_STAGES: ReadonlySet<string | null> = new Set(['EXTRACTING', 'PERSISTING']);

/**
 * Prepares a job's next attempt. If the last one may have reached the provider it is
 * charged in full and the next needs its own reservation, so retries cannot spend past
 * the limit. False when the limit leaves no room for another attempt.
 */
export async function renewModelBudget(job: JobRow, tx: PoolClient): Promise<boolean> {
  if (!MODEL_STAGES.has(job.stage)) return true;
  await tx.query('SELECT 1 FROM documents WHERE id = $1 FOR UPDATE', [job.document_id]);
  const userId = await settleModelBudget(job.id, null, tx);
  if (!userId) return true;
  try {
    await reserveModelBudget(job.id, job.attempts + 1, userId, tx);
    return true;
  } catch (error) {
    if (error instanceof ApiError) return false;
    throw error;
  }
}

/** A queued cancellation is known not to have reached a provider; processing stays charged. */
export async function releaseQueuedModelBudget(jobId: string, tx: PoolClient): Promise<void> {
  await tx.query(
    `DELETE FROM model_budget_reservations r USING processing_jobs j
      WHERE r.job_id = $1 AND r.job_id = j.id AND j.status = 'CANCELLED' AND j.started_at IS NULL`, [jobId],
  );
}
