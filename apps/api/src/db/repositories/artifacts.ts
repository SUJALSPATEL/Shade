import { newId } from '@shade/shared';
import type { Artifact, ArtifactType } from '@shade/shared';
import { query, type Queryable } from '../client.js';

/**
 * Artifact metadata.
 *
 * This table is a *pointer index*, never a payload store. An artifact row says
 * "a Markdown document of 8,412 bytes lives at this key"; the bytes themselves
 * are in object storage. That split is what keeps the database small enough to
 * back up frequently and the artifacts large enough to be useful.
 */

interface ArtifactRow {
  id: string;
  document_id: string;
  job_id: string | null;
  type: ArtifactType;
  storage_key: string;
  mime_type: string;
  size_bytes: string | number;
  label: string | null;
  created_at: Date;
}

function toArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    documentId: row.document_id,
    jobId: row.job_id,
    type: row.type,
    storageKey: row.storage_key,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    label: row.label,
    createdAt: row.created_at.toISOString(),
  };
}

export interface ArtifactUpsert {
  type: ArtifactType;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  label?: string | null;
}

/** One statement whatever the count: a long document reports a page image per page. */
export async function insertArtifacts(
  input: { documentId: string; jobId: string; artifacts: ArtifactUpsert[] },
  db: Queryable = { query },
): Promise<void> {
  if (input.artifacts.length === 0) return;
  const column = <K extends keyof ArtifactUpsert>(key: K) => input.artifacts.map((artifact) => artifact[key] ?? null);
  await db.query(
    `INSERT INTO artifacts (id, document_id, job_id, type, storage_key, mime_type, size_bytes, label)
     SELECT a.id, $1, $2, a.type, a.storage_key, a.mime_type, a.size_bytes, a.label
       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::text[])
         AS a(id, type, storage_key, mime_type, size_bytes, label)
     ON CONFLICT (storage_key) DO UPDATE
       SET mime_type = EXCLUDED.mime_type, size_bytes = EXCLUDED.size_bytes,
           label = EXCLUDED.label, created_at = now()`,
    [
      input.documentId, input.jobId, input.artifacts.map(() => newId('artifact')),
      column('type'), column('storageKey'), column('mimeType'), column('sizeBytes'), column('label'),
    ],
  );
}

/** Everything except page images, which are an implementation detail of the viewer. */
export async function listArtifacts(documentId: string): Promise<Artifact[]> {
  const result = await query<ArtifactRow>(
    `SELECT * FROM artifacts WHERE document_id = $1 AND type <> 'PAGE_IMAGE'
      ORDER BY created_at DESC, label LIMIT 500`,
    [documentId],
  );
  return result.rows.map(toArtifact);
}

/** Exact lookup. There is deliberately no "any artifact of this type" fallback. */
export async function findJobArtifact(jobId: string, type: ArtifactType, label: string): Promise<Artifact | null> {
  const result = await query<ArtifactRow>(
    'SELECT * FROM artifacts WHERE job_id = $1 AND type = $2 AND label = $3',
    [jobId, type, label],
  );
  const row = result.rows[0];
  return row ? toArtifact(row) : null;
}

export async function storageKeysForDocument(documentId: string): Promise<string[]> {
  const result = await query<{ storage_key: string }>('SELECT storage_key FROM artifacts WHERE document_id = $1', [documentId]);
  return result.rows.map((row) => row.storage_key);
}
