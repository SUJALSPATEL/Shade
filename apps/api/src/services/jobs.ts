import {
  DEFAULT_PARSE_INPUT,
  JOB_ERROR_CODES,
  JsonSchemaError,
  OPERATION_LABELS,
  fieldsFromJsonSchema,
  storageKeys,
} from '@shade/shared';
import type {
  ActivityType,
  ArtifactReport,
  JobCompleteReport,
  JobError,
  JobErrorCode,
  JobFailReport,
  JobInput,
  JobProgressReport,
  JobStartResponse,
  Operation,
  SplitJobInput,
} from '@shade/shared';
import { extractInputSchema, type OperationInputs } from '@shade/shared/contracts';
import type { PoolClient } from 'pg';
import { config } from '../config/env.js';
import { query, withTransaction } from '../db/client.js';
import { recordActivity } from '../db/repositories/activities.js';
import { insertArtifacts } from '../db/repositories/artifacts.js';
import {
  findDocumentRowById,
  lockDocument,
  markDocumentParsed,
  reflectJobStatus,
  scheduleSourceDeletion,
  type DocumentOwner,
} from '../db/repositories/documents.js';
import {
  claimJob,
  countActiveJobs,
  createJob as insertJob,
  dispatchDueJobs,
  findDuplicateJob,
  findExpiredLeases,
  findJobForOwner,
  lockJob,
  markJobCompleted,
  markJobEnded,
  renewLease,
  requeueJob,
  secondsUntilNextRetry,
  type JobRow,
} from '../db/repositories/jobs.js';
import { consumeAnonymousQuota, refundAnonymousQuota } from '../auth/sessions.js';
import { consumeAnonymousAddressQuota } from '../auth/anonymous-usage.js';
import { errors } from '../http/errors.js';
import type { JobDispatcher } from '../queue/dispatcher.js';
import { getStorage } from '../storage/index.js';
import { buildSplitResult, readParseResult } from './artifacts.js';
import { sweepSources } from './sources.js';
import { releaseQueuedModelBudget, renewModelBudget, reserveModelBudget, settleModelBudget } from './model-budget.js';

/**
 * The job lifecycle. Every transition is a row-locked change in PostgreSQL, and
 * each worker report is checked against the attempt it speaks for:
 *
 *   QUEUED ──claim──▶ PROCESSING ──complete──▶ COMPLETED
 *     ▲                  │  │
 *     └──retry, backoff──┘  └──▶ FAILED        cancel: QUEUED | PROCESSING ▶ CANCELLED
 */

export function resolveJobInput(operation: Operation, inputs: OperationInputs): JobInput {
  switch (operation) {
    case 'PARSE':
      return { ...DEFAULT_PARSE_INPUT, ...inputs.parseInput };
    case 'EXTRACT': {
      const input = inputs.extractInput;
      if (!input) throw errors.validation({ extractInput: 'Provide the fields to extract.' });
      if (input.fields) return { schemaName: input.schemaName, fields: input.fields };
      try {
        const fields = fieldsFromJsonSchema(input.jsonSchema);
        // The same limits apply to fields that arrive as JSON Schema.
        const checked = extractInputSchema.safeParse({ schemaName: input.schemaName, fields });
        if (!checked.success) throw new JsonSchemaError(checked.error.issues[0]?.message ?? 'Unsupported schema.');
        return { schemaName: input.schemaName, fields };
      } catch (error) {
        if (error instanceof JsonSchemaError) throw errors.validation({ 'extractInput.jsonSchema': error.message });
        throw error;
      }
    }
    case 'SPLIT':
      if (!inputs.splitInput) throw errors.validation({ splitInput: 'Describe what you want to find.' });
      return inputs.splitInput;
    case 'CLASSIFY':
      if (!inputs.classifyInput) throw errors.validation({ classifyInput: 'Provide the classes to choose from.' });
      return inputs.classifyInput;
  }
}

