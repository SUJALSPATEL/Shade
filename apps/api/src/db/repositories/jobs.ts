import { newId } from '@shade/shared';
import type { JobEnvelope, JobError, JobInput, JobStage, JobStatus, Operation, ProcessingJob } from '@shade/shared';
import { query, type Queryable } from '../client.js';
import type { DocumentOwner } from './documents.js';

export interface JobRow {
  id: string;
  document_id: string;
  operation: Operation;
  status: JobStatus;
  progress: number;
  stage: JobStage | null;
  input: JobInput;
  error: JobError | null;
  metrics: Record<string, number> | null;
  engine: string | null;
  /** The current attempt, 1-based. Reports for any other attempt are refused. */
  attempts: number;
  max_attempts: number;
  worker_id: string | null;
  lease_expires_at: Date | null;
  next_attempt_at: Date;
  dispatched_at: Date | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}

export function toJob(row: JobRow): ProcessingJob {
  return {
    id: row.id,
    documentId: row.document_id,
    operation: row.operation,
    status: row.status,
    progress: Number(row.progress),
    stage: row.stage,
    error: row.error,
    attempt: row.attempts,
    maxAttempts: row.max_attempts,
    metrics: row.metrics,
    engine: row.engine,
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null,
    completedAt: row.completed_at?.toISOString() ?? null,
  };
}

const ownerColumn = (owner: DocumentOwner) => (owner.userId ? 'd.owner_user_id' : 'd.owner_session_id');

