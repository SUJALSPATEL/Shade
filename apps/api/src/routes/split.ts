import type { SplitQueryResponse } from '@shade/shared';
import { splitQueryRequestSchema } from '@shade/shared/contracts';
import type { FastifyInstance } from 'fastify';
import { ownerOf } from '../auth/plugin.js';
import { parseBody } from '../http/validate.js';
import { buildSplitResult, getParse } from '../services/artifacts.js';

/** Searches a parsed document and answers directly. Nothing is stored. */
export async function registerSplitRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/split', async (request) => {
    const input = parseBody(splitQueryRequestSchema, request.body);
    const startedAt = performance.now();
    const { document, parse } = await getParse(input.documentId, ownerOf(request));
    const { query, matches, retriever } = buildSplitResult(parse, input.query, input.limit);
    const response: SplitQueryResponse = {
      documentId: document.id, query, matches, retriever, tookMs: Math.round(performance.now() - startedAt),
    };
    return response;
  });
}
