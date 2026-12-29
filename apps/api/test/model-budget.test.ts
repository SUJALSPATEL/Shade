import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client, COMPLETION, FakeWorker, startApp, type FakeDispatcher } from './helpers.js';
import type { FastifyInstance } from 'fastify';

// Room for exactly one job per account: 100,000 tokens at the higher rate of $2.
process.env.MODEL_ACCOUNT_DAILY_LIMIT_USD = '0.2';

let app: FastifyInstance;
let dispatcher: FakeDispatcher;
let close: () => Promise<void>;
before(async () => ({ app, dispatcher, close } = await startApp()));
after(() => close());

const sql = async (text: string, values: unknown[] = []) => (await import('../src/db/client.js')).query(text, values);

async function parsed(client: Client) {
  const { documentId, jobId } = await client.document({ operation: 'PARSE' });
  const worker = new FakeWorker(app);
  await worker.start(jobId);
  assert.equal((await worker.completeParse(dispatcher.for(jobId)[0]!)).status, 200);
  return { documentId, worker };
}

test('concurrent model jobs reserve against the same account daily cap atomically', async () => {
  const client = new Client(app);
  await client.register();
  const { documentId } = await parsed(client);
  const create = (name: string) => client.call('POST', '/api/jobs', {
    documentId, operation: 'EXTRACT',
    extractInput: { fields: [{ name, type: 'string' }] },
  });
  const results = await Promise.all([create('first'), create('second')]);
  assert.deepEqual(results.map((result) => result.status).sort(), [202, 402]);
  const reservations = await sql(
    'SELECT count(*)::int AS count, sum(amount_micros)::text AS amount FROM model_budget_reservations WHERE user_id = (SELECT owner_user_id FROM documents WHERE id = $1)',
    [documentId],
  );
  assert.equal(reservations.rows[0]?.count, 1);
  assert.equal(reservations.rows[0]?.amount, '200000');
});

test('completion reconciles reservation against provider token usage', async () => {
  const client = new Client(app);
  await client.register();
  const { documentId, worker } = await parsed(client);
  const created = await client.call('POST', '/api/jobs', {
    documentId, operation: 'EXTRACT',
    extractInput: { fields: [{ name: 'notice', type: 'string' }] },
  });
  assert.equal(created.status, 202);
  const jobId = created.body.job.id as string;
  const envelope = dispatcher.for(jobId)[0]!;
  await worker.start(jobId);
  const { getStorage } = await import('../src/storage/index.js');
  const key = `artifacts/${documentId}/${jobId}/extraction.json`;
  const stored = await getStorage().put({ key, body: '{}', contentType: 'application/json' });
  const completed = await worker.report(jobId, 'complete', {
    ...COMPLETION, attempt: envelope.attempt,
    metrics: { ...COMPLETION.metrics, inputTokens: 10, outputTokens: 15 },
    artifacts: [{ type: 'JSON', storageKey: key, mimeType: 'application/json', sizeBytes: stored.sizeBytes, label: 'extraction' }],
  });
  assert.equal(completed.status, 200);
  const row = await sql('SELECT amount_micros::text, state FROM model_budget_reservations WHERE job_id = $1', [jobId]);
  assert.deepEqual(row.rows[0], { amount_micros: '40', state: 'SETTLED' });
});

test('a terminal failure is charged at its full reserved amount when usage is unavailable', async () => {
  const client = new Client(app);
  await client.register();
  const { documentId, worker } = await parsed(client);
  const created = await client.call('POST', '/api/jobs', {
    documentId, operation: 'EXTRACT',
    extractInput: { fields: [{ name: 'notice', type: 'string' }] },
  });
  const jobId = created.body.job.id as string;
  await worker.start(jobId);
  const failed = await worker.report(jobId, 'fail', {
    attempt: 1, error: { code: 'PROVIDER_ERROR', message: 'Provider response was unavailable.', retryable: false },
  });
  assert.equal(failed.status, 200);
  const row = await sql('SELECT amount_micros::text, state FROM model_budget_reservations WHERE job_id = $1', [jobId]);
  assert.deepEqual(row.rows[0], { amount_micros: '200000', state: 'SETTLED' });
});

