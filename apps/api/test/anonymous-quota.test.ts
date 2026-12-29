import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;
let close: () => Promise<void>;
let dispatcher: import('./helpers.js').FakeDispatcher;
let Client: typeof import('./helpers.js').Client;

before(async () => {
  process.env.ANONYMOUS_DAILY_JOB_QUOTA = '1';
  process.env.CLIENT_ADDRESS_SECRET = 'test-shared-client-address-secret';
  const helpers = await import('./helpers.js');
  ({ app, dispatcher, close } = await helpers.startApp());
  Client = helpers.Client;
});
after(() => close());

function signedAddress(address: string) {
  const signature = createHmac('sha256', process.env.CLIENT_ADDRESS_SECRET!).update(address).digest('hex');
  return { 'x-shade-client-address': address, 'x-shade-client-address-signature': signature };
}

function uniqueAddress() {
  const random = crypto.randomUUID().replaceAll('-', '');
  return `2001:db8:${random.slice(0, 4)}:${random.slice(4, 8)}:${random.slice(8, 12)}:${random.slice(12, 16)}::1`;
}

async function uploaded(client: InstanceType<typeof Client>, address: string): Promise<string> {
  const body = Buffer.from('%PDF-1.7 test');
  const headers = signedAddress(address);
  const presign = await client.call(
    'POST', '/api/uploads/presign', { filename: 'anonymous.pdf', mimeType: 'application/pdf', sizeBytes: body.length }, headers,
  );
  assert.equal(presign.status, 200);
  const target = new URL(presign.body.uploadUrl);
  const put = await client.call('PUT', target.pathname + target.search, body, { 'content-type': 'application/pdf' });
  assert.equal(put.status, 201);
  return presign.body.ticketId as string;
}

test('new anonymous sessions share the signed per-address daily usage cap', async () => {
  const address = uniqueAddress();
  const first = new Client(app);
  const second = new Client(app);
  const firstDocument = await first.call('POST', '/api/documents', { ticketId: await uploaded(first, address), operation: 'PARSE' }, signedAddress(address));
  assert.equal(firstDocument.status, 201);
  const secondDocument = await second.call('POST', '/api/documents', { ticketId: await uploaded(second, address), operation: 'PARSE' }, signedAddress(address));
  assert.deepEqual([secondDocument.status, secondDocument.body.error.code], [402, 'QUOTA_EXCEEDED']);
});

test('anonymous callers cannot start Extract or Classify', async () => {
  const address = uniqueAddress();
  const visitor = new Client(app);
  const created = await visitor.call('POST', '/api/documents', {
    ticketId: await uploaded(visitor, address), operation: 'PARSE',
  }, signedAddress(address));
  assert.equal(created.status, 201);
  const result = await visitor.call('POST', '/api/jobs', {
    documentId: created.body.document.id,
    operation: 'EXTRACT',
    extractInput: { schemaName: 'Invoice', fields: [{ name: 'total', type: 'number' }] },
  }, signedAddress(address));
  assert.deepEqual([result.status, result.body.error.code], [401, 'UNAUTHENTICATED']);
  assert.equal(dispatcher.for(created.body.job.id).length, 1);
});