export async function createJobForDocument(input: {
  documentId: string;
  owner: DocumentOwner;
  operation: Operation;
  jobInput: JobInput;
  dispatcher: JobDispatcher;
  clientAddress: string;
}): Promise<JobRow> {
  const { owner, operation, jobInput } = input;
  const { job, parseKey } = await withTransaction(async (tx) => {
    const document = await lockDocument(input.documentId, owner, tx);
    if (!document) throw errors.notFound('Document');

    if (!owner.userId && (operation === 'EXTRACT' || operation === 'CLASSIFY')) {
      throw errors.unauthenticated('Sign in to use Extract or Classify.');
    }

    // A double click or a client retry gets the job already doing this work.
    const duplicate = await findDuplicateJob({ documentId: document.id, operation, jobInput }, tx);
    if (duplicate) return { job: duplicate, parseKey: null };

    if ((operation === 'PARSE' || !document.parse_job_id) && document.source_deleted_at) throw errors.sourceExpired();
    if ((await countActiveJobs(owner, tx)) >= config.jobs.maxActivePerOwner) {
      throw errors.rateLimited(`You have ${config.jobs.maxActivePerOwner} unfinished jobs. Wait for some to finish.`);
    }
    if (!owner.userId && !(await consumeAnonymousQuota(owner.sessionId ?? '', config.auth.anonymousJobQuota, tx))) {
      throw errors.quotaExceeded('You have used your free preview. Create an account to keep processing documents.');
    }
    if (!owner.userId && !(await consumeAnonymousAddressQuota(input.clientAddress, config.auth.anonymousDailyJobQuota, tx))) {
      throw errors.quotaExceeded('The daily free usage limit for this network has been reached. Sign in to continue.');
    }

    const created = await insertJob(
      { documentId: document.id, operation, jobInput, maxAttempts: config.jobs.maxAttempts },
      tx,
    );
    if ((operation === 'EXTRACT' || operation === 'CLASSIFY') && owner.userId) {
      await reserveModelBudget(created.id, created.attempts, owner.userId, tx);
    }
    await reflectJobStatus(document.id, 'QUEUED', tx);
    await recordActivity(
      {
        userId: owner.userId,
        projectId: document.project_id,
        documentId: document.id,
        jobId: created.id,
        type: 'JOB_STARTED',
        message: `${OPERATION_LABELS[operation]} started on ${document.filename}`,
      },
      tx,
    );
    const parse = document.parse_job_id
      ? await tx.query<{ storage_key: string }>(
          "SELECT storage_key FROM artifacts WHERE job_id = $1 AND type = 'JSON' AND label = 'document'",
          [document.parse_job_id],
        )
      : null;
    return { job: created, parseKey: parse?.rows[0]?.storage_key ?? null };
  });

  // Searching a parsed document takes milliseconds; it needs no worker.
  if (operation === 'SPLIT' && parseKey) return completeSplitNow(job, parseKey);

  await dispatchNow(job.id, input.dispatcher);
  return job;
}

const UNSENT_JOB_RECOVERY_SECONDS = 60;

/** Best effort: if the queue is down the job stays due and maintenance sends it. */
async function dispatchNow(jobId: string, dispatcher: JobDispatcher): Promise<void> {
  await withTransaction((tx) =>
    dispatchDueJobs({ jobId, limit: 1, includeLost: false }, (envelopes) => dispatcher.send(envelopes), tx),
  ).catch(() => {
    // Not awaited: the caller should not wait for a second failure.
    void dispatcher.scheduleRetryRecovery?.(UNSENT_JOB_RECOVERY_SECONDS).catch(() => undefined);
  });
}

async function writeSplitResult(job: JobRow, parseKey: string): Promise<{ report: ArtifactReport; chunkCount: number }> {
  const input = job.input as SplitJobInput;
  const parse = await readParseResult(parseKey);
  const body = JSON.stringify(buildSplitResult(parse, input.query, input.limit));
  const storageKey = `${storageKeys.jobPrefix(job.document_id, job.id)}split.json`;
  const mimeType = 'application/json; charset=utf-8';
  const stored = await getStorage().put({ key: storageKey, body, contentType: mimeType });
  return {
    report: { type: 'JSON', storageKey, mimeType, sizeBytes: stored.sizeBytes, label: 'split' },
    chunkCount: parse.chunks.length,
  };
}

