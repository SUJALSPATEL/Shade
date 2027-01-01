import { Client, ownDatabase, startApp } from './helpers.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import dns from 'node:dns';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { S3_KEYS, fakeS3 } from './fake-s3.js';

// Bucket host names of the fake server lead to this machine.
const lookup = dns.lookup;
(dns as { lookup: unknown }).lookup = (host: string, ...rest: unknown[]) =>
  (lookup as (...args: unknown[]) => void)(host.endsWith('.s3.test') ? '127.0.0.1' : host, ...rest);

process.env.PGPOOL_IDLE_TIMEOUT_MS = '1000';
const database = await ownDatabase();
const { S3Storage } = await import('../src/storage/s3.js');
const { ObjectNotFoundError, ObjectTooLargeError, setStorage } = await import('../src/storage/index.js');
const { parseConfig } = await import('../src/config/env.js');
const { pool } = await import('../src/db/client.js');

const s3 = await fakeS3({ corsOrigin: 'https://shade.example' });
const settings = { ...S3_KEYS, endpoint: `http://s3.test:${s3.port}`, forcePathStyle: false, directUploads: true };
const storage = new S3Storage(settings);
const { app, close } = await startApp();
after(async () => { await close(); await s3.close(); await database.drop(); });

const MB = 1024 * 1024;
const pdf = (size: number) => { const bytes = Buffer.alloc(size, 'x'); bytes.write('%PDF-1.7'); return bytes; };
const put = (key: string, body: Buffer, maxBytes = 50 * MB, target = storage) =>
  target.putStream({ key, stream: Readable.from(body.length ? [body.subarray(0, 100), body.subarray(100)] : []), contentType: 'application/pdf', maxBytes });

test('both URL styles reach the bucket, and virtual-hosted is the default', async () => {
  s3.requests.length = 0;
  await storage.put({ key: 'raw/a/b.pdf', body: 'x', contentType: 'application/pdf' });
  await new S3Storage({ ...settings, endpoint: s3.url, forcePathStyle: true }).put({ key: 'raw/a/c.pdf', body: 'x', contentType: 'application/pdf' });
  assert.deepEqual(s3.requests, [
    `PUT shade-test.s3.test:${s3.port} /raw/a/b.pdf`,
    `PUT 127.0.0.1:${s3.port} /shade-test/raw/a/c.pdf`,
  ]);
  const env = { DATABASE_URL: 'postgres://x', SHADE_SECRET: 'a-secret-long-enough' };
  assert.equal(parseConfig(env).S3_FORCE_PATH_STYLE, false);
  assert.equal(parseConfig({ ...env, S3_FORCE_PATH_STYLE: 'true' }).S3_FORCE_PATH_STYLE, true);
});

test('reads, ranges, missing objects and deletions work', async () => {
  await put('raw/r/one.pdf', pdf(2_000));
  await put('raw/r/two.pdf', pdf(10));
  await put('raw/rest.pdf', pdf(10));
  assert.deepEqual(await storage.get('raw/r/one.pdf'), pdf(2_000));
  assert.equal((await storage.getStart('raw/r/one.pdf', 8)).toString(), '%PDF-1.7');
  assert.equal((await storage.head('raw/r/one.pdf'))?.sizeBytes, 2_000);
  assert.equal(await storage.head('raw/r/none.pdf'), null);
  await assert.rejects(storage.get('raw/r/none.pdf'), ObjectNotFoundError);
  await storage.deletePrefix('raw/r/');
  assert.deepEqual([...s3.objects.keys()].filter((key) => key.startsWith('raw/r')), ['raw/rest.pdf']);
  await storage.delete('raw/rest.pdf');
  assert.equal(s3.objects.has('raw/rest.pdf'), false);
});

test('a stream is stored whole, in parts when it is large', async () => {
  for (const size of [0, 100, 5 * MB, 12 * MB + 7]) {
    s3.requests.length = 0;
    const stored = await put('raw/s/file.pdf', size ? pdf(size) : Buffer.alloc(0));
    assert.equal(stored.sizeBytes, size);
    assert.equal(s3.objects.get('raw/s/file.pdf')?.body.length, size);
    if (size) assert.ok(s3.objects.get('raw/s/file.pdf')!.body.equals(pdf(size)));
  }
  assert.ok(s3.requests.length >= 4, 'several parts');
});

test('a stream over the limit, or one that breaks off, leaves nothing behind', async () => {
  await assert.rejects(put('raw/t/big.pdf', pdf(8 * MB), 7 * MB), ObjectTooLargeError);
  const broken = Readable.from((async function* () { yield pdf(6 * MB); throw new Error('client went away'); })());
  await assert.rejects(storage.putStream({ key: 'raw/t/cut.pdf', stream: broken, contentType: 'application/pdf', maxBytes: 50 * MB }));
  assert.equal(s3.openUploads, 0);
  assert.deepEqual([...s3.objects.keys()].filter((key) => key.startsWith('raw/t/')), []);
});

