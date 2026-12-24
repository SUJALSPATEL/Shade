import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { JobFailedError, Shade, ShadeError, WaitTimeoutError } from '../src/index.js';
import { apiError, fakeApi, job, parseFlow } from './fake-api.js';

type Handler = Parameters<typeof fakeApi>[0];
async function setup(t: TestContext, handler: Handler, options: object = {}) {
  const api = await fakeApi(handler);
  t.after(() => api.close());
  return { ...api, shade: new Shade({ apiKey: 'shade_test', baseUrl: `${api.baseUrl}/`, ...options }) };
}
const pdf = { data: new TextEncoder().encode('%PDF-1.7 é'), filename: 'report.pdf' };

test('parse uploads, waits and returns the result', async (t) => {
  const { shade, calls } = await setup(t, parseFlow({ warnings: [] }));
  const seen: string[] = [];
  const done = await shade.parse(pdf, { keepFurniture: true, onProgress: ({ status }) => seen.push(status) });
  assert.deepEqual(done, { documentId: 'doc_12345678', jobId: 'job_12345678', result: { warnings: [] } });
  assert.deepEqual(seen, ['PROCESSING', 'COMPLETED']);
  assert.deepEqual(JSON.parse(calls[0]!.body), { filename: 'report.pdf', mimeType: 'application/pdf', sizeBytes: 11 });
  assert.equal(calls[1]!.body, '%PDF-1.7 é');
  assert.deepEqual(JSON.parse(calls[2]!.body), { ticketId: 'tkt_1', operation: 'PARSE', parseInput: { keepFurniture: true } });
});

test('the API key is never sent with the file', async (t) => {
  const { shade, calls } = await setup(t, parseFlow({}));
  await shade.parse(pdf);
  assert.deepEqual(calls.map(({ path, key }) => [path.startsWith('/api/uploads/direct/'), key]).filter(([upload]) => upload), [[true, undefined]]);
  assert.ok(calls.filter(({ path }) => !path.startsWith('/api/uploads/direct/')).every(({ key }) => key === 'Bearer shade_test'));
});

test('an existing document is used without an upload', async (t) => {
  const { shade, calls } = await setup(t, ({ path }) => (path === '/api/jobs' ? { status: 202, json: { job: job('QUEUED') } } : { json: { job: job('COMPLETED'), result: { data: { a: 1 } } } }));
  const { result } = await shade.extract({ documentId: 'doc_12345678' }, { jsonSchema: { properties: {} }, schemaName: 'x' });
  assert.deepEqual(result.data, { a: 1 });
  assert.deepEqual(JSON.parse(calls[0]!.body), { documentId: 'doc_12345678', operation: 'EXTRACT', extractInput: { jsonSchema: { properties: {} }, schemaName: 'x' } });
});

test('a failed job throws with its reason', async (t) => {
  const error = { code: 'PROVIDER_NOT_CONFIGURED', message: 'No model provider is configured.', retryable: false };
  const { shade } = await setup(t, () => ({ json: { job: job('FAILED', { error }) } }));
  await assert.rejects(shade.jobs.wait('job_12345678'), (thrown) => thrown instanceof JobFailedError && thrown.job.error?.code === error.code && thrown.message === error.message);
});

test('waiting stops at the timeout and when aborted', async (t) => {
  const { shade } = await setup(t, () => ({ json: { job: job('PROCESSING') } }));
  await assert.rejects(shade.jobs.wait('job_12345678', { timeoutMs: 50 }), WaitTimeoutError);
  await assert.rejects(shade.jobs.wait('job_12345678', { signal: AbortSignal.timeout(50) }), { name: 'TimeoutError' });
});

test('rate limits are retried for every method, gateway errors only when repeating is safe', async (t) => {
  let status = 429;
  let count = 0;
  const { shade } = await setup(t, () => (count++ === 0 ? { ...apiError(status, 'RATE_LIMITED'), headers: { 'retry-after': '0' } } : { json: { job: job('QUEUED') } }));
  await shade.jobs.create('doc_12345678', 'PARSE');
  assert.equal(count, 2);
  [status, count] = [503, 0];
  await assert.rejects(shade.jobs.create('doc_12345678', 'PARSE'), { status: 503 });
  assert.equal(count, 1);
  count = 0;
  await shade.jobs.get('job_12345678');
  assert.equal(count, 2);
});

test('errors carry the code, field details and request id', async (t) => {
  const { shade } = await setup(t, () => apiError(400, 'VALIDATION_ERROR', { details: { query: 'Describe what to find' }, requestId: 'r1' }));
  await assert.rejects(shade.search('doc_12345678', ''), (error) => {
    assert.ok(error instanceof ShadeError);
    assert.equal(error.message, 'VALIDATION_ERROR message\n  query: Describe what to find');
    assert.deepEqual([error.status, error.code, error.details, error.requestId], [400, 'VALIDATION_ERROR', { query: 'Describe what to find' }, 'r1']);
    return true;
  });
});

test('an unreachable or unrelated server is reported as such', async (t) => {
  const { shade } = await setup(t, () => ({ text: '<html>' }));
  await assert.rejects(shade.documents.get('doc_12345678'), { code: 'UNEXPECTED_RESPONSE' });
  await assert.rejects(new Shade({ baseUrl: 'http://127.0.0.1:1', maxRetries: 0 }).documents.get('x'), { code: 'NETWORK_ERROR', status: 0 });
});