async function completeSplitNow(job: JobRow, parseKey: string): Promise<JobRow> {
  try {
    const { report, chunkCount } = await writeSplitResult(job, parseKey);
    return await withTransaction(async (tx) => {
      await insertArtifacts({ documentId: job.document_id, jobId: job.id, artifacts: [report] }, tx);
      const done = await markJobCompleted({ jobId: job.id, metrics: { chunkCount }, engine: 'shade-api' }, tx);
      await recordCompletion(done, tx);
      return done;
    });
  } catch (error) {
    await withTransaction((tx) =>
      settleFailure(job, { code: 'INTERNAL_ERROR', message: 'The search could not be completed.', retryable: false }, tx),
    );
    throw error;
  }
}

/* ── Worker reports ──────────────────────────────────────────────────────── */

export async function startJob(jobId: string, input: { attempt: number; workerId: string }): Promise<JobStartResponse> {
  const { leaseSeconds } = config.worker;
  const job = await claimJob({ jobId, ...input, leaseSeconds });
  if (job) await reflectJobStatus(job.document_id, 'PROCESSING');
  return { claimed: job !== null, leaseSeconds };
}

export async function heartbeat(jobId: string, report: { attempt: number } & Partial<JobProgressReport>): Promise<void> {
  const renewed = await renewLease({
    jobId,
    attempt: report.attempt,
    leaseSeconds: config.worker.leaseSeconds,
    progress: report.progress === undefined ? undefined : Math.round(Math.min(99, report.progress)),
    stage: report.stage,
  });
  if (!renewed) throw superseded();
}

const superseded = () => errors.conflict('This attempt no longer owns the job.');

async function lockAttempt(jobId: string, attempt: number, tx: PoolClient): Promise<JobRow> {
  const job = await lockJob(jobId, tx);
  if (!job || job.attempts !== attempt || job.status !== 'PROCESSING') throw superseded();
  return job;
}

export async function completeJob(jobId: string, report: JobCompleteReport): Promise<void> {
  const found = await query<JobRow>('SELECT * FROM processing_jobs WHERE id = $1', [jobId]);
  const current = found.rows[0];
  if (current?.status === 'COMPLETED' && current.attempts === report.attempt) return; // the reply was lost
  if (!current || current.attempts !== report.attempt || current.status !== 'PROCESSING') throw superseded();

  const artifacts = [...report.artifacts];
  await assertArtifactsStored(current, artifacts);
  if (current.operation === 'SPLIT') {
    const parseKey =
      artifacts.find((artifact) => artifact.type === 'JSON' && artifact.label === 'document')?.storageKey ??
      (await currentParseKey(current.document_id));
    if (!parseKey) throw errors.validation({ artifacts: 'A split needs a parsed document.' });
    artifacts.push((await writeSplitResult(current, parseKey)).report);
  }

  await withTransaction(async (tx) => {
    const job = await lockAttempt(jobId, report.attempt, tx);
    await insertArtifacts({ documentId: job.document_id, jobId, artifacts }, tx);
    const { inputTokens, outputTokens, ...counts } = report.metrics;
    await settleModelBudget(jobId, {
      inputTokens: inputTokens ?? null,
      outputTokens: outputTokens ?? null,
    }, tx);
    const done = await markJobCompleted(
      {
        jobId,
        engine: `${report.metadata.engine}@${report.metadata.version}`,
        metrics: {
          ...counts,
          durationMs: Math.round(report.metadata.durationMs),
          ...(inputTokens != null ? { inputTokens } : {}),
          ...(outputTokens != null ? { outputTokens } : {}),
        },
      },
      tx,
    );
    if (artifacts.some((artifact) => artifact.type === 'JSON' && artifact.label === 'document')) {
      await markDocumentParsed(
        {
          documentId: job.document_id,
          jobId,
          pageCount: report.document.pageCount,
          title: report.document.title ?? null,
          summary: report.document.summary ?? null,
        },
        tx,
      );
    }
    await scheduleSourceDeletion(job.document_id, config.sourceRetention.afterSuccess, tx);
    await recordCompletion(done, tx);
  });
  // The result is safe now, so the upload can go. Anything missed is swept later.
  await sweepSources({ documentId: current.document_id }).catch(() => undefined);
}

async function currentParseKey(documentId: string): Promise<string | null> {
  const result = await query<{ storage_key: string }>(
    `SELECT a.storage_key FROM documents d JOIN artifacts a ON a.job_id = d.parse_job_id
      WHERE d.id = $1 AND a.type = 'JSON' AND a.label = 'document'`,
    [documentId],
  );
  return result.rows[0]?.storage_key ?? null;
}

