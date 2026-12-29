import { newId } from '@shade/shared';
import { query, type Queryable } from '../client.js';

/**
 * Upload tickets.
 *
 * The client never proposes a storage key. It asks for a ticket, the server
 * decides where the bytes will live and records what it was told to expect,
 * and the direct-upload endpoint re-validates the real request against that
 * row before writing anything. A client that lies about size or content type
 * gets a 400, not a stored object.
 *
 * Tickets are single-use (`consumed_at`) and short-lived (`expires_at`).
 */

export interface UploadTicketRow {
  id: string;
  owner_user_id: string | null;
  owner_session_id: string | null;
  storage_key: string;
  filename: string;
  mime_type: string;
  declared_bytes: string | number;
  /** When the bytes arrived through the API. Bucket uploads leave it null. */
  consumed_at: Date | null;
  /** The document made from this upload. A ticket makes one document, ever. */
  document_id: string | null;
  expires_at: Date;
  created_at: Date;
}

export async function createUploadTicket(
  input: {
    owner: { userId: string | null; sessionId: string | null };
    storageKey: string;
    filename: string;
    mimeType: string;
    declaredBytes: number;
    ttlSeconds: number;
  },
  db: Queryable = { query },
): Promise<UploadTicketRow> {
  const result = await db.query<UploadTicketRow>(
    `INSERT INTO upload_tickets
       (id, owner_user_id, owner_session_id, storage_key, filename, mime_type, declared_bytes, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() + ($8::text || ' seconds')::interval)
     RETURNING *`,
    [
      newId('ticket'),
      input.owner.userId,
      input.owner.sessionId,
      input.storageKey,
      input.filename,
      input.mimeType,
      input.declaredBytes,
      String(input.ttlSeconds),
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Upload ticket insert returned no row');
  return row;
}

export async function findUploadTicket(ticketId: string): Promise<UploadTicketRow | null> {
  const result = await query<UploadTicketRow>('SELECT * FROM upload_tickets WHERE id = $1', [
    ticketId,
  ]);
  return result.rows[0] ?? null;
}

/** Reserves the ticket for one upload. A second attempt while it is taken is refused. */
export async function reserveUpload(ticketId: string): Promise<boolean> {
  const result = await query(
    'UPDATE upload_tickets SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL AND expires_at > now()',
    [ticketId],
  );
  return result.rowCount === 1;
}

/** Lets the client try again after an upload broke off. */
export async function releaseUpload(ticketId: string): Promise<void> {
  await query('UPDATE upload_tickets SET consumed_at = NULL WHERE id = $1 AND document_id IS NULL', [ticketId]);
}

/** Locks the ticket, so two requests cannot turn one upload into two documents. */
export async function lockTicketForOwner(
  ticketId: string,
  owner: { userId: string | null; sessionId: string | null },
  db: Queryable,
): Promise<UploadTicketRow | null> {
  const result = await db.query<UploadTicketRow>(
    `SELECT * FROM upload_tickets
      WHERE id = $1 AND ${owner.userId ? 'owner_user_id' : 'owner_session_id'} = $2
      FOR UPDATE`,
    [ticketId, owner.userId ?? owner.sessionId],
  );
  return result.rows[0] ?? null;
}

export async function spendTicket(ticketId: string, documentId: string, db: Queryable): Promise<void> {
  await db.query(
    'UPDATE upload_tickets SET document_id = $2, consumed_at = COALESCE(consumed_at, now()) WHERE id = $1',
    [ticketId, documentId],
  );
}

export async function deleteTicket(ticketId: string, db: Queryable): Promise<UploadTicketRow | null> {
  const result = await db.query<UploadTicketRow>('DELETE FROM upload_tickets WHERE id = $1 RETURNING *', [ticketId]);
  return result.rows[0] ?? null;
}

export async function listExpiredTickets(limit: number): Promise<UploadTicketRow[]> {
  const result = await query<UploadTicketRow>(
    `SELECT * FROM upload_tickets
      WHERE expires_at < now() - interval '1 hour'
      ORDER BY expires_at LIMIT $1`, [limit],
  );
  return result.rows;
}

/**
 * Removes tickets well past expiry. The hour of grace covers an upload that was
 * accepted at the last moment. Returns the keys of uploads nobody used.
 */