export async function createJob(
  input: { documentId: string; operation: Operation; jobInput: JobInput; maxAttempts: number },
  db: Queryable = { query },
): Promise<JobRow> {
  const result = await db.query<JobRow>(
    `INSERT INTO processing_jobs (id, document_id, operation, status, input, attempts, max_attempts)
     VALUES ($1, $2, $3, 'QUEUED', $4, 1, $5)
     RETURNING *`,
    [newId('job'), input.documentId, input.operation, JSON.stringify(input.jobInput), input.maxAttempts],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Job insert returned no row');
  return row;
}

/** An unfinished job doing exactly this work already, if there is one. */
export async function findDuplicateJob(
  input: { documentId: string; operation: Operation; jobInput: JobInput },
  db: Queryable,
): Promise<JobRow | null> {
  const result = await db.query<JobRow>(
    `SELECT * FROM processing_jobs
      WHERE document_id = $1 AND operation = $2 AND input = $3::jsonb AND status IN ('QUEUED', 'PROCESSING')
      LIMIT 1`,
    [input.documentId, input.operation, JSON.stringify(input.jobInput)],
  );
  return result.rows[0] ?? null;
}

export async function countActiveJobs(owner: DocumentOwner, db: Queryable): Promise<number> {
  const result = await db.query<{ count: string }>(
    `SELECT count(*) FROM processing_jobs j JOIN documents d ON d.id = j.document_id
      WHERE ${ownerColumn(owner)} = $1 AND j.status IN ('QUEUED', 'PROCESSING')`,
    [owner.userId ?? owner.sessionId],
  );
  return Number(result.rows[0]?.count ?? 0);
}

export async function lockJob(jobId: string, db: Queryable): Promise<JobRow | null> {
  const result = await db.query<JobRow>('SELECT * FROM processing_jobs WHERE id = $1 FOR UPDATE', [jobId]);
  return result.rows[0] ?? null;
}

export async function findJobForOwner(jobId: string, owner: DocumentOwner): Promise<JobRow | null> {
  const result = await query<JobRow>(
    `SELECT j.* FROM processing_jobs j JOIN documents d ON d.id = j.document_id
      WHERE j.id = $1 AND ${ownerColumn(owner)} = $2`,
    [jobId, owner.userId ?? owner.sessionId],
  );
  return result.rows[0] ?? null;
}

export async function listJobsForDocument(documentId: string): Promise<ProcessingJob[]> {
  const result = await query<JobRow>(
    'SELECT * FROM processing_jobs WHERE document_id = $1 ORDER BY created_at DESC LIMIT 50',
    [documentId],
  );
  return result.rows.map(toJob);
}

export async function listJobs(input: {
  owner: DocumentOwner;
  documentId?: string;
  status?: JobStatus;
  limit: number;
}): Promise<ProcessingJob[]> {
  const result = await query<JobRow>(
    `SELECT j.* FROM processing_jobs j JOIN documents d ON d.id = j.document_id
      WHERE ${ownerColumn(input.owner)} = $1
        AND ($3::text IS NULL OR j.document_id = $3)
        AND ($4::text IS NULL OR j.status = $4)
      ORDER BY j.created_at DESC
      LIMIT $2`,
    [input.owner.userId ?? input.owner.sessionId, input.limit, input.documentId ?? null, input.status ?? null],
  );
  return result.rows.map(toJob);
}

/* ── Worker transitions. Each names the attempt it speaks for. ───────────── */

/** Claims the attempt. Repeating a claim whose reply was lost succeeds again. */
export async function claimJob(input: { jobId: string; attempt: number; workerId: string; leaseSeconds: number }): Promise<JobRow | null> {
  const result = await query<JobRow>(
    `UPDATE processing_jobs
        SET status = 'PROCESSING', worker_id = $3, stage = COALESCE(stage, 'ACCEPTED'),
            started_at = COALESCE(started_at, now()), lease_expires_at = now() + make_interval(secs => $4)
      WHERE id = $1 AND attempts = $2
        AND (status = 'QUEUED' OR (status = 'PROCESSING' AND worker_id = $3))
      RETURNING *`,
    [input.jobId, input.attempt, input.workerId, input.leaseSeconds],
  );
  return result.rows[0] ?? null;
}

/** Extends the lease, with progress if given. False when the attempt no longer owns the job. */
export async function renewLease(input: {
  jobId: string;
  attempt: number;
  leaseSeconds: number;
  progress?: number;
  stage?: JobStage;
}): Promise<boolean> {
  const result = await query(
    `UPDATE processing_jobs
        SET lease_expires_at = now() + make_interval(secs => $3),
            progress = GREATEST(progress, COALESCE($4, progress)), stage = COALESCE($5, stage)
      WHERE id = $1 AND attempts = $2 AND status = 'PROCESSING'`,
    [input.jobId, input.attempt, input.leaseSeconds, input.progress ?? null, input.stage ?? null],
  );
  return result.rowCount === 1;
}

export async function markJobCompleted(
  input: { jobId: string; metrics: Record<string, number>; engine: string },
  db: Queryable,
): Promise<JobRow> {
  const result = await db.query<JobRow>(
    `UPDATE processing_jobs
        SET status = 'COMPLETED', progress = 100, stage = 'DONE', metrics = $2, engine = $3,
            completed_at = now(), started_at = COALESCE(started_at, now()), error = NULL, lease_expires_at = NULL
      WHERE id = $1
      RETURNING *`,
    [input.jobId, JSON.stringify(input.metrics), input.engine],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Completed job vanished');
  return row;
}

/** Ends the job. A FAILED row is the dead letter: its input and error stay on record. */
export async function markJobEnded(
  jobId: string,
  status: 'FAILED' | 'CANCELLED',
  error: JobError | null,
  db: Queryable,
): Promise<void> {
  await db.query(
    `UPDATE processing_jobs
        SET status = $2, error = $3, completed_at = now(), lease_expires_at = NULL
      WHERE id = $1`,
    [jobId, status, error ? JSON.stringify(error) : null],
  );
}

/** Moves the job to its next attempt, which also refuses any late report from this one. */
export async function requeueJob(
  jobId: string,
  error: JobError,
  options: { delaySeconds: number; extraAttempts: number },
  db: Queryable,
): Promise<void> {
  await db.query(
    `UPDATE processing_jobs
        SET status = 'QUEUED', attempts = attempts + 1, error = $2, progress = 0, stage = NULL, worker_id = NULL,
            max_attempts = max_attempts + $4, lease_expires_at = NULL, dispatched_at = NULL,
            next_attempt_at = now() + make_interval(secs => $3)
      WHERE id = $1`,
    [jobId, JSON.stringify(error), options.delaySeconds, options.extraAttempts],
  );
}

/* ── Scheduler ───────────────────────────────────────────────────────────── */

/**
 * Hands due jobs to `send`. Rows stay locked while they are sent, so parallel
 * API instances never send the same one, and a failed send leaves them due.
 */
export async function dispatchDueJobs(
  input: { jobId?: string; limit: number; includeLost: boolean },
  send: (envelopes: JobEnvelope[]) => Promise<void>,
  db: Queryable,
): Promise<number> {
  const result = await db.query<
    JobRow & { filename: string; mime_type: string; size_bytes: string; source_key: string | null; source_sha256: string | null; parse_key: string | null }
  >(
    `SELECT j.*, d.filename, d.mime_type, d.size_bytes, d.source_sha256,
            CASE WHEN d.source_deleted_at IS NULL THEN d.storage_key END AS source_key,
            (SELECT a.storage_key FROM artifacts a
              WHERE a.job_id = d.parse_job_id AND a.type = 'JSON' AND a.label = 'document') AS parse_key
       FROM processing_jobs j JOIN documents d ON d.id = j.document_id
      WHERE j.status = 'QUEUED' AND j.next_attempt_at <= now()
        AND (j.dispatched_at IS NULL OR ($3 AND j.dispatched_at < now() - interval '2 minutes'))
        AND ($1::text IS NULL OR j.id = $1)
      ORDER BY j.next_attempt_at
      LIMIT $2
      FOR UPDATE OF j SKIP LOCKED`,
    [input.jobId ?? null, input.limit, input.includeLost],
  );
  if (result.rows.length === 0) return 0;
  await send(
    result.rows.map((row) => ({
      protocolVersion: 2,
      jobId: row.id,
      documentId: row.document_id,
      operation: row.operation,
      input: row.input,
      document: {
        filename: row.filename,
        mimeType: row.mime_type,
        sizeBytes: Number(row.size_bytes),
        sourceSha256: row.source_sha256,
        storageKey: row.source_key,
        parseKey: row.parse_key,
      },
      attempt: row.attempts,
      enqueuedAt: new Date().toISOString(),
    })),
  );
  await db.query('UPDATE processing_jobs SET dispatched_at = now() WHERE id = ANY($1)', [result.rows.map((row) => row.id)]);
  return result.rows.length;
}

/** Whole seconds until the next requeued job comes due, or null when none is waiting. */
export async function secondsUntilNextRetry(): Promise<number | null> {
  const result = await query<{ seconds: number | null }>(
    `SELECT ceil(extract(epoch FROM min(next_attempt_at) - now()))::int AS seconds FROM processing_jobs
      WHERE status = 'QUEUED' AND dispatched_at IS NULL AND next_attempt_at > now()`,
  );
  return result.rows[0]?.seconds ?? null;
}

export async function findExpiredLeases(limit: number): Promise<Array<{ id: string; attempts: number }>> {
  const result = await query<{ id: string; attempts: number }>(
    `SELECT id, attempts FROM processing_jobs
      WHERE status = 'PROCESSING' AND lease_expires_at < now()
      ORDER BY lease_expires_at LIMIT $1`,
    [limit],
  );
  return result.rows;
}

export async function jobExists(jobId: string): Promise<boolean> {
  return (await query('SELECT 1 FROM processing_jobs WHERE id = $1', [jobId])).rowCount === 1;
}

/** Loads the current durable job payload for a one-shot worker. */
export async function findJobEnvelope(jobId: string, db: Queryable = { query }): Promise<JobEnvelope | null> {
  const result = await db.query<JobRow & { filename: string; mime_type: string; size_bytes: string; source_key: string | null; source_sha256: string | null; parse_key: string | null }>(
    `SELECT j.*, d.filename, d.mime_type, d.size_bytes, d.source_sha256,
            CASE WHEN d.source_deleted_at IS NULL THEN d.storage_key END AS source_key,
            (SELECT a.storage_key FROM artifacts a
              WHERE a.job_id = d.parse_job_id AND a.type = 'JSON' AND a.label = 'document') AS parse_key
       FROM processing_jobs j JOIN documents d ON d.id = j.document_id
      WHERE j.id = $1 AND j.status = 'QUEUED' AND j.next_attempt_at <= now()`,
    [jobId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    protocolVersion: 2, jobId: row.id, documentId: row.document_id, operation: row.operation, input: row.input,
    document: { filename: row.filename, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes), sourceSha256: row.source_sha256, storageKey: row.source_key, parseKey: row.parse_key },
    attempt: row.attempts, enqueuedAt: new Date().toISOString(),
  };
}
