import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client, COMPLETION, FakeWorker, ownDatabase, startApp, type FakeDispatcher } from './helpers.js';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;
let dispatcher: FakeDispatcher;
let close: () => Promise<void>;
let drop: () => Promise<void>;
let owner: Client;
let worker: FakeWorker;

before(async () => {
  // Another suite's maintenance run would send the jobs this one leaves due.
  ({ drop } = await ownDatabase());
  ({ app, dispatcher, close } = await startApp());
  owner = new Client(app);
  await owner.register();
  worker = new FakeWorker(app);
});
after(async () => {
  await close();
  await drop();
});

const sql = async (text: string, values: unknown[] = []) => (await import('../src/db/client.js')).query(text, values);
const jobs = () => import('../src/services/jobs.js');
const statusOf = async (jobId: string) => (await owner.call('GET', `/api/jobs/${jobId}?result=false`)).body;
const FAILURE = { code: 'STORAGE_ERROR', message: 'The file store is unavailable.', retryable: true };

/** Parses a document through the worker protocol. */
async function parsed() {
  const { documentId, jobId } = await owner.document({ operation: 'PARSE' });
  await worker.start(jobId);
  const envelope = dispatcher.for(jobId)[0]!;
  assert.equal((await worker.completeParse(envelope)).status, 200);
  return { documentId, jobId };
}

test('a job runs from upload to result, and the uploaded file is deleted', async () => {
  const { documentId, jobId } = await owner.document({ operation: 'PARSE' });
  const [envelope] = dispatcher.for(jobId);
  assert.ok(envelope?.document.storageKey);
  assert.equal(envelope.document.parseKey, null);
  assert.ok(!JSON.stringify(envelope).includes('test-worker-token'));

  assert.deepEqual((await worker.start(jobId)).body, { claimed: true, leaseSeconds: 60 });
  assert.equal((await worker.report(jobId, 'progress', { attempt: 1, progress: 40, stage: 'LAYOUT' })).status, 200);
  const running = await statusOf(jobId);
  assert.deepEqual([running.job.status, running.job.progress, running.job.stage, running.document.status], ['PROCESSING', 40, 'LAYOUT', 'PROCESSING']);

  assert.equal((await worker.completeParse(envelope)).status, 200);
  const done = await owner.call('GET', `/api/jobs/${jobId}`);
  assert.equal(done.body.job.status, 'COMPLETED');
  assert.equal(done.body.result.chunks.length, 4);

  const document = (await owner.call('GET', `/api/documents/${documentId}`)).body.document;
  assert.deepEqual([document.status, document.pageCount, document.title, document.sourceAvailable], ['READY', 1, 'Agreement', false]);
  const raw = await owner.call('GET', `/api/documents/${documentId}/raw`);
  assert.deepEqual([raw.status, raw.body.error.code], [410, 'SOURCE_EXPIRED']);
  const { getStorage } = await import('../src/storage/index.js');
  assert.equal(await getStorage().head(envelope.document.storageKey), null);

  // The lost-reply case: reporting the same completion again is accepted.
  assert.equal((await worker.report(jobId, 'complete', { ...COMPLETION, attempt: 1, artifacts: [] })).status, 200);
});

test('only one worker can claim an attempt', async () => {
  const { jobId } = await owner.document({ operation: 'PARSE' });
  const workers = Array.from({ length: 8 }, () => new FakeWorker(app));
  const claims = await Promise.all(workers.map((each) => each.start(jobId)));
  assert.equal(claims.filter((claim) => claim.body.claimed).length, 1);
  // The winner may repeat its claim; it lost the reply, not the job.
  const winner = workers[claims.findIndex((claim) => claim.body.claimed)]!;
  assert.equal((await winner.start(jobId)).body.claimed, true);
});

test('one-shot worker can load only an authenticated queued envelope', async () => {
  const { jobId } = await owner.document({ operation: 'PARSE' });
  const denied = await app.inject({ method: 'GET', url: `/api/internal/jobs/${jobId}/envelope` });
  assert.equal(denied.statusCode, 401);
  const loaded = await app.inject({
    method: 'GET', url: `/api/internal/jobs/${jobId}/envelope`,
    headers: { 'x-worker-token': 'test-worker-token' },
  });
  assert.equal(loaded.statusCode, 200);
  assert.equal(loaded.json().jobId, jobId);
  assert.equal(loaded.json().attempt, 1);

  // A repeated delivery is told apart from a job that never existed.
  await worker.start(jobId);
  const load = (id: string) => app.inject({
    method: 'GET', url: `/api/internal/jobs/${id}/envelope`, headers: { 'x-worker-token': 'test-worker-token' },
  });
  assert.equal((await load(jobId)).statusCode, 409);
  assert.equal((await load('job_missing')).statusCode, 404);
});

