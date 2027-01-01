import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { Client, FakeWorker, ownDatabase, startApp, type FakeDispatcher } from './helpers.js';

/**
 * Where the API runs no timer, a retry happens only because something asked for
 * it. These follow a job from failure, crash or lost dispatch to that request.
 */
let app: FastifyInstance;
let dispatcher: FakeDispatcher & { scheduleRetryRecovery?(seconds: number): Promise<void> };
let close: () => Promise<void>;
let drop: () => Promise<void>;
let asked: number[] = [];
let query: typeof import('../src/db/client.js').query;

before(async () => {
  ({ drop } = await ownDatabase());
  ({ app, dispatcher, close } = await startApp());
  ({ query } = await import('../src/db/client.js'));
  dispatcher.scheduleRetryRecovery = async (seconds) => void asked.push(seconds);
});
after(async () => {
  await close();
  await drop();
});
beforeEach(async () => {
  await query("UPDATE processing_jobs SET status = 'CANCELLED' WHERE status IN ('QUEUED', 'PROCESSING')");
  asked = [];
  dispatcher.sent = [];
  dispatcher.down = false;
});

async function startedJob(): Promise<{ jobId: string; worker: FakeWorker }> {
  const client = new Client(app);
  await client.register();
  const { jobId } = await client.document({ operation: 'PARSE' });
  const worker = new FakeWorker(app);
  assert.equal((await worker.start(jobId)).body.claimed, true);
  return { jobId, worker };
}

const tick = () =>
  app.inject({ method: 'POST', url: '/api/internal/maintenance/tick', headers: { 'x-worker-token': 'test-worker-token' } });

test('a retryable failure asks for a recovery when the retry comes due', async () => {
  const { jobId, worker } = await startedJob();
  const report = await worker.report(jobId, 'fail', { attempt: 1, error: { code: 'STORAGE_ERROR', message: 'down', retryable: true } });
  assert.equal(report.status, 200);
  assert.equal(asked.length, 1);
  // Five seconds of backoff, up to a quarter more, rounded up.
  assert.ok(asked[0]! >= 5 && asked[0]! <= 7, `asked for ${asked[0]}`);
});

test('a job handed over at shutdown is sent again at once', async () => {
  const { jobId, worker } = await startedJob();
  await worker.report(jobId, 'fail', { attempt: 1, error: { code: 'WORKER_SHUTDOWN', message: 'stopped', retryable: true } });
  assert.deepEqual(dispatcher.for(jobId).map((envelope) => envelope.attempt), [1, 2]);
  assert.deepEqual(asked, []);
});

test('a permanent failure asks for nothing', async () => {
  const { jobId, worker } = await startedJob();
  await worker.report(jobId, 'fail', { attempt: 1, error: { code: 'CORRUPT_DOCUMENT', message: 'bad', retryable: false } });
  assert.deepEqual(asked, []);
});

test('a crashed worker is recovered and its retry does not wait for the next hour', async () => {
  const { jobId } = await startedJob();
  await query("UPDATE processing_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [jobId]);
  const first = await tick();
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().recovered, 1);
  assert.equal(asked.length, 1);

  await query('UPDATE processing_jobs SET next_attempt_at = now() WHERE id = $1', [jobId]);
  assert.equal((await tick()).json().dispatched, 1);
  assert.deepEqual(dispatcher.for(jobId).map((envelope) => envelope.attempt), [1, 2]);
  assert.equal(asked.length, 1, 'nothing is left to wait for');
});

test('a job that could not be sent is kept and looked at again a minute later', async () => {
  dispatcher.down = true;
  const client = new Client(app);
  await client.register();
  const { jobId } = await client.document({ operation: 'PARSE' });
  assert.deepEqual(asked, [60]);

  // Still down: the recovery fails visibly and does not ask for another one.
  assert.equal((await tick()).statusCode, 503);
  assert.deepEqual(asked, [60]);

  dispatcher.down = false;
  assert.equal((await tick()).json().dispatched, 1);
  assert.equal(dispatcher.for(jobId).length, 1);
});

test('a failure to ask does not turn a recorded failure report into an error', async () => {
  const { jobId, worker } = await startedJob();
  const working = dispatcher.scheduleRetryRecovery;
  dispatcher.scheduleRetryRecovery = async () => { throw new Error('unreachable'); };
  try {
    const report = await worker.report(jobId, 'fail', { attempt: 1, error: { code: 'STORAGE_ERROR', message: 'down', retryable: true } });
    assert.equal(report.status, 200);
  } finally {
    dispatcher.scheduleRetryRecovery = working;
  }
});
