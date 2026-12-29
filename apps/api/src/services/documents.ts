import type { DocumentDetailResponse, DocumentWithJob } from '@shade/shared';
import { withTransaction } from '../db/client.js';
import { config } from '../config/env.js';
import { recordActivity } from '../db/repositories/activities.js';
import { listArtifacts } from '../db/repositories/artifacts.js';
import {
  createDocument,
  findDocumentWithJob,
  scheduleSourceDeletion,
  type DocumentOwner,
} from '../db/repositories/documents.js';
import { listJobsForDocument } from '../db/repositories/jobs.js';
import { commitAccountStorageReservation } from '../db/repositories/storage-usage.js';
import { findProject } from '../db/repositories/projects.js';
import { lockTicketForOwner, spendTicket } from '../db/repositories/tickets.js';
import { errors } from '../http/errors.js';
import { verifyUpload } from './uploads.js';

/** Throws unless the project belongs to this owner. Anonymous visitors have none. */
export async function requireProject(projectId: string, owner: DocumentOwner): Promise<void> {
  if (!owner.userId) throw errors.unauthenticated('Sign in to use projects.');
  if (!(await findProject(projectId, owner.userId))) throw errors.notFound('Project');
}

/**
 * Turns a finished upload into a document. Repeating the call with the same
 * ticket returns the same document, so clients can retry safely.
 */
export async function createDocumentFromTicket(input: {
  owner: DocumentOwner;
  ticketId: string;
  projectId: string | null;
}): Promise<{ documentId: string; created: boolean }> {
  if (input.projectId) await requireProject(input.projectId, input.owner);
  return withTransaction(async (tx) => {
    const ticket = await lockTicketForOwner(input.ticketId, input.owner, tx);
    if (!ticket) throw errors.validation({ ticketId: 'Unknown upload. Request a new upload link.' });
    if (ticket.document_id) return { documentId: ticket.document_id, created: false };

    const { sizeBytes, sha256 } = await verifyUpload(ticket);
    const document = await createDocument(
      {
        owner: input.owner,
        projectId: input.projectId,
        filename: ticket.filename,
        storageKey: ticket.storage_key,
        sourceSha256: sha256,
        mimeType: ticket.mime_type,
        sizeBytes,
      },
      tx,
    );
    await spendTicket(ticket.id, document.id, tx);
    await commitAccountStorageReservation(ticket.owner_user_id, Number(ticket.declared_bytes), sizeBytes, tx);
    await scheduleSourceDeletion(document.id, config.sourceRetention.unused, tx);
    await recordActivity(
      {
        userId: input.owner.userId,
        projectId: input.projectId,
        documentId: document.id,
        type: 'DOCUMENT_UPLOADED',
        message: `Uploaded ${ticket.filename}`,
      },
      tx,
    );
    return { documentId: document.id, created: true };
  });
}

export async function getDocumentWithJob(documentId: string, owner: DocumentOwner): Promise<DocumentWithJob> {
  const document = await findDocumentWithJob(documentId, owner);
  if (!document) throw errors.notFound('Document');
  return document;
}

export async function getDocumentDetail(documentId: string, owner: DocumentOwner): Promise<DocumentDetailResponse> {
  const document = await getDocumentWithJob(documentId, owner);
  const [jobs, artifacts, project] = await Promise.all([
    listJobsForDocument(documentId),
    listArtifacts(documentId),
    document.projectId && owner.userId ? findProject(document.projectId, owner.userId) : null,
  ]);
  return {
    document,
    project: project ? { id: project.id, name: project.name } : null,
    jobs,
    artifacts: artifacts.map(({ storageKey: _storageKey, ...rest }) => rest),
  };
}
