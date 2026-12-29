import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { Client, FakeWorker, startApp, type FakeDispatcher } from './helpers.js';

// The API sees no provider and no limits, as when only the worker has credentials.
Object.assign(process.env, {
  LLM_PROVIDER: '', LLM_API_KEY: '', MODEL_INPUT_USD_PER_MILLION_TOKENS: '0', MODEL_OUTPUT_USD_PER_MILLION_TOKENS: '0',
  MODEL_GLOBAL_DAILY_LIMIT_USD: '0', MODEL_ACCOUNT_DAILY_LIMIT_USD: '0',
});

let app: FastifyInstance;
let dispatcher: FakeDispatcher;
let close: () => Promise<void>;
before(async () => ({ app, dispatcher, close } = await startApp()));
after(() => close());

test('model jobs are refused, not run unmetered, when no limits are configured', async () => {
  const client = new Client(app);
  await client.register();
  const { documentId, jobId } = await client.document({ operation: 'PARSE' });
  const worker = new FakeWorker(app);
  await worker.start(jobId);
  assert.equal((await worker.completeParse(dispatcher.for(jobId)[0]!)).status, 200);
  const sent = dispatcher.sent.length;
  const refused = await client.call('POST', '/api/jobs', {
    documentId, operation: 'EXTRACT', extractInput: { fields: [{ name: 'notice', type: 'string' }] },
  });
  assert.equal(refused.status, 503);
  assert.equal(dispatcher.sent.length, sent);
});
