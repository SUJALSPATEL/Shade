import { createApiKeyRequestSchema, extractionSchemaRequestSchema } from '@shade/shared/contracts';
import type { FastifyInstance } from 'fastify';
import { requireSignedInUser, requireUser } from '../auth/plugin.js';
import { createApiKey, listApiKeys, revokeApiKey } from '../db/repositories/api-keys.js';
import { createSchema, deleteSchema, listSchemas, updateSchema } from '../db/repositories/schemas.js';
import { errors } from '../http/errors.js';
import { parseBody } from '../http/validate.js';

interface IdParams {
  Params: { id: string };
}

/** What belongs to an account rather than a document: API keys and saved schemas. */
export async function registerAccountRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/keys', async (request) => ({ data: await listApiKeys(requireSignedInUser(request)) }));

  app.post('/api/keys', async (request, reply) => {
    const userId = requireSignedInUser(request);
    const input = parseBody(createApiKeyRequestSchema, request.body);
    return reply.code(201).send(
      await createApiKey({ userId, name: input.name, expiresInDays: input.expiresInDays ?? null }),
    );
  });

  app.delete<IdParams>('/api/keys/:id', async (request, reply) => {
    if (!(await revokeApiKey(request.params.id, requireSignedInUser(request)))) throw errors.notFound('API key');
    return reply.code(204).send();
  });

  app.get('/api/schemas', async (request) => ({ data: await listSchemas(requireUser(request)) }));

  app.post('/api/schemas', async (request, reply) => {
    const userId = requireUser(request);
    return reply.code(201).send(await createSchema(userId, parseBody(extractionSchemaRequestSchema, request.body)));
  });

  app.put<IdParams>('/api/schemas/:id', async (request) => {
    const userId = requireUser(request);
    const updated = await updateSchema(request.params.id, userId, parseBody(extractionSchemaRequestSchema, request.body));
    if (!updated) throw errors.notFound('Schema');
    return updated;
  });

  app.delete<IdParams>('/api/schemas/:id', async (request, reply) => {
    if (!(await deleteSchema(request.params.id, requireUser(request)))) throw errors.notFound('Schema');
    return reply.code(204).send();
  });
}
