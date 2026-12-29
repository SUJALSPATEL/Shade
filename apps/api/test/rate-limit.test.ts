import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;
let close: () => Promise<void>;

before(async () => {
  process.env.AUTH_RATE_LIMIT_PER_MINUTE = '2';
  const { startApp } = await import('./helpers.js');
  ({ app, close } = await startApp());
});
after(() => close());

test('sign-in rate limiting remains active when the general rate limit is zero', async () => {
  const first = await app.inject({ method: 'POST', url: '/api/auth/login', payload: {} });
  const second = await app.inject({ method: 'POST', url: '/api/auth/login', payload: {} });
  const third = await app.inject({ method: 'POST', url: '/api/auth/login', payload: {} });
  assert.equal(first.statusCode, 400);
  assert.equal(second.statusCode, 400);
  assert.equal(third.statusCode, 429);
});
