import type { DocumentOwner } from '../db/repositories/documents.js';
import { deleteDocumentRow, findDocumentRow, restoreSource, takeExpiredSources } from '../db/repositories/documents.js';
import { storageKeysForDocument } from '../db/repositories/artifacts.js';
import { errors } from '../http/errors.js';
import { getStorage } from '../storage/index.js';
import { withTransaction } from '../db/client.js';
import { releaseAccountStorageUsage } from '../db/repositories/storage-usage.js';

/**
 * Deletes uploaded files that are due. Results outlive their source: everything
 * the product shows comes from the artifacts, never from the original PDF.
 */
export async function sweepSources(input: { documentId?: string; limit?: number } = {}): Promise<number> {
  const due = await takeExpiredSources({ documentId: input.documentId, limit: input.limit ?? 100 });
  let deleted = 0;
  for (const source of due) {
    try {
      await getStorage().delete(source.storage_key);
      deleted += 1;
    } catch {
      await restoreSource(source.id);
    }
  }
  return deleted;
}

/** Removes a document's stored objects, then its row. The row goes last so a failure can be retried. */
export async function deleteDocument(documentId: string, owner: DocumentOwner): Promise<void> {
  const row = await findDocumentRow(documentId, owner);
  if (!row) throw errors.notFound('Document');
  const storage = getStorage();
  const prefix = `artifacts/${documentId}/`;
  try {
    await storage.deletePrefix(prefix);
    const others = (await storageKeysForDocument(documentId)).filter((key) => !key.startsWith(prefix));
    for (const key of [...others, row.storage_key]) await storage.delete(key);
  } catch (error) {
    throw errors.storage('Some stored files could not be deleted. Try again.', error);
  }
  await withTransaction(async (tx) => {
    if (await deleteDocumentRow(documentId, owner, tx)) {
      await releaseAccountStorageUsage(row.owner_user_id, Number(row.size_bytes), tx);
    }
  });
}
