import { sanitizeFilename } from '@shade/shared';
import type { ChunksResponse, CreateDocumentResponse, DocumentWithJob, ListResponse, SectionsResponse } from '@shade/shared';
import {
  chunksQuerySchema,
  createDocumentRequestSchema,
  listDocumentsQuerySchema,
  markdownQuerySchema,
  updateDocumentRequestSchema,
} from '@shade/shared/contracts';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Readable } from 'node:stream';
import { ownerOf } from '../auth/plugin.js';
import { decodeCursor, encodeCursor } from '../db/client.js';
import { listActivityForDocument } from '../db/repositories/activities.js';
import { assignDocumentToProject, listDocuments } from '../db/repositories/documents.js';
import { toJob } from '../db/repositories/jobs.js';
import { errors } from '../http/errors.js';
import { parseBody, parseQuery } from '../http/validate.js';
import { getMarkdown, getParse, getSection, openArtifact, openSource } from '../services/artifacts.js';
import { createDocumentFromTicket, getDocumentDetail, getDocumentWithJob, requireProject } from '../services/documents.js';
import { createJobForDocument, resolveJobInput } from '../services/jobs.js';
import { deleteDocument } from '../services/sources.js';
import type { AppDeps } from './deps.js';

interface DocumentParams {
  Params: { documentId: string };
}

export async function registerDocumentRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  app.post('/api/documents', async (request, reply) => {
    const input = parseBody(createDocumentRequestSchema, request.body);
    const owner = ownerOf(request);
    // Checked first: a bad schema should not leave a document behind.
    const jobInput = input.operation ? resolveJobInput(input.operation, input) : null;
    const { documentId, created } = await createDocumentFromTicket({
      owner, ticketId: input.ticketId, projectId: input.projectId ?? null,
    });
    const job =
      input.operation && jobInput
        ? await createJobForDocument({ documentId, owner, operation: input.operation, jobInput, dispatcher: deps.dispatcher, clientAddress: request.clientAddress })
        : null;
    const document = await getDocumentWithJob(documentId, owner);
    const response: CreateDocumentResponse = { document, job: job ? toJob(job) : document.latestJob };
    return reply.code(created ? 201 : 200).send(response);
  });

  app.get('/api/documents', async (request) => {
    const query = parseQuery(listDocumentsQuerySchema, request.query);
    const rows = await listDocuments({
      owner: ownerOf(request), projectId: query.projectId ?? null, limit: query.limit + 1, cursor: decodeCursor(query.cursor),
    });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    const response: ListResponse<DocumentWithJob> = {
      data: page,
      nextCursor: rows.length > query.limit && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
    };
    return response;
  });

  app.get<DocumentParams>('/api/documents/:documentId', async (request) =>
    getDocumentDetail(request.params.documentId, ownerOf(request)),
  );

  app.patch<DocumentParams>('/api/documents/:documentId', async (request) => {
    const { projectId } = parseBody(updateDocumentRequestSchema, request.body);
    const owner = ownerOf(request);
    if (projectId) await requireProject(projectId, owner);
    if (!(await assignDocumentToProject(request.params.documentId, owner, projectId))) throw errors.notFound('Document');
    return getDocumentWithJob(request.params.documentId, owner);
  });

  app.delete<DocumentParams>('/api/documents/:documentId', async (request, reply) => {
    await deleteDocument(request.params.documentId, ownerOf(request));
    return reply.code(204).send();
  });

  app.get<DocumentParams>('/api/documents/:documentId/activity', async (request) => {
    const document = await getDocumentWithJob(request.params.documentId, ownerOf(request));
    return { data: await listActivityForDocument(document.id) };
  });

  /* ── Parse results ─────────────────────────────────────────────────────── */

  app.get<DocumentParams>('/api/documents/:documentId/markdown', async (request, reply) => {
    const { profile } = parseQuery(markdownQuerySchema, request.query);
    const result = await getMarkdown(request.params.documentId, ownerOf(request), profile);
    // `Accept: text/markdown` returns the bare text, which is what scripts want.
    if (!request.headers.accept?.includes('text/markdown')) return result;
    return reply.type('text/markdown; charset=utf-8').send(result.markdown);
  });

  app.get<DocumentParams>('/api/documents/:documentId/json', async (request, reply) => {
    const { object } = await openArtifact(request.params.documentId, ownerOf(request), 'JSON', 'document');
    return sendFile(reply, object, { type: 'application/json; charset=utf-8' });
  });

  app.get<DocumentParams>('/api/documents/:documentId/chunks', async (request) => {
    const { page, type } = parseQuery(chunksQuerySchema, request.query);
    const { document, parse } = await getParse(request.params.documentId, ownerOf(request));
    const response: ChunksResponse = {
      documentId: document.id,
      pageCount: parse.document.pageCount,
      pages: parse.pages,
      chunks: parse.chunks.filter((chunk) => (!page || chunk.page_number === page) && (!type || chunk.type === type)),
      warnings: parse.warnings,
    };
    return response;
  });

  app.get<DocumentParams>('/api/documents/:documentId/sections', async (request) => {
    const { document, parse } = await getParse(request.params.documentId, ownerOf(request));
    const response: SectionsResponse = { documentId: document.id, sections: parse.sections };
    return response;
  });

  app.get<{ Params: { documentId: string; sectionId: string } }>(
    '/api/documents/:documentId/sections/:sectionId',
    async (request) => getSection(request.params.documentId, ownerOf(request), request.params.sectionId),
  );

  app.get<{ Params: { documentId: string; name: string } }>('/api/documents/:documentId/pages/:name', async (request, reply) => {
    const { artifact, object } = await openArtifact(
      request.params.documentId, ownerOf(request), 'PAGE_IMAGE', request.params.name,
    );
    return sendFile(reply, object, { type: artifact.mimeType });
  });

  app.get<{ Params: { documentId: string; name: string } }>('/api/documents/:documentId/assets/:name', async (request, reply) => {
    const { artifact, object } = await openArtifact(request.params.documentId, ownerOf(request), 'ASSET', request.params.name);
    return sendFile(reply, object, { type: artifact.mimeType });
  });

  /** The uploaded file. 410 once it has been deleted, normally right after processing. */
  app.get<DocumentParams>('/api/documents/:documentId/raw', async (request, reply) => {
    const { document, object } = await openSource(request.params.documentId, ownerOf(request));
    return sendFile(reply, object, { type: document.mime_type, filename: sanitizeFilename(document.filename) });
  });
}

function sendFile(
  reply: FastifyReply,
  object: { stream: Readable; sizeBytes: number },
  options: { type: string; filename?: string },
) {
  return reply
    .type(options.type)
    .header('content-length', object.sizeBytes)
    .header('content-disposition', options.filename ? `inline; filename="${options.filename}"` : 'inline')
    // Files derived from an upload never get to run script on this origin.
    .header('content-security-policy', "default-src 'none'; sandbox")
    .header('cache-control', 'private, max-age=300')
    .send(object.stream);
}