test('a retryable failure backs off, then runs again under a new attempt', async () => {
  const { jobId } = await owner.document({ operation: 'PARSE' });
  await worker.start(jobId);
  assert.equal((await worker.report(jobId, 'fail', { attempt: 1, error: FAILURE })).status, 200);
  const waiting = await statusOf(jobId);
  assert.deepEqual([waiting.job.status, waiting.job.attempt, waiting.job.error.code], ['QUEUED', 2, 'STORAGE_ERROR']);

  const { dispatchDue } = await jobs();
  await dispatchDue(dispatcher);
  assert.equal(dispatcher.for(jobId).length, 1, 'not sent before its backoff has passed');
  await sql("UPDATE processing_jobs SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [jobId]);
  await dispatchDue(dispatcher);
  assert.equal(dispatcher.for(jobId)[1]?.attempt, 2);

  // The first attempt can no longer touch the job.
  assert.equal((await worker.start(jobId, 1)).body.claimed, false);
  assert.equal((await worker.start(jobId, 2)).body.claimed, true);
  assert.equal((await worker.report(jobId, 'heartbeat', { attempt: 1 })).status, 409);
  assert.equal((await worker.completeParse(dispatcher.for(jobId)[0]!, 1)).status, 409);
  assert.equal((await worker.report(jobId, 'heartbeat', { attempt: 2 })).status, 200);
});

test('attempts run out, and permanent failures are not retried', async () => {
  const { documentId, jobId } = await owner.document({ operation: 'PARSE' });
  for (const attempt of [1, 2, 3]) {
    await worker.start(jobId, attempt);
    await worker.report(jobId, 'fail', { attempt, error: FAILURE });
  }
  const failed = await statusOf(jobId);
  assert.deepEqual([failed.job.status, failed.job.attempt, failed.document.status], ['FAILED', 3, 'FAILED']);

  const corrupt = await owner.document({ operation: 'PARSE' });
  await worker.start(corrupt.jobId);
  await worker.report(corrupt.jobId, 'fail', { attempt: 1, error: { code: 'CORRUPT_DOCUMENT', message: 'Broken.', retryable: false } });
  assert.equal((await statusOf(corrupt.jobId)).job.status, 'FAILED');

  // The source is kept for a while, so the owner can try again.
  const retried = await owner.call('POST', `/api/jobs/${jobId}/retry`);
  assert.equal(retried.status, 202);
  assert.notEqual(retried.body.job.id, jobId);
  assert.equal(retried.body.job.documentId, documentId);
});

test('a job whose worker died is taken back when its lease ends', async () => {
  const { jobId } = await owner.document({ operation: 'PARSE' });
  await worker.start(jobId);
  const { recoverExpiredLeases } = await jobs();
  await recoverExpiredLeases();
  assert.equal((await statusOf(jobId)).job.status, 'PROCESSING', 'a live lease is left alone');
  await sql("UPDATE processing_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [jobId]);
  await recoverExpiredLeases();
  const job = (await statusOf(jobId)).job;
  assert.deepEqual([job.status, job.attempt, job.error.code], ['QUEUED', 2, 'PROCESSOR_TIMEOUT']);
});

test('jobs survive a queue outage and a lost delivery', async () => {
  dispatcher.down = true;
  const { jobId } = await owner.document({ operation: 'PARSE' });
  assert.equal(dispatcher.for(jobId).length, 0);
  assert.equal((await statusOf(jobId)).job.status, 'QUEUED');
  dispatcher.down = false;
  const { dispatchDue } = await jobs();
  await dispatchDue(dispatcher);
  assert.equal(dispatcher.for(jobId).length, 1);
  await dispatchDue(dispatcher);
  assert.equal(dispatcher.for(jobId).length, 1, 'not sent twice while it may still be in the queue');
  await sql("UPDATE processing_jobs SET dispatched_at = now() - interval '3 minutes' WHERE id = $1", [jobId]);
  await dispatchDue(dispatcher);
  assert.equal(dispatcher.for(jobId).length, 2);
});

test('cancelling stops the worker and keeps the document usable', async () => {
  const { documentId, jobId } = await owner.document({ operation: 'PARSE' });
  await worker.start(jobId);
  assert.equal((await owner.call('POST', `/api/jobs/${jobId}/cancel`)).body.job.status, 'CANCELLED');
  assert.equal((await worker.report(jobId, 'progress', { attempt: 1, progress: 50, stage: 'LAYOUT' })).status, 409);
  assert.equal((await worker.completeParse(dispatcher.for(jobId)[0]!)).status, 409);
  assert.equal((await owner.call('GET', `/api/documents/${documentId}`)).body.document.status, 'UPLOADED');
  assert.equal((await owner.call('POST', '/api/jobs', { documentId, operation: 'PARSE' })).status, 202);
});

test('asking twice for the same work gives the same job', async () => {
  const { documentId, jobId } = await owner.document({ operation: 'PARSE' });
  const again = await Promise.all([1, 2, 3].map(() => owner.call('POST', '/api/jobs', { documentId, operation: 'PARSE' })));
  assert.deepEqual(again.map((reply) => reply.body.job.id), [jobId, jobId, jobId]);
});

test('later jobs read the stored parse, and their failure does not undo it', async () => {
  const { documentId } = await parsed();
  const extract = await owner.call('POST', '/api/jobs', {
    documentId, operation: 'EXTRACT', extractInput: { fields: [{ name: 'notice', type: 'integer' }] },
  });
  const jobId = extract.body.job.id;
  const [envelope] = dispatcher.for(jobId);
  assert.equal(envelope?.document.storageKey, null);
  assert.match(envelope?.document.parseKey ?? '', /document\.json$/);
  await worker.start(jobId);
  await worker.report(jobId, 'fail', { attempt: 1, error: { code: 'PROVIDER_NOT_CONFIGURED', message: 'No model.', retryable: false } });
  const document = (await owner.call('GET', `/api/documents/${documentId}`)).body.document;
  assert.deepEqual([document.status, document.latestJob.error.code], ['READY', 'PROVIDER_NOT_CONFIGURED']);
  assert.equal((await owner.call('POST', '/api/jobs', { documentId, operation: 'PARSE' })).body.error.code, 'SOURCE_EXPIRED');
});

test('a split on a parsed document finishes without a worker', async () => {
  const { documentId } = await parsed();
  const created = await owner.call('POST', '/api/jobs', {
    documentId, operation: 'SPLIT', splitInput: { query: 'when can the contract be terminated' },
  });
  assert.equal(created.body.job.status, 'COMPLETED');
  assert.equal(dispatcher.for(created.body.job.id).length, 0);
  const { result } = (await owner.call('GET', `/api/jobs/${created.body.job.id}`)).body;
  assert.equal(result.matches[0].chunk_id, 'c2');
  assert.deepEqual(result.matches[0].section_path, ['Termination']);
});

test('a split on an unparsed document is ranked when the worker reports the parse', async () => {
  const { jobId } = await owner.document({ operation: 'SPLIT', splitInput: { query: 'invoice payment terms' } });
  await worker.start(jobId);
  assert.equal((await worker.completeParse(dispatcher.for(jobId)[0]!)).status, 200);
  assert.equal((await owner.call('GET', `/api/jobs/${jobId}`)).body.result.matches[0].chunk_id, 'c4');
});

test('a worker cannot report files outside its job, or files that are not there', async () => {
  const { documentId, jobId } = await owner.document({ operation: 'PARSE' });
  await worker.start(jobId);
  const report = (storageKey: string) =>
    worker.report(jobId, 'complete', {
      ...COMPLETION, attempt: 1,
      artifacts: [{ type: 'JSON', storageKey, mimeType: 'application/json', sizeBytes: 1, label: 'document' }],
    });
  assert.equal((await report('raw/usr_someone/secret.pdf')).status, 400);
  assert.equal((await report(`artifacts/${documentId}/${jobId}/missing.json`)).status, 400);
  const denied = await app.inject({ method: 'POST', url: `/api/internal/jobs/${jobId}/start`, headers: { 'x-worker-token': 'wrong' }, payload: {} });
  assert.equal(denied.statusCode, 401);
});

test('a worker shutting down does not use up an attempt', async () => {
  const { jobId } = await new Client(app).document({ operation: 'PARSE' });
  const worker = new FakeWorker(app);
  const stop = (attempt: number, code: string) => worker.report(jobId, 'fail', { attempt, error: { code, message: 'stopped', retryable: true } });
  const { runMaintenance } = await import('../src/services/scheduler.js');
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    assert.equal((await worker.start(jobId, attempt)).body.claimed, true, `attempt ${attempt}`);
    await stop(attempt, 'WORKER_SHUTDOWN');
    await runMaintenance(dispatcher, app.log, { housekeeping: false });
  }
  const { rows } = await (await import('../src/db/client.js')).query<{ status: string; attempts: number; max_attempts: number }>(
    'SELECT status, attempts, max_attempts FROM processing_jobs WHERE id = $1', [jobId],
  );
  assert.deepEqual(rows[0], { status: 'QUEUED', attempts: 5, max_attempts: 7 });
});