/** A worker may only report files under its own job, and the ones we read back must exist. */
async function assertArtifactsStored(job: JobRow, artifacts: ArtifactReport[]): Promise<void> {
  const prefix = storageKeys.jobPrefix(job.document_id, job.id);
  const outside = artifacts.find((artifact) => !artifact.storageKey.startsWith(prefix));
  if (outside) throw errors.validation({ artifacts: `${outside.storageKey} is outside this job's folder.` });
  const checked = artifacts.filter((artifact) => artifact.type === 'JSON' || artifact.type === 'MARKDOWN');
  const heads = await Promise.all(checked.map((artifact) => getStorage().head(artifact.storageKey)));
  const missing = checked.find((_, index) => !heads[index]);
  if (missing) throw errors.validation({ artifacts: `${missing.storageKey} is not in storage.` });
}

export async function failJob(jobId: string, report: JobFailReport): Promise<boolean> {
  const code = (JOB_ERROR_CODES as readonly string[]).includes(report.error.code)
    ? (report.error.code as JobErrorCode)
    : 'PROCESSOR_ERROR';
  return withTransaction(async (tx) => {
    const job = await lockAttempt(jobId, report.attempt, tx);
    return settleFailure(job, { ...report.error, code }, tx);
  });
}

const RETRY_BASE_SECONDS = 5;
const RETRY_MAX_SECONDS = 15 * 60;
const MAX_ATTEMPTS_WITH_HANDOVERS = 20;

/** Retries with exponential backoff while attempts remain; otherwise the job fails for good. */
async function settleFailure(job: JobRow, error: JobError, tx: PoolClient): Promise<boolean> {
  // A worker being replaced is not a sign of trouble: hand the job over at once,
  // and do not count it. The ceiling stops a job from being passed on for ever.
  const handover = error.code === 'WORKER_SHUTDOWN' && job.max_attempts < MAX_ATTEMPTS_WITH_HANDOVERS;
  const retry = error.retryable && (handover || job.attempts < job.max_attempts);
  if (retry && !(await renewModelBudget(job, tx))) {
    error = { ...error, message: 'The daily model spending limit left no room to retry this job.', retryable: false };
  } else if (retry) {
    const backoff = Math.min(
      RETRY_MAX_SECONDS,
      RETRY_BASE_SECONDS * 4 ** (job.attempts - 1) * (1 + Math.random() * 0.25),
    );
    await requeueJob(job.id, error, { delaySeconds: handover ? 0 : backoff, extraAttempts: handover ? 1 : 0 }, tx);
    await reflectJobStatus(job.document_id, 'QUEUED', tx);
    return true;
  }
  await markJobEnded(job.id, 'FAILED', error, tx);
  await settleModelBudget(job.id, null, tx);
  await reflectJobStatus(job.document_id, 'FAILED', tx);
  await scheduleSourceDeletion(job.document_id, config.sourceRetention.afterFailure, tx);
  const document = await findDocumentRowById(job.document_id, tx);
  if (document?.owner_session_id) await refundAnonymousQuota(document.owner_session_id, tx);
  await recordActivity(
    {
      userId: document?.owner_user_id ?? null,
      projectId: document?.project_id ?? null,
      documentId: job.document_id,
      jobId: job.id,
      type: 'JOB_FAILED',
      message: `${OPERATION_LABELS[job.operation]} failed for ${document?.filename ?? 'document'}`,
    },
    tx,
  );
  return false;
}

const COMPLETION: Record<Operation, { type: ActivityType; verb: string }> = {
  PARSE: { type: 'DOCUMENT_PARSED', verb: 'Parsed' },
  EXTRACT: { type: 'DOCUMENT_EXTRACTED', verb: 'Extracted fields from' },
  SPLIT: { type: 'DOCUMENT_SPLIT', verb: 'Searched' },
  CLASSIFY: { type: 'DOCUMENT_CLASSIFIED', verb: 'Classified' },
};

async function recordCompletion(job: JobRow, tx: PoolClient): Promise<void> {
  await reflectJobStatus(job.document_id, 'READY', tx);
  const document = await findDocumentRowById(job.document_id, tx);
  const { type, verb } = COMPLETION[job.operation];
  await recordActivity(
    {
      userId: document?.owner_user_id ?? null,
      projectId: document?.project_id ?? null,
      documentId: job.document_id,
      jobId: job.id,
      type,
      message: `${verb} ${document?.filename ?? 'document'}`,
    },
    tx,
  );
}

