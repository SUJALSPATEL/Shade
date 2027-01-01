/**
 * The hosted setup on one machine: npm run test:modal
 *
 * The API in Modal mode, a fake bucket, and the real functions of
 * services/worker/modal_app.py, which run the real worker. Only Modal is
 * missing: its calls run the functions here. Needs TEST_DATABASE_URL and the
 * worker's Python packages (requirements-dev.txt).
 */
import { Client, ownDatabase } from '../apps/api/test/helpers.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { S3_KEYS, fakeS3 } from '../apps/api/test/fake-s3.js';
import type { ModalCall } from '../apps/api/src/queue/modal-thread.js';
import { samplePdf } from './sample-pdf.mjs';

const workerRoot = fileURLToPath(new URL('../services/worker/', import.meta.url));
const python = process.env.WORKER_PYTHON
  ?? ['.venv/Scripts/python.exe', '.venv/bin/python'].map((path) => workerRoot + path).find(existsSync) ?? 'python';

const database = await ownDatabase();
const s3 = await fakeS3();
const { buildServer } = await import('../apps/api/src/server.js');
const { ModalJobDispatcher } = await import('../apps/api/src/queue/modal.js');
const { S3Storage } = await import('../apps/api/src/storage/s3.js');
const { setStorage } = await import('../apps/api/src/storage/index.js');
const { closePool } = await import('../apps/api/src/db/client.js');
setStorage(new S3Storage({ ...S3_KEYS, endpoint: s3.url, forcePathStyle: true, directUploads: true }));

/** Stands in for Modal: accepts a call at once and runs the function beside it. */
const modal = {
  calls: [] as ModalCall[],
  running: [] as Array<Promise<{ call: ModalCall; code: number; output: string }>>,
  down: false,
  /** Settings for the next call only. */
  nextEnv: {} as Record<string, string>,
  async run(calls: ModalCall[]) {
    if (modal.down) throw new Error('Modal is down');
    return calls.map((call) => {
      modal.calls.push(call);
      modal.running.push(runFunction(call));
      return { functionCallId: `fc-${modal.calls.length}` };
    });
  },
};

async function runFunction(call: ModalCall): Promise<{ call: ModalCall; code: number; output: string }> {
  const env = modal.nextEnv;
  modal.nextEnv = {};
  const child = spawn(python, ['-c', 'import json, sys, modal_app; getattr(modal_app, sys.argv[1]).local(*json.loads(sys.argv[2]))', call.functionName, JSON.stringify(call.args)], {
    cwd: workerRoot,
    env: {
      ...process.env,
      // The Secret, and the image's own settings.
      API_PUBLIC_URL: apiUrl, API_INTERNAL_URL: '', WORKER_SHARED_TOKEN: 'test-worker-token',
      S3_ENDPOINT: s3.url, S3_BUCKET: S3_KEYS.bucket, S3_REGION: S3_KEYS.region, S3_FORCE_PATH_STYLE: 'true',
      S3_ACCESS_KEY_ID: S3_KEYS.accessKeyId, S3_SECRET_ACCESS_KEY: S3_KEYS.secretAccessKey,
      NODE_ENV: 'production', STORAGE_DRIVER: 's3', PYTHONUNBUFFERED: '1', LOG_LEVEL: 'info',
      ...env,
    },
  });
  let output = '';
  child.stdout.on('data', (text: Buffer) => (output += text));
  child.stderr.on('data', (text: Buffer) => (output += text));
  const [code] = (await once(child, 'close')) as [number];
  return { call, code, output };
}

const app = await buildServer({ dispatcher: new ModalJobDispatcher((calls) => modal.run(calls), () => undefined) });
const apiUrl = await app.listen({ port: 0, host: '127.0.0.1' });
after(async () => { await Promise.all(modal.running); await app.close(); await closePool(); await s3.close(); await database.drop(); });

const user = new Client(app);
await user.register();

