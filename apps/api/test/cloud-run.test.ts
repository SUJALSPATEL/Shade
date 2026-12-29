import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudRunJobDispatcher } from '../src/queue/cloud-run.js';

const options = {
  project: 'shade-test', region: 'us-east1', job: 'worker', tasksLocation: 'us-east1', tasksQueue: 'shade-retries',
  apiUrl: 'https://shade-api.example', workerToken: 'internal-secret',
};

function fakeFetch(onRequest: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return onRequest(url, init);
  };
  return { fetcher, calls };
}

function identity(url: string): Response | null {
  return url.includes('metadata.google.internal')
    ? Response.json({ access_token: 'identity-token', expires_in: 3600 })
    : null;
}

const job = {
  protocolVersion: 2 as const, jobId: 'job_123', documentId: 'doc_123', operation: 'PARSE' as const, input: { extractImages: true, keepFurniture: false },
  document: { filename: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 1, sourceSha256: null, storageKey: 'raw/a', parseKey: null },
  attempt: 1, enqueuedAt: new Date().toISOString(),
};

test('Cloud Run dispatcher uses service identity and passes the durable job ID as container args', async () => {
  const { fetcher, calls } = fakeFetch((url, init) => identity(url) ?? Response.json({ name: 'execution-1' }, { status: 200 }));
  const dispatcher = new CloudRunJobDispatcher({ ...options, fetcher });
  await dispatcher.send([job]);

  assert.equal(calls.length, 2);
  assert.match(calls[1]!.url, /projects\/shade-test\/locations\/us-east1\/jobs\/worker:run$/);
  assert.equal(new Headers(calls[1]!.init.headers).get('authorization'), 'Bearer identity-token');
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { overrides: { containerOverrides: [{ args: ['--job-id', 'job_123'] }] } });
});

test('Cloud Tasks schedules authenticated retry reconciliation at the requested delay', async () => {
  const { fetcher, calls } = fakeFetch((url) => identity(url) ?? Response.json({ name: 'task-1' }, { status: 200 }));
  const before = Date.now();
  const dispatcher = new CloudRunJobDispatcher({ ...options, fetcher });
  await dispatcher.scheduleRetryRecovery(30);

  assert.equal(calls.length, 2);
  assert.match(calls[1]!.url, /cloudtasks\.googleapis\.com\/v2\/projects\/shade-test\/locations\/us-east1\/queues\/shade-retries\/tasks$/);
  const request = JSON.parse(String(calls[1]!.init.body)).task;
  assert.equal(request.httpRequest.url, 'https://shade-api.example/api/internal/maintenance/tick');
  assert.equal(request.httpRequest.headers['x-worker-token'], 'internal-secret');
  assert.equal(Buffer.from(request.httpRequest.body, 'base64').toString(), '{}');
  assert.ok(Date.parse(request.scheduleTime) >= before + 29_000);
});

test('dispatch and retry scheduling failures remain visible to the caller', async () => {
  const { fetcher } = fakeFetch((url) => identity(url) ?? new Response('failure', { status: 503 }));
  const dispatcher = new CloudRunJobDispatcher({ ...options, fetcher });
  await assert.rejects(() => dispatcher.send([job]), /Cloud Run Job dispatch failed with HTTP 503/);
  await assert.rejects(() => dispatcher.scheduleRetryRecovery(5), /Cloud Tasks retry scheduling failed with HTTP 503/);
});

test('a malformed service identity response rejects dispatch without calling Google APIs', async () => {
  const { fetcher, calls } = fakeFetch(() => Response.json({ access_token: 42, expires_in: 'forever' }));
  const dispatcher = new CloudRunJobDispatcher({ ...options, fetcher });
  await assert.rejects(() => dispatcher.send([]), /malformed token response/);
  assert.equal(calls.length, 1);
});
