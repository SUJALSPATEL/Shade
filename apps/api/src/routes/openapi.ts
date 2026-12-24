import type { FastifyInstance } from 'fastify';
import { readFile } from 'node:fs/promises';

/** The API description. Rebuild it with `npm run openapi` after changing a route. */
export async function registerOpenApiRoute(app: FastifyInstance): Promise<void> {
  const document = await readFile(new URL('../../openapi.json', import.meta.url));
  app.get('/api/openapi.json', async (_request, reply) =>
    reply.type('application/json; charset=utf-8').header('cache-control', 'public, max-age=300').send(document),
  );
}
