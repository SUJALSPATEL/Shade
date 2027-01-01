import { sanitizeFilename, storageKeys, type PresignUploadResponse } from '@shade/shared';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { buildLocalUploadUrl, verifyUploadTicketSignature } from '../auth/tokens.js';
import { config } from '../config/env.js';
import { withTransaction } from '../db/client.js';
import type { DocumentOwner } from '../db/repositories/documents.js';
import { createUploadTicket, deleteTicket, findUploadTicket, releaseUpload, reserveUpload, type UploadTicketRow } from '../db/repositories/tickets.js';
import { reserveAccountStorage, releaseAccountStorageReservation } from '../db/repositories/storage-usage.js';
import { errors } from '../http/errors.js';
import { ObjectTooLargeError, getStorage } from '../storage/index.js';

/** PDF is the one input format the engine parses today. */
const ALLOWED_MIME_TYPE = 'application/pdf';
/** Readers accept a few stray bytes before a PDF's header, so look near the start. */
const HEADER_BYTES = 1024;

export async function presignUpload(input: {
  owner: DocumentOwner;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}): Promise<PresignUploadResponse> {
  const { maxUploadBytes, uploadTicketTtlSeconds } = config.storage;
  if (input.mimeType !== ALLOWED_MIME_TYPE) throw errors.invalidFileType(input.mimeType);
  if (input.sizeBytes > maxUploadBytes) throw errors.fileTooLarge(input.sizeBytes, maxUploadBytes);

  const uploadId = globalThis.crypto.randomUUID().replace(/-/g, '');
  const storageKey = storageKeys.raw(
    input.owner.userId ?? input.owner.sessionId ?? 'anonymous', uploadId, sanitizeFilename(input.filename),
  );
  const ticket = await withTransaction(async (tx) => {
    if (input.owner.userId) await reserveAccountStorage(input.owner.userId, input.sizeBytes, config.storage.accountQuotaBytes, tx);
    return createUploadTicket({
      owner: input.owner,
      storageKey,
      filename: input.filename,
      mimeType: input.mimeType,
      declaredBytes: input.sizeBytes,
      ttlSeconds: uploadTicketTtlSeconds,
    }, tx);
  });
  let target;
  try {
    target = await getStorage().createUploadTarget({
      key: storageKey,
      contentType: input.mimeType,
      expiresInSeconds: uploadTicketTtlSeconds,
      sizeBytes: input.sizeBytes,
    });
  } catch (error) {
    await withTransaction(async (tx) => {
      const removed = await deleteTicket(ticket.id, tx);
      if (removed) await releaseAccountStorageReservation(removed.owner_user_id, Number(removed.declared_bytes), tx);
    });
    throw error;
  }
  return {
    ticketId: ticket.id,
    uploadUrl: target?.url ?? buildLocalUploadUrl(ticket.id, ticket.expires_at.getTime()),
    method: target?.method ?? 'PUT',
    headers: target?.headers ?? { 'content-type': input.mimeType },
    expiresAt: (target?.expiresAt ?? ticket.expires_at).toISOString(),
    maxBytes: maxUploadBytes,
  };
}

/** Streams an upload to storage. The signed URL is the permission, as with a bucket URL. */
export async function receiveUpload(input: {
  ticketId: string;
  expires: string | undefined;
  signature: string | undefined;
  contentLength: number | null;
  stream: Readable;
}): Promise<{ sizeBytes: number }> {
  const expiresAt = Number(input.expires);
  if (!Number.isFinite(expiresAt) || !verifyUploadTicketSignature(input.ticketId, expiresAt, input.signature ?? '')) {
    throw errors.forbidden('This upload link is not valid.');
  }
  if (Date.now() > expiresAt) throw errors.forbidden('This upload link has expired. Request a new one.');
  const ticket = await findUploadTicket(input.ticketId);
  if (!ticket) throw errors.notFound('Upload');
  const limit = Math.min(Number(ticket.declared_bytes), config.storage.maxUploadBytes);
  if (input.contentLength !== null && input.contentLength > limit) throw errors.fileTooLarge(input.contentLength, limit);
  if (!(await reserveUpload(ticket.id))) throw errors.conflict('This upload link has already been used.');

  try {
    const stored = await getStorage().putStream({
      key: ticket.storage_key, stream: input.stream, contentType: ticket.mime_type, maxBytes: limit,
    });
    return { sizeBytes: stored.sizeBytes };
  } catch (error) {
    await releaseUpload(ticket.id);
    if (error instanceof ObjectTooLargeError) throw errors.fileTooLarge(limit + 1, limit);
    throw errors.storage('The upload did not complete. Try again.', error);
  }
}

/**
 * Checks the stored bytes, whichever way they arrived, and returns their size.
 * The declared type and size are claims by the client; this looks at the file.
 */
export async function verifyUpload(ticket: UploadTicketRow): Promise<{ sizeBytes: number; sha256: string }> {
  const storage = getStorage();
  let stream: Readable;
  try {
    ({ stream } = await storage.getStream(ticket.storage_key));
  } catch {
    throw errors.validation({ ticketId: 'No completed upload found. Upload the file first.' });
  }
  const reject = async (error: Error): Promise<never> => {
    await storage.delete(ticket.storage_key).catch(() => undefined);
    throw error;
  };
  const maxBytes = Math.min(config.storage.maxUploadBytes, Number(ticket.declared_bytes));
  const hash = createHash('sha256');
  let start: Buffer = Buffer.alloc(0);
  let sizeBytes = 0;
  // Chunk by chunk: a file can be a tenth of this process's memory.
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      sizeBytes += chunk.length;
      if (sizeBytes > maxBytes) break;
      if (start.length < HEADER_BYTES) start = Buffer.concat([start, chunk.subarray(0, HEADER_BYTES - start.length)]);
      hash.update(chunk);
    }
  } catch (error) {
    throw errors.storage('The uploaded file could not be read. Try again.', error);
  }
  if (sizeBytes === 0) return reject(errors.emptyFile());
  if (sizeBytes > maxBytes) return reject(errors.fileTooLarge(sizeBytes, maxBytes));
  if (!start.includes('%PDF-')) return reject(errors.invalidFileType('unknown content'));
  return { sizeBytes, sha256: hash.digest('hex') };
}
