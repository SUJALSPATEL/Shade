import {
  DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

/**
 * Checks that a bucket does everything Shade asks of it:
 *
 *   npx tsx scripts/test-s3-compatible-bucket.mts
 *
 * Reads the same S3_* variables as the API. Writes four small objects under
 * raw/shade-bucket-test/ and deletes them. Set S3_TEST_ORIGIN to the web app's
 * address to check the browser upload rules (CORS) as well.
 */
const CONFIRMATION = 'I_UNDERSTAND_THIS_WRITES_TO_THE_CONFIGURED_BUCKET';
const required = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) fail(`Not set: ${missing.join(', ')}`);
if (process.env.S3_TEST_CONFIRM !== CONFIRMATION) fail(`This writes to a real bucket. Set S3_TEST_CONFIRM=${CONFIRMATION} to go ahead.`);

const env = process.env as Record<(typeof required)[number], string>;
const Bucket = env.S3_BUCKET;
const pathStyle = ['true', '1'].includes(process.env.S3_FORCE_PATH_STYLE ?? 'false');
const client = new S3Client({
  region: env.S3_REGION,
  endpoint: env.S3_ENDPOINT,
  forcePathStyle: pathStyle,
  credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

const prefix = `raw/shade-bucket-test/${randomUUID()}/`;
const keys = ['presigned.pdf', 'one.txt', 'two.txt', 'three.txt'].map((name) => prefix + name);
const body = Buffer.from(`%PDF-1.4 shade bucket test ${randomUUID()}`);
const contentType = 'application/pdf';
const list = async () =>
  ((await client.send(new ListObjectsV2Command({ Bucket, Prefix: prefix }))).Contents ?? []).map(({ Key }) => Key).sort();

async function step(name: string, run: () => Promise<void>): Promise<void> {
  await run();
  console.log(`ok  ${name}`);
}

console.log(`Bucket ${Bucket}, ${pathStyle ? 'path-style' : 'virtual-hosted-style'} URLs`);
try {
  const [presigned, ...others] = keys as [string, ...string[]];
  const url = await getSignedUrl(
    client,
    new PutObjectCommand({ Bucket, Key: presigned, ContentType: contentType, ContentLength: body.length }),
    { expiresIn: 300, signableHeaders: new Set(['content-type', 'content-length']) },
  );

  const origin = process.env.S3_TEST_ORIGIN;
  if (origin) {
    await step(`browser preflight from ${origin}`, async () => {
      const reply = await fetch(url, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type' },
      });
      const allowed = (name: string) => (reply.headers.get(name) ?? '').toLowerCase();
      assert.ok(reply.ok, `HTTP ${reply.status}`);
      assert.ok(['*', origin.toLowerCase()].includes(allowed('access-control-allow-origin')), 'the origin is not allowed');
      assert.match(allowed('access-control-allow-methods'), /put/, 'PUT is not allowed');
      assert.match(allowed('access-control-allow-headers'), /content-type|\*/, 'the content-type header is not allowed');
    });
  } else {
    console.log('--  browser preflight skipped: set S3_TEST_ORIGIN to check it');
  }

  await step('presigned PUT', async () => {
    const reply = await fetch(url, { method: 'PUT', body, headers: { 'content-type': contentType, ...(origin ? { origin } : {}) } });
    assert.ok(reply.ok, `HTTP ${reply.status}`);
  });
  await step('presigned PUT of another size is refused', async () => {
    const reply = await fetch(url, { method: 'PUT', body: Buffer.concat([body, body]), headers: { 'content-type': contentType } });
    assert.ok(!reply.ok, 'the bucket accepted a file of a size that was not signed');
  });
  await step('read', async () => {
    const found = await client.send(new GetObjectCommand({ Bucket, Key: presigned }));
    assert.deepEqual(Buffer.from(await found.Body!.transformToByteArray()), body);
    assert.equal(found.ContentType, contentType);
  });
  await step('list', async () => {
    for (const Key of others) await client.send(new PutObjectCommand({ Bucket, Key, Body: 'shade' }));
    assert.deepEqual(await list(), [...keys].sort());
  });
  await step('delete one', async () => {
    await client.send(new DeleteObjectCommand({ Bucket, Key: presigned }));
    await assert.rejects(client.send(new HeadObjectCommand({ Bucket, Key: presigned })));
  });
  await step('delete several', async () => {
    const result = await client.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: others.map((Key) => ({ Key })), Quiet: true } }));
    assert.deepEqual(result.Errors ?? [], []);
    assert.deepEqual(await list(), []);
  });
  console.log('The bucket works with Shade.');
} catch (error) {
  const { name, message } = error as Error;
  console.error(`FAILED  ${name}: ${message}`);
  process.exitCode = 1;
  for (const Key of keys) await client.send(new DeleteObjectCommand({ Bucket, Key })).catch(() => undefined);
} finally {
  client.destroy();
}
