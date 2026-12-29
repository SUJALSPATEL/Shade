import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;
let close: () => Promise<void>;

before(async () => {
  process.env.LLM_PROVIDER = '';
  process.env.LLM_API_KEY = '';
  ({ app, close } = await (await import('./helpers.js')).startApp());
});
after(() => close());

test('missing sessions return 401 instead of an empty account', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/auth/session' });
  assert.equal(response.statusCode, 401);
});

test('session capabilities hide model operations when no provider key is configured', async () => {
  const response = await app.inject({
    method: 'POST', url: '/api/auth/register',
    payload: { email: `capability-${crypto.randomUUID()}@example.test`, password: 'a-long-password', name: 'Test' },
  });
  assert.equal(response.statusCode, 201);
  assert.equal(response.json().modelOperationsEnabled, false);
});
