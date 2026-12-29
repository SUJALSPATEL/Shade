import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';

if (process.env.GCS_INTEGRATION_CONFIRM !== 'I_UNDERSTAND_THIS_WRITES_TO_THE_CONFIGURED_BUCKET') {
  throw new Error('Set GCS_INTEGRATION_CONFIRM=I_UNDERSTAND_THIS_WRITES_TO_THE_CONFIGURED_BUCKET to run the real bucket test.');
}
const bucket = process.env.S3_BUCKET;
if (!bucket) throw new Error('S3_BUCKET is required.');
const client = new S3Client({
  region: process.env.S3_REGION || 'auto',
  endpoint: process.env.S3_ENDPOINT || undefined,
  forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
  ...(process.env.S3_ACCESS_KEY_ID ? {
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
    },
  } : {}),
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});
const key = `shade-integration/${randomUUID()}.txt`;
const expected = Buffer.from(`SHADE GCS integration ${randomUUID()}`);
let uploaded = false;
try {
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: expected, ContentType: 'text/plain' }));
  uploaded = true;
  const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const actual = Buffer.from(await result.Body!.transformToByteArray());
  if (!actual.equals(expected)) throw new Error('Read bytes differ from uploaded bytes.');
  console.log(`Upload/read succeeded for ${bucket}/${key}.`);
} finally {
  if (uploaded) {
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    console.log(`Deleted ${bucket}/${key}.`);
  }
  client.destroy();
}
