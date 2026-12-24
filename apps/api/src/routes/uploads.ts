import { presignUploadRequestSchema } from '@shade/shared/contracts';
import type { FastifyInstance } from 'fastify';
import { ensureSession, ownerOf } from '../auth/plugin.js';
import { parseBody } from '../http/validate.js';
import { presignUpload, receiveUpload } from '../services/uploads.js';

export async function registerUploadRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/uploads/presign', async (request, reply) => {
    const input = parseBody(presignUploadRequestSchema, request.body);
    await ensureSession(request, reply);
    return presignUpload({ ...input, owner: ownerOf(request) });
  });

  /** Receives the file when storage cannot take it directly (the local driver). */
  app.put<{ Params: { ticketId: string }; Querystring: { expires?: string; signature?: string } }>(
    '/api/uploads/direct/:ticketId',
    async (request, reply) => {
      const length = Number(request.headers['content-length']);
      const stored = await receiveUpload({
        ticketId: request.params.ticketId,
        expires: request.query.expires,
        signature: request.query.signature,
        contentLength: Number.isFinite(length) ? length : null,
        stream: request.raw,
      });
      return reply.code(201).send(stored);
    },
  );
}