test('a signed upload takes only the declared type and size', async () => {
  const body = pdf(1_000);
  const target = await storage.createUploadTarget({ key: 'raw/p/up.pdf', contentType: 'application/pdf', expiresInSeconds: 60, sizeBytes: body.length });
  assert.match(target!.url, /^http:\/\/shade-test\.s3\.test:/);
  const send = (bytes: Buffer, type: string) => fetch(target!.url, { method: 'PUT', body: new Uint8Array(bytes), headers: { 'content-type': type } });
  assert.equal((await send(pdf(1_001), 'application/pdf')).status, 403);
  assert.equal((await send(body, 'text/html')).status, 403);
  assert.equal(s3.objects.has('raw/p/up.pdf'), false);
  assert.equal((await send(body, 'application/pdf')).status, 200);
});

/* ── Through the API ─────────────────────────────────────────────────────── */

async function uploadThroughApi(body: Buffer, directUploads: boolean) {
  setStorage(new S3Storage({ ...settings, directUploads }));
  const user = new Client(app);
  await user.register();
  const presigned = await user.call('POST', '/api/uploads/presign', { filename: 'r.pdf', mimeType: 'application/pdf', sizeBytes: body.length });
  const url = new URL(presigned.body.uploadUrl);
  if (directUploads) {
    assert.equal(url.hostname, 'shade-test.s3.test');
    assert.equal((await fetch(url, { method: 'PUT', body: new Uint8Array(body), headers: presigned.body.headers })).status, 200);
  } else {
    assert.equal(url.pathname, `/api/uploads/direct/${presigned.body.ticketId}`);
    assert.equal((await user.call('PUT', url.pathname + url.search, body, { 'content-type': 'application/pdf' })).status, 201);
  }
  return user.call('POST', '/api/documents', { ticketId: presigned.body.ticketId, operation: 'PARSE' });
}

test('a document is created from a bucket upload, direct or through the API', async () => {
  for (const direct of [true, false]) {
    const created = await uploadThroughApi(pdf(6 * MB), direct);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.document.sizeBytes, 6 * MB);
  }
});

test('an upload that is not a PDF is refused and deleted', async () => {
  for (const direct of [true, false]) {
    s3.objects.clear();
    const created = await uploadThroughApi(Buffer.alloc(3_000, 'x'), direct);
    assert.equal(created.body.error?.code, 'INVALID_FILE_TYPE', JSON.stringify(created.body));
    assert.equal(s3.objects.size, 0);
  }
});

/* ── Going idle ──────────────────────────────────────────────────────────── */

test('the pool opens nothing for a liveness check and closes its connections when idle', async () => {
  while (pool.totalCount > 0) await sleep(100);
  const live = await app.inject({ url: '/api/health/live' });
  assert.equal(live.statusCode, 200);
  assert.equal(pool.totalCount, 0, 'the liveness check used the database');
  await Promise.all([pool.query('SELECT 1'), pool.query('SELECT 1')]);
  assert.ok(pool.totalCount > 0);
  await sleep(1_500);
  assert.equal(pool.totalCount, 0, 'a connection stayed open');
  assert.equal(parseConfig({ DATABASE_URL: 'postgres://x', SHADE_SECRET: 'a-secret-long-enough' }).PGPOOL_IDLE_TIMEOUT_MS, 10_000);
});

/* ── The script that checks a real bucket ────────────────────────────────── */

const script = fileURLToPath(new URL('../../../scripts/test-s3-compatible-bucket.mts', import.meta.url));
async function bucketScript(env: Record<string, string>): Promise<{ code: number; output: string }> {
  let output = '';
  const child = execFile(process.execPath, ['--import', 'tsx', script], { env: { PATH: process.env.PATH, ...env } });
  child.stdout!.on('data', (text: string) => (output += text));
  child.stderr!.on('data', (text: string) => (output += text));
  const [code] = (await once(child, 'close')) as [number];
  return { code, output };
}

test('the bucket script checks every operation and cleans up', async () => {
  s3.objects.clear();
  const env = {
    S3_ENDPOINT: s3.url, S3_BUCKET: S3_KEYS.bucket, S3_REGION: S3_KEYS.region, S3_FORCE_PATH_STYLE: 'true',
    S3_ACCESS_KEY_ID: S3_KEYS.accessKeyId, S3_SECRET_ACCESS_KEY: S3_KEYS.secretAccessKey,
  };
  const confirmed = { ...env, S3_TEST_CONFIRM: 'I_UNDERSTAND_THIS_WRITES_TO_THE_CONFIGURED_BUCKET' };
  const before = s3.requests.length;
  const [incomplete, unconfirmed] = await Promise.all([bucketScript({ S3_BUCKET: 'b' }), bucketScript(env)]);
  assert.equal(incomplete.code, 1);
  assert.match(incomplete.output, /S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY/);
  assert.equal(unconfirmed.code, 1);
  assert.equal(s3.requests.length, before, 'nothing is sent without confirmation');

  const good = await bucketScript({ ...confirmed, S3_TEST_ORIGIN: 'https://shade.example' });
  assert.equal(good.code, 0, good.output);
  assert.match(good.output, /ok {2}browser preflight[\s\S]*ok {2}presigned PUT of another size is refused[\s\S]*works with Shade/);
  assert.equal(s3.objects.size, 0);

  const wrongOrigin = await bucketScript({ ...confirmed, S3_TEST_ORIGIN: 'https://other.example' });
  assert.equal(wrongOrigin.code, 1);
  assert.ok(!(good.output + wrongOrigin.output).includes(S3_KEYS.secretAccessKey));
});
