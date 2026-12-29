import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;
let close: () => Promise<void>;
let dispatcher: import('./helpers.js').FakeDispatcher;
let Client: typeof import('./helpers.js').Client;

before(async () => {
  process.env.ACCOUNT_STORAGE_QUOTA_BYTES = '30';
  const helpers = await import('./helpers.js');
  ({ app, close, dispatcher } = await helpers.startApp());
  Client = helpers.Client;
});
after(() => close());

const presign = (client: InstanceType<typeof Client>, sizeBytes: number) => client.call('POST', '/api/uploads/presign', {
  filename: 'quota.pdf', mimeType: 'application/pdf', sizeBytes,
});

test('concurrent upload reservations cannot exceed the account storage quota', async () => {
  const owner = new Client(app);
  await owner.register();
  const first = new Client(app);
  const second = new Client(app);
  first.cookie = owner.cookie;
  second.cookie = owner.cookie;
  const results = await Promise.all([presign(first, 20), presign(second, 20)]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 402]);
  assert.equal(results.find((result) => result.status === 402)?.body.error.code, 'QUOTA_EXCEEDED');
});

test('deleting a document releases its account storage usage', async () => {
  const owner = new Client(app);
  await owner.register();
  const created = await owner.document();
  assert.equal((await presign(owner, 20)).status, 402);
  assert.equal((await owner.call('DELETE', `/api/documents/${created.documentId}`)).status, 204);
  assert.equal((await presign(owner, 20)).status, 200);
});

test('expired incomplete uploads release their reservation after cleanup', async () => {
  const owner = new Client(app);
  const email = await owner.register();
  const ticket = await presign(owner, 20);
  assert.equal(ticket.status, 200);
  const { query } = await import('../src/db/client.js');
  const { accountStorageUsage } = await import('../src/db/repositories/storage-usage.js');
  const user = await query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
  const userId = user.rows[0]?.id;
  assert.ok(userId);
  await query("UPDATE upload_tickets SET expires_at = now() - interval '2 hours' WHERE id = $1", [ticket.body.ticketId]);
  const usageBefore = await accountStorageUsage(userId);
  assert.ok(usageBefore.reservedBytes > 0);
  const { runMaintenance } = await import('../src/services/scheduler.js');
  await runMaintenance(dispatcher, app.log, { housekeeping: true });
  assert.equal((await accountStorageUsage(userId)).reservedBytes, 0);
});