/** Uploads to the bucket with the signed URL, as a browser does, and starts a parse. */
async function startParse(): Promise<{ documentId: string; jobId: string }> {
  const file = samplePdf();
  const { body: upload } = await user.call('POST', '/api/uploads/presign', { filename: 'agreement.pdf', mimeType: 'application/pdf', sizeBytes: file.length });
  const put = await fetch(upload.uploadUrl, { method: upload.method, headers: upload.headers, body: new Blob([file]) });
  assert.equal(put.status, 200);
  const created = await user.call('POST', '/api/documents', { ticketId: upload.ticketId, operation: 'PARSE' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return { documentId: created.body.document.id, jobId: created.body.job.id };
}

async function waitFor(jobId: string, status: string): Promise<void> {
  const deadline = Date.now() + 40_000;
  for (;;) {
    const { body } = await user.call('GET', `/api/jobs/${jobId}`);
    const now = body.job.status as string;
    if (now === status) return;
    if (now === 'FAILED' || Date.now() > deadline) {
      const outputs = (await Promise.all(modal.running)).map(({ output }) => output).join('\n');
      assert.fail(`the job is ${now}, not ${status}: ${JSON.stringify(body)}\n${outputs}`);
    }
    await sleep(100);
  }
}

async function checkResult(documentId: string): Promise<void> {
  const markdown = await user.call('GET', `/api/documents/${documentId}/markdown`);
  assert.match(markdown.body.markdown, /# Supply Agreement[\s\S]*thirty days notice/);
  const json = await user.call('GET', `/api/documents/${documentId}/json`);
  assert.equal(json.body.document.pageCount, 1);
  assert.ok(json.body.chunks.length >= 2);
  const image = await user.call('GET', `/api/documents/${documentId}/pages/${json.body.pages[0].image}`);
  assert.equal(image.status, 200);
  const { body: detail } = await user.call('GET', `/api/documents/${documentId}`);
  assert.equal(detail.document.status, 'READY', JSON.stringify(detail));
  // The upload is gone, the results are kept.
  assert.deepEqual([...s3.objects.keys()].filter((key) => key.startsWith('raw/')), []);
  assert.ok([...s3.objects.keys()].some((key) => key.startsWith(`artifacts/${documentId}/`)));
}

test('an upload is parsed by run_job, stored, reported and its PDF deleted', async () => {
  const { documentId, jobId } = await startParse();
  assert.deepEqual(modal.calls, [{ functionName: 'run_job', args: [jobId] }]);
  await waitFor(jobId, 'COMPLETED');
  assert.equal((await modal.running[0]!).code, 0);
  await checkResult(documentId);

  // Modal may deliver a call twice. The second finds nothing to do.
  const before = [...s3.objects.keys()];
  const again = await runFunction({ functionName: 'run_job', args: [jobId] });
  assert.equal(again.code, 0, again.output);
  assert.match(again.output, /job\.skipped/);
  assert.deepEqual([...s3.objects.keys()], before);
});

test('a failed attempt is started again by recover_after', async () => {
  modal.calls = [];
  modal.nextEnv = { S3_SECRET_ACCESS_KEY: 'wrong' };
  const { documentId, jobId } = await startParse();
  await waitFor(jobId, 'COMPLETED');
  assert.deepEqual(modal.calls.map(({ functionName }) => functionName), ['run_job', 'recover_after', 'run_job']);
  const delay = modal.calls[1]!.args[0] as number;
  assert.ok(delay > 0 && delay <= 30, `waited ${delay} s`);
  await checkResult(documentId);
});

test('a job Modal did not accept is sent by the next maintenance run', async () => {
  modal.calls = [];
  modal.down = true;
  const { documentId, jobId } = await startParse();
  assert.equal((await user.call('GET', `/api/jobs/${jobId}`)).body.job.status, 'QUEUED');
  modal.down = false;
  const hourly = await runFunction({ functionName: 'hourly_maintenance', args: [] });
  assert.equal(hourly.code, 0, hourly.output);
  await waitFor(jobId, 'COMPLETED');
  assert.deepEqual(modal.calls.map(({ functionName }) => functionName), ['run_job']);
  await checkResult(documentId);
});