/* ── Owner actions ───────────────────────────────────────────────────────── */

/** Stops a job. A worker already on it learns at its next report and drops the work. */
export async function cancelJob(jobId: string, owner: DocumentOwner): Promise<JobRow> {
  if (!(await findJobForOwner(jobId, owner))) throw errors.notFound('Job');
  await withTransaction(async (tx) => {
    const job = await lockJob(jobId, tx);
    if (!job) throw errors.notFound('Job');
    if (job.status === 'CANCELLED') return;
    if (job.status === 'COMPLETED' || job.status === 'FAILED') throw errors.conflict('This job has already finished.');
    await markJobEnded(jobId, 'CANCELLED', null, tx);
    await releaseQueuedModelBudget(jobId, tx);
    await reflectJobStatus(job.document_id, 'UPLOADED', tx);
    await scheduleSourceDeletion(job.document_id, config.sourceRetention.afterFailure, tx);
    if (owner.sessionId && !owner.userId && !job.started_at) await refundAnonymousQuota(owner.sessionId, tx);
    const document = await findDocumentRowById(job.document_id, tx);
    await recordActivity(
      {
        userId: owner.userId,
        projectId: document?.project_id ?? null,
        documentId: job.document_id,
        jobId,
        type: 'JOB_CANCELLED',
        message: `${OPERATION_LABELS[job.operation]} cancelled for ${document?.filename ?? 'document'}`,
      },
      tx,
    );
  });
  const updated = await findJobForOwner(jobId, owner);
  if (!updated) throw errors.notFound('Job');
  return updated;
}

/** Runs a finished job's work again as a new job, keeping the old one on record. */
export async function retryJob(jobId: string, owner: DocumentOwner, dispatcher: JobDispatcher, clientAddress: string): Promise<JobRow> {
  const job = await findJobForOwner(jobId, owner);
  if (!job) throw errors.notFound('Job');
  if (job.status !== 'FAILED' && job.status !== 'CANCELLED') {
    throw errors.conflict('Only failed or cancelled jobs can be retried.');
  }
  return createJobForDocument({
    documentId: job.document_id, owner, operation: job.operation, jobInput: job.input, dispatcher, clientAddress,
  });
}

/* ── Scheduler ───────────────────────────────────────────────────────────── */

/** Takes jobs back from workers that stopped reporting. */
export async function recoverExpiredLeases(): Promise<number> {
  let recovered = 0;
  for (const { id, attempts } of await findExpiredLeases(100)) {
    await withTransaction(async (tx) => {
      const job = await lockJob(id, tx);
      const expired = job?.lease_expires_at && job.lease_expires_at.getTime() < Date.now();
      if (!job || job.status !== 'PROCESSING' || job.attempts !== attempts || !expired) return;
      await settleFailure(
        job,
        { code: 'PROCESSOR_TIMEOUT', message: 'The worker processing this document stopped responding.', retryable: true },
        tx,
      );
      recovered += 1;
    });
  }
  return recovered;
}

/** Sends jobs that are due. With an empty queue, also re-sends ones whose delivery was lost. */
export async function dispatchDue(dispatcher: JobDispatcher): Promise<number> {
  return withTransaction((tx) =>
    dispatchDueJobs({ limit: 100, includeLost: true }, (envelopes) => dispatcher.send(envelopes), tx),
  );
}

/**
 * Gets requeued jobs moving again: sends the ones that are due and, where the API
 * runs no timer, arranges one maintenance run for when the next one comes due.
 */
export async function resumeRetries(dispatcher: JobDispatcher): Promise<void> {
  try {
    await dispatchDue(dispatcher);
  } finally {
    await scheduleNextRetry(dispatcher);
  }
}

/** Jobs already due are left out: one that cannot be sent must not keep itself being retried for ever. */
export async function scheduleNextRetry(dispatcher: JobDispatcher): Promise<number> {
  if (!dispatcher.scheduleRetryRecovery) return 0;
  const seconds = await secondsUntilNextRetry();
  if (seconds === null) return 0;
  await dispatcher.scheduleRetryRecovery(seconds);
  return 1;
}