const ledger = async (jobId: string) => (await sql(
  'SELECT attempt, amount_micros::text AS amount, state FROM model_budget_reservations WHERE job_id = $1 ORDER BY attempt', [jobId],
)).rows;

const extractJob = async (client: Client, documentId: string) => {
  const created = await client.call('POST', '/api/jobs', {
    documentId, operation: 'EXTRACT', extractInput: { fields: [{ name: 'notice', type: 'string' }] },
  });
  assert.equal(created.status, 202);
  return created.body.job.id as string;
};

const crash = { attempt: 1, error: { code: 'PROCESSOR_ERROR', message: 'Crashed.', retryable: true } };

test('a retry that may already have paid the provider must fit under the limit too', async () => {
  const client = new Client(app);
  await client.register();
  const { documentId, worker } = await parsed(client);
  const jobId = await extractJob(client, documentId);
  await worker.start(jobId);
  assert.equal((await worker.report(jobId, 'progress', { attempt: 1, stage: 'EXTRACTING', progress: 50 })).status, 200);
  assert.equal((await worker.report(jobId, 'fail', crash)).status, 200);
  const job = await sql('SELECT status, attempts FROM processing_jobs WHERE id = $1', [jobId]);
  assert.deepEqual(job.rows[0], { status: 'FAILED', attempts: 1 });
  assert.deepEqual(await ledger(jobId), [{ attempt: 1, amount: '200000', state: 'SETTLED' }]);
});

test('a retry before the model stage keeps its reservation', async () => {
  const client = new Client(app);
  await client.register();
  const { documentId, worker } = await parsed(client);
  const jobId = await extractJob(client, documentId);
  await worker.start(jobId);
  assert.equal((await worker.report(jobId, 'fail', crash)).status, 200);
  const job = await sql('SELECT status, attempts FROM processing_jobs WHERE id = $1', [jobId]);
  assert.deepEqual(job.rows[0], { status: 'QUEUED', attempts: 2 });
  assert.deepEqual(await ledger(jobId), [{ attempt: 1, amount: '200000', state: 'RESERVED' }]);
});

test('a retry after the model stage reserves again when there is room', async () => {
  const { config } = await import('../src/config/env.js');
  const limit = config.model.accountDailyLimitMicros;
  (config.model as { accountDailyLimitMicros: bigint }).accountDailyLimitMicros = limit * 2n;
  try {
    const client = new Client(app);
    await client.register();
    const { documentId, worker } = await parsed(client);
    const jobId = await extractJob(client, documentId);
    await worker.start(jobId);
    await worker.report(jobId, 'progress', { attempt: 1, stage: 'EXTRACTING', progress: 50 });
    assert.equal((await worker.report(jobId, 'fail', crash)).status, 200);
    assert.deepEqual(await ledger(jobId), [
      { attempt: 1, amount: '200000', state: 'SETTLED' },
      { attempt: 2, amount: '200000', state: 'RESERVED' },
    ]);
  } finally {
    (config.model as { accountDailyLimitMicros: bigint }).accountDailyLimitMicros = limit;
  }
});

test('settling does not wait for the budget lock a new job may hold', async () => {
  const client = new Client(app);
  await client.register();
  const { documentId, worker } = await parsed(client);
  const jobId = await extractJob(client, documentId);
  await worker.start(jobId);
  const { withTransaction } = await import('../src/db/client.js');
  const { settleModelBudget } = await import('../src/services/model-budget.js');
  const day = new Date().toISOString().slice(0, 10);
  await withTransaction(async (holder) => {
    await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`shade:model-budget:global:${day}`]);
    await withTransaction(async (tx) => {
      await tx.query("SET LOCAL lock_timeout = '2s'");
      assert.ok(await settleModelBudget(jobId, { inputTokens: 1, outputTokens: 1 }, tx));
    });
  });
});

test('cancelling a job that never started releases its reservation', async () => {
  const client = new Client(app);
  await client.register();
  const { documentId } = await parsed(client);
  const jobId = await extractJob(client, documentId);
  assert.equal((await client.call('POST', `/api/jobs/${jobId}/cancel`)).status, 200);
  assert.deepEqual(await ledger(jobId), []);
});
