/**
 * Runs the API image as the hosted service runs it, limited to 512 MB without
 * swap, and sends it 50 MB uploads: npm run test:memory
 *
 * Needs Docker on Linux, the image `shade-api`, and DATABASE_URL pointing at a
 * disposable PostgreSQL. It also runs the migration command of
 * .railway/railway.ts in the image. Uploads go through the API, which takes
 * more memory than uploads straight to the bucket.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { S3_KEYS, fakeS3 } from '../apps/api/test/fake-s3.js';

const LIMIT = '512m';
const PORT = 4100;
const base = `http://127.0.0.1:${PORT}`;
const name = 'shade-api-memory';
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('Set DATABASE_URL to a disposable database.');

const s3 = await fakeS3();
const env: Record<string, string> = {
  PORT: String(PORT), LOG_LEVEL: 'warn', DATABASE_URL: databaseUrl,
  SHADE_SECRET: 'container-memory-check-only-0000', WORKER_SHARED_TOKEN: 'container-memory-check-only-0000',
  API_PUBLIC_URL: base, API_CORS_ORIGINS: 'https://shade.example',
  // Nothing listens there, so each job loads the Modal SDK and is refused.
  QUEUE_DRIVER: 'modal', MODAL_TOKEN_ID: 'ak-none', MODAL_TOKEN_SECRET: 'as-none', MODAL_SERVER_URL: 'http://127.0.0.1:9',
  STORAGE_DRIVER: 's3', S3_ENDPOINT: s3.url, S3_BUCKET: S3_KEYS.bucket, S3_REGION: S3_KEYS.region, S3_FORCE_PATH_STYLE: 'true',
  S3_ACCESS_KEY_ID: S3_KEYS.accessKeyId, S3_SECRET_ACCESS_KEY: S3_KEYS.secretAccessKey, S3_DIRECT_UPLOADS: 'false',
};
const options = ['--network', 'host', '--memory', LIMIT, '--memory-swap', LIMIT, ...Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`])];

const size = 50 * 1024 * 1024;
const file = new Uint8Array(size).fill(120);
file.set(new TextEncoder().encode('%PDF-1.7'));

async function upload(): Promise<void> {
  const signUp = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `memory-${crypto.randomUUID()}@example.test`, password: crypto.randomUUID(), name: 'Memory test' }),
  });
  assert.equal(signUp.status, 201);
  const cookie = signUp.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  const post = (path: string, body: object) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
  const ticket = (await (await post('/api/uploads/presign', { filename: 'big.pdf', mimeType: 'application/pdf', sizeBytes: size })).json()) as
    { ticketId: string; uploadUrl: string; headers: Record<string, string> };
  const put = await fetch(ticket.uploadUrl, { method: 'PUT', headers: ticket.headers, body: file });
  assert.equal(put.status, 201, await put.text());
  const created = await post('/api/documents', { ticketId: ticket.ticketId, operation: 'PARSE' });
  assert.equal(created.status, 201, await created.text());
}

try {
  docker('run', '--rm', ...options, 'shade-api', 'sh', '-c', 'cd /app/apps/api && node --import tsx src/db/migrate.ts');
  docker('run', '--detach', '--name', name, ...options, 'shade-api');
  const deadline = Date.now() + 30_000;
  while (!(await fetch(`${base}/api/health/live`).then((reply) => reply.ok, () => false))) {
    assert.ok(Date.now() < deadline, `the API did not start: ${docker('logs', name)}`);
    await sleep(250);
  }
  const peak = () => Math.round(Number(docker('exec', name, 'cat', '/sys/fs/cgroup/memory.peak')) / 1024 / 1024);
  console.log(`started: peak ${peak()} MiB of ${LIMIT}`);
  await upload();
  console.log(`one 50 MB upload: peak ${peak()} MiB`);
  await Promise.all([upload(), upload(), upload()]);
  console.log(`three at once: peak ${peak()} MiB`);
  const state = JSON.parse(docker('inspect', '--format', '{{json .State}}', name)) as { Running: boolean; OOMKilled: boolean };
  assert.deepEqual({ running: state.Running, outOfMemory: state.OOMKilled }, { running: true, outOfMemory: false });
  docker('stop', '--time', '30', name);
  assert.equal(docker('inspect', '--format', '{{.State.ExitCode}}', name), '0', 'did not shut down cleanly');
  console.log('ok: stayed within the limit and shut down cleanly');
} finally {
  try { docker('rm', '--force', name); } catch { /* it never started */ }
  await s3.close();
}
