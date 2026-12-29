import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;
let close: () => Promise<void>;
let owner: import('./helpers.js').Client;
let worker: import('./helpers.js').FakeWorker;
let dispatcher: import('./helpers.js').FakeDispatcher;

before(async () => {
  process.env.MAX_ACTIVE_JOBS = '1';
  const helpers = await import('./helpers.js');
  ({ app, dispatcher, close } = await helpers.startApp());
  owner = new helpers.Client(app);
  await owner.register();
  worker = new helpers.FakeWorker(app);
});
after(() => close());

test('retrying document creation after the active-job limit creates its missing job', async () => {
  const first = await owner.document({ operation: 'PARSE' });
  const ticketId = await owner.upload();
  const rejected = await owner.call('POST', '/api/documents', { ticketId, operation: 'PARSE' });
  assert.equal(rejected.status, 429);

  const documentRows = await (await import('../src/db/client.js')).query<{ document_id: string }>(
    'SELECT document_id FROM upload_tickets WHERE id = $1', [ticketId],
  );
  const documentId = documentRows.rows[0]?.document_id;
  assert.ok(documentId, 'the first request saved the document before its job limit error');

  await worker.start(first.jobId);
  assert.equal((await worker.completeParse(dispatcher.for(first.jobId)[0]!)).status, 200);

  const retried = await owner.call('POST', '/api/documents', { ticketId, operation: 'PARSE' });
  assert.equal(retried.status, 200);
  assert.equal(retried.body.document.id, documentId);
  assert.ok(retried.body.job?.id);
});
