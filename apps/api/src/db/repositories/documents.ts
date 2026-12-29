import { newId } from '@shade/shared';
import type { DocumentStatus, DocumentSummary, DocumentWithJob } from '@shade/shared';
import { query, type Queryable } from '../client.js';
import { toJob, type JobRow } from './jobs.js';

/**
 * Document persistence.
 *
 * A document row is metadata plus a storage pointer. The `storage_key` column
 * is never selected into an API response — `toDocument` deliberately omits it —
 * so there is no path by which a client learns where bytes live.
 */

export interface DocumentRow {
  id: string;
  project_id: string | null;
  owner_user_id: string | null;
  owner_session_id: string | null;
  filename: string;
  storage_key: string;
  source_sha256: string | null;
  mime_type: string;
  size_bytes: string | number;
  page_count: number | null;
  status: DocumentStatus;
  title: string | null;
  summary: string | null;
  parse_job_id: string | null;
  source_expires_at: Date | null;
  source_deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export function toDocument(row: DocumentRow): DocumentSummary {
  return {
    id: row.id,
    projectId: row.project_id,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    pageCount: row.page_count,
    status: row.status,
    sourceAvailable: row.source_deleted_at === null,
    title: row.title,
    summary: row.summary,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export interface DocumentOwner {
  userId: string | null;
  sessionId: string | null;
}

/**
 * Ownership predicate used by every read.
 *
 * `owner_user_id = $n` alone would let an anonymous session read a document
 * that happens to have a null user id, so the two branches are explicit and
 * mutually exclusive — matching the `documents_single_owner` CHECK constraint.
 */
function ownerClause(owner: DocumentOwner, startIndex: number): { sql: string; params: unknown[] } {
  if (owner.userId) {
    return { sql: `d.owner_user_id = $${startIndex}`, params: [owner.userId] };
  }
  return { sql: `d.owner_session_id = $${startIndex}`, params: [owner.sessionId] };
}

export async function createDocument(
  input: {
    owner: DocumentOwner;
    projectId: string | null;
    filename: string;
    storageKey: string;
    sourceSha256: string;
    mimeType: string;
    sizeBytes: number;
    status?: DocumentStatus;
  },
  db: Queryable = { query },
): Promise<DocumentSummary> {
  const result = await db.query<DocumentRow>(
    `INSERT INTO documents
       (id, project_id, owner_user_id, owner_session_id, filename, storage_key, source_sha256, mime_type, size_bytes, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING *`,
    [
      newId('document'),
      input.projectId,
      input.owner.userId,
      input.owner.sessionId,
      input.filename,
      input.storageKey,
      input.sourceSha256,
      input.mimeType,
      input.sizeBytes,
      input.status ?? 'UPLOADED',
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Document insert returned no row');
  return toDocument(row);
}

/** Full row including the storage key — server-side use only. */
export async function findDocumentRow(
  documentId: string,
  owner: DocumentOwner,
): Promise<DocumentRow | null> {
  const clause = ownerClause(owner, 2);
  const result = await query<DocumentRow>(
    `SELECT d.* FROM documents d WHERE d.id = $1 AND ${clause.sql}`,
    [documentId, ...clause.params],
  );
  return result.rows[0] ?? null;
}

/**
 * Unscoped lookup for internal callbacks and background work.
 *
 * Worker callbacks authenticate with the shared worker token rather than a
 * session, so there is no owner to scope against. Keeping this as a separate,
 * explicitly-named function — rather than making `owner` optional on the scoped
 * one — means a request-path call site cannot silently lose its ownership
 * check by passing `undefined`.
 */
export async function findDocumentRowById(documentId: string, db: Queryable = { query }): Promise<DocumentRow | null> {
  const result = await db.query<DocumentRow>('SELECT d.* FROM documents d WHERE d.id = $1', [
    documentId,
  ]);
  return result.rows[0] ?? null;
}

const JOB_COLUMNS = ['id', 'document_id', 'operation', 'status', 'progress', 'stage', 'error', 'metrics', 'engine', 'attempts', 'max_attempts', 'created_at', 'started_at', 'completed_at'] as const;

/** Documents with their latest job, in one query. */
const SELECT_WITH_JOB = `
  SELECT d.*, ${JOB_COLUMNS.map((column) => `j.${column} AS job_${column}`).join(', ')}
    FROM documents d
    LEFT JOIN LATERAL (
      SELECT * FROM processing_jobs pj
       WHERE pj.document_id = d.id
       ORDER BY pj.created_at DESC
       LIMIT 1
    ) j ON true`;

function toDocumentWithJob(row: Record<string, unknown>): DocumentWithJob {
  const job = Object.fromEntries(JOB_COLUMNS.map((column) => [column, row[`job_${column}`]]));
  return {
    ...toDocument(row as unknown as DocumentRow),
    latestJob: job.id ? toJob(job as unknown as JobRow) : null,
  };
}

export async function findDocumentWithJob(
  documentId: string,
  owner: DocumentOwner,
): Promise<DocumentWithJob | null> {
  const clause = ownerClause(owner, 2);
  const result = await query<Record<string, unknown>>(
    `${SELECT_WITH_JOB} WHERE d.id = $1 AND ${clause.sql}`,
    [documentId, ...clause.params],
  );
  const row = result.rows[0];
  return row ? toDocumentWithJob(row) : null;
}

export async function listDocuments(input: {
  owner: DocumentOwner;
  projectId?: string | null;
  limit: number;
  cursor?: { createdAt: string; id: string } | null;
}): Promise<DocumentWithJob[]> {
  const clause = ownerClause(input.owner, 1);
  const params: unknown[] = [...clause.params, input.limit];
  const conditions: string[] = [clause.sql];
  if (input.projectId) {
    params.push(input.projectId);
    conditions.push(`d.project_id = $${params.length}`);
  }
  if (input.cursor) {
    params.push(input.cursor.createdAt, input.cursor.id);
    conditions.push(`(date_trunc('milliseconds', d.created_at), d.id) < ($${params.length - 1}::timestamptz, $${params.length})`);
  }
  const result = await query<Record<string, unknown>>(
    `${SELECT_WITH_JOB}
      WHERE ${conditions.join(' AND ')}
      ORDER BY date_trunc('milliseconds', d.created_at) DESC, d.id DESC
      LIMIT $2`,
    params,
  );
  return result.rows.map(toDocumentWithJob);
}

/** Records a finished parse: its job becomes the source of the document's artifacts. */
export async function markDocumentParsed(
  input: { documentId: string; jobId: string; pageCount: number; title: string | null; summary: string | null },
  db: Queryable,
): Promise<void> {
  await db.query(
    `UPDATE documents
        SET status = 'READY', parse_job_id = $2, page_count = $3, title = $4, summary = $5
      WHERE id = $1`,
    [input.documentId, input.jobId, input.pageCount, input.title, input.summary],
  );
}

/**
 * Shows a job's state on its document. A parsed document stays READY whatever
 * happens to later jobs: a failed extraction does not undo the parse.
 */
export async function reflectJobStatus(documentId: string, status: DocumentStatus, db: Queryable = { query }): Promise<void> {
  await db.query(
    `UPDATE documents SET status = CASE WHEN parse_job_id IS NULL THEN $2 ELSE 'READY' END WHERE id = $1`,
    [documentId, status],
  );
}

export async function scheduleSourceDeletion(documentId: string, minutes: number, db: Queryable = { query }): Promise<void> {
  await db.query(
    `UPDATE documents SET source_expires_at = now() + make_interval(mins => $2)
      WHERE id = $1 AND source_deleted_at IS NULL`,
    [documentId, minutes],
  );
}

/** Marks due sources deleted and returns them. Documents with unfinished jobs keep theirs. */
export async function takeExpiredSources(input: { documentId?: string; limit: number }): Promise<Array<{ id: string; storage_key: string }>> {
  const result = await query<{ id: string; storage_key: string }>(
    `UPDATE documents SET source_deleted_at = now()
      WHERE id IN (
        SELECT d.id FROM documents d
         WHERE d.source_deleted_at IS NULL AND d.source_expires_at <= now()
           AND ($1::text IS NULL OR d.id = $1)
           AND NOT EXISTS (
             SELECT 1 FROM processing_jobs j WHERE j.document_id = d.id AND j.status IN ('QUEUED', 'PROCESSING'))
         LIMIT $2 FOR UPDATE SKIP LOCKED)
      RETURNING id, storage_key`,
    [input.documentId ?? null, input.limit],
  );
  return result.rows;
}

/** Puts a source back in line after its deletion failed. */
export async function restoreSource(documentId: string): Promise<void> {
  await query(
    `UPDATE documents SET source_deleted_at = NULL, source_expires_at = now() + interval '5 minutes' WHERE id = $1`,
    [documentId],
  );
}

export async function assignDocumentToProject(
  documentId: string,
  owner: DocumentOwner,
  projectId: string | null,
): Promise<boolean> {
  const clause = ownerClause(owner, 3);
  const result = await query(
    `UPDATE documents d SET project_id = $2 WHERE d.id = $1 AND ${clause.sql}`,
    [documentId, projectId, ...clause.params],
  );
  return result.rowCount === 1;
}

export async function deleteDocumentRow(documentId: string, owner: DocumentOwner, db: Queryable = { query }): Promise<boolean> {
  const clause = ownerClause(owner, 2);
  const result = await db.query(`DELETE FROM documents d WHERE d.id = $1 AND ${clause.sql}`, [
    documentId,
    ...clause.params,
  ]);
  return result.rowCount === 1;
}

/** Locks an owned document, so its state cannot change while a job is created on it. */
export async function lockDocument(documentId: string, owner: DocumentOwner, db: Queryable): Promise<DocumentRow | null> {
  const clause = ownerClause(owner, 2);
  const result = await db.query<DocumentRow>(
    `SELECT d.* FROM documents d WHERE d.id = $1 AND ${clause.sql} FOR UPDATE`,
    [documentId, ...clause.params],
  );
  return result.rows[0] ?? null;
}

export async function findDocumentsOfExpiredSessions(limit: number): Promise<Array<{ id: string; sessionId: string }>> {
  const result = await query<{ id: string; sessionId: string }>(
    `SELECT d.id, s.id AS "sessionId" FROM documents d JOIN sessions s ON s.id = d.owner_session_id
      WHERE s.expires_at < now() LIMIT $1`,
    [limit],
  );
  return result.rows;
}
