import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { Client, FakeWorker, startApp, type FakeDispatcher } from './helpers.js';

let app: FastifyInstance;
let dispatcher: FakeDispatcher;
let close: () => Promise<void>;

before(async () => ({ app, dispatcher, close } = await startApp()));
after(() => close());

const sql = async (text: string, values: unknown[] = []) => (await import('../src/db/client.js')).query(text, values);
async function user(): Promise<Client> {
  const client = new Client(app);
  await client.register();
  return client;
}
async function parsed(client: Client) {
  const { documentId, jobId } = await client.document({ operation: 'PARSE' });
  const worker = new FakeWorker(app);
  await worker.start(jobId);
  await worker.completeParse(dispatcher.for(jobId)[0]!);
  return { documentId, jobId };
}

test('nobody can reach another owner’s documents or jobs', async () => {
  const [alice, mallory, visitor] = [await user(), await user(), new Client(app)];
  const { documentId, jobId } = await parsed(alice);
  const requests: Array<['GET' | 'POST' | 'DELETE' | 'PATCH', string, unknown?]> = [
    ['GET', `/api/documents/${documentId}`],
    ['GET', `/api/documents/${documentId}/markdown`],
    ['GET', `/api/documents/${documentId}/json`],
    ['GET', `/api/documents/${documentId}/chunks`],
    ['GET', `/api/documents/${documentId}/sections`],
    ['GET', `/api/documents/${documentId}/sections/s1`],
    ['GET', `/api/documents/${documentId}/pages/page-0001.webp`],
    ['GET', `/api/documents/${documentId}/raw`],
    ['GET', `/api/documents/${documentId}/activity`],
    ['PATCH', `/api/documents/${documentId}`, { projectId: null }],
    ['DELETE', `/api/documents/${documentId}`],
    ['GET', `/api/jobs/${jobId}`],
    ['POST', `/api/jobs/${jobId}/cancel`],
    ['POST', `/api/jobs/${jobId}/retry`],
    ['POST', '/api/jobs', { documentId, operation: 'PARSE' }],
    ['POST', '/api/split', { documentId, query: 'termination' }],
  ];
  for (const client of [mallory, visitor]) {
    for (const [method, url, payload] of requests) {
      const { status, body } = await client.call(method, url, payload);
      assert.deepEqual([method, url, status, body.error?.code], [method, url, 404, 'NOT_FOUND']);
    }
  }
  assert.equal((await alice.call('GET', `/api/documents/${documentId}`)).status, 200);
});

test('results can be read in every form', async () => {
  const alice = await user();
  const { documentId } = await parsed(alice);
  const get = (path: string, headers = {}) => alice.call('GET', `/api/documents/${documentId}${path}`, undefined, headers);
  assert.match((await get('/markdown')).body.markdown, /^# Agreement/);
  assert.match((await get('/markdown', { accept: 'text/markdown' })).body, /^# Agreement/);
  assert.equal((await get('/markdown?profile=agent')).body.profile, 'agent');
  assert.equal((await get('/markdown?profile=nonsense')).status, 400);
  assert.equal((await get('/json')).body.schemaVersion, 2);
  assert.equal((await get('/chunks?type=heading')).body.chunks.length, 2);
  assert.equal((await get('/sections')).body.sections.length, 2);
  // The title holds a character outside the BMP; offsets must still line up.
  assert.equal((await get('/sections/s1')).body.markdown, '## Termination\n\nEither party may terminate with 30 days notice.\n\n');
  const page = await get('/pages/page-0001.webp');
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-security-policy']), /sandbox/);
});

test('reading leaves no session behind; uploading creates one', async () => {
  const count = async () => Number((await sql('SELECT count(*) AS count FROM sessions')).rows[0]?.count);
  const visitor = new Client(app);
  const before = await count();
  assert.equal((await visitor.call('GET', '/api/health/live')).status, 200);
  assert.equal((await visitor.call('GET', '/api/auth/session')).status, 401);
  assert.deepEqual((await visitor.call('GET', '/api/documents')).body.data, []);
  assert.equal(visitor.cookie, '');
  await visitor.upload();
  assert.notEqual(visitor.cookie, '');
  assert.ok((await count()) >= before + 1);
});

test('signing up keeps the documents uploaded before, and quota applies until then', async () => {
  const visitor = new Client(app);
  const first = await parsed(visitor);
  await visitor.document({ operation: 'PARSE' });
  const blocked = await visitor.call('POST', '/api/documents', { ticketId: await visitor.upload(), operation: 'PARSE' });
  assert.equal(blocked.body.error.code, 'QUOTA_EXCEEDED');
  await visitor.register();
  assert.equal((await visitor.call('GET', `/api/documents/${first.documentId}/markdown`)).status, 200);
  assert.equal((await visitor.document({ operation: 'PARSE' })).jobId.startsWith('job_'), true);
});

test('a run that failed does not use up the preview', async () => {
  const visitor = new Client(app);
  const worker = new FakeWorker(app);
  for (let round = 0; round < 3; round += 1) {
    const { jobId } = await visitor.document({ operation: 'PARSE' });
    await worker.start(jobId);
    await worker.report(jobId, 'fail', { attempt: 1, error: { code: 'CORRUPT_DOCUMENT', message: 'Broken.', retryable: false } });
  }
  assert.equal((await visitor.call('GET', '/api/auth/session')).body.jobsRemaining, 2);
});

test('uploads are checked by content, size and signature', async () => {
  const alice = await user();
  const presign = (body: Record<string, unknown>) =>
    alice.call('POST', '/api/uploads/presign', { filename: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 10, ...body });
  assert.equal((await presign({ mimeType: 'text/html' })).body.error.code, 'INVALID_FILE_TYPE');
  assert.equal((await presign({ sizeBytes: 1e12 })).body.error.code, 'FILE_TOO_LARGE');

  const disguised = await alice.upload('<html>not a pdf</html>');
  assert.equal((await alice.call('POST', '/api/documents', { ticketId: disguised })).body.error.code, 'INVALID_FILE_TYPE');

  const { uploadUrl } = (await presign({})).body;
  const target = new URL(uploadUrl);
  const put = (search: string, bytes: string) =>
    alice.call('PUT', target.pathname + search, Buffer.from(bytes), { 'content-type': 'application/pdf' });
  assert.equal((await put(target.search.replace(/signature=(.)/, (_, first) => `signature=${first === 'A' ? 'B' : 'A'}`), '%PDF-1.7')).status, 403);
  assert.equal((await put(target.search, '%PDF-1.7 longer than declared')).status, 413);
  assert.equal((await put(target.search, '%PDF-1.7')).status, 201);
  assert.equal((await put(target.search, '%PDF-1.7')).status, 409);
});

test('one upload makes one document, however often it is asked for', async () => {
  const alice = await user();
  const ticketId = await alice.upload();
  const replies = await Promise.all([1, 2, 3].map(() => alice.call('POST', '/api/documents', { ticketId, operation: 'PARSE' })));
  assert.equal(new Set(replies.map((reply) => reply.body.document.id)).size, 1);
  assert.deepEqual(replies.map((reply) => reply.status).sort(), [200, 200, 201]);
});

test('API keys work, cannot manage keys, and stop when revoked', async () => {
  const alice = await user();
  const { apiKey, secret } = (await alice.call('POST', '/api/keys', { name: 'ci' })).body;
  assert.match(secret, /^shade_/);
  const script = new Client(app, secret);
  const { documentId } = await script.document();
  assert.equal((await alice.call('GET', `/api/documents/${documentId}`)).status, 200);
  assert.equal((await script.call('GET', '/api/keys')).status, 403);
  assert.ok(!JSON.stringify((await alice.call('GET', '/api/keys')).body).includes(secret));
  assert.equal((await alice.call('DELETE', `/api/keys/${apiKey.id}`)).status, 204);
  assert.equal((await script.call('GET', '/api/documents')).status, 401);
});

test('state changes from another site are refused', async () => {
  const alice = await user();
  const { documentId } = await alice.document();
  const from = (origin: string) => alice.call('DELETE', `/api/documents/${documentId}`, undefined, { origin });
  assert.equal((await from('https://evil.example')).status, 403);
  assert.equal((await from('http://localhost:3000')).status, 204);
});

test('deleting a document removes its files', async () => {
  const alice = await user();
  const { documentId } = await parsed(alice);
  const { rows } = await sql('SELECT storage_key FROM artifacts WHERE document_id = $1', [documentId]);
  assert.equal(rows.length, 4);
  assert.equal((await alice.call('DELETE', `/api/documents/${documentId}`)).status, 204);
  const { getStorage } = await import('../src/storage/index.js');
  for (const row of rows) assert.equal(await getStorage().head(String(row.storage_key)), null);
});

test('schemas are validated in both forms', async () => {
  const alice = await user();
  const { documentId } = await parsed(alice);
  const extract = (extractInput: unknown) => alice.call('POST', '/api/jobs', { documentId, operation: 'EXTRACT', extractInput });
  const nested = { name: 'parties', type: 'array<object>', fields: [{ name: 'role', type: 'enum', options: ['buyer', 'seller'] }] };
  assert.equal((await extract({ fields: [nested] })).status, 202);
  assert.equal((await extract({ fields: [{ name: 'role', type: 'enum' }] })).body.error.details['extractInput.fields.0.options'], 'Add at least one option');
  assert.equal((await extract({})).status, 400);

  const jsonSchema = {
    type: 'object', required: ['total'],
    properties: { total: { type: 'number' }, due: { type: ['string', 'null'], format: 'date' }, tags: { type: 'array', items: { type: 'string' } } },
  };
  const created = await extract({ jsonSchema });
  assert.equal(created.status, 202);
  assert.deepEqual(dispatcher.for(created.body.job.id)[0]?.input, {
    schemaName: 'extraction',
    fields: [{ type: 'number', name: 'total', required: true }, { type: 'date', name: 'due' }, { type: 'array<string>', name: 'tags' }],
  });

  // As Pydantic writes nested models, nullable ones included.
  const party = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] };
  const withRefs = {
    $defs: { Party: party, Role: { type: 'string', enum: ['buyer'] } },
    properties: {
      parties: { type: 'array', items: { $ref: '#/$defs/Party' } },
      agent: { anyOf: [{ $ref: '#/$defs/Party' }, { type: 'null' }], default: null, description: 'Who signs' },
      role: { allOf: [{ $ref: '#/$defs/Role' }] },
    },
  };
  const referenced = await extract({ jsonSchema: withRefs });
  const name = [{ type: 'string', name: 'name', required: true }];
  assert.deepEqual((dispatcher.for(referenced.body.job.id)[0]!.input as { fields: unknown }).fields, [
    { type: 'array<object>', fields: name, name: 'parties' },
    { type: 'object', fields: name, description: 'Who signs', name: 'agent' },
    { type: 'enum', options: ['buyer'], name: 'role' },
  ]);

  const rejected = async (schema: unknown) => (await extract({ jsonSchema: schema })).body.error.details['extractInput.jsonSchema'];
  assert.match(await rejected({ properties: { a: { $ref: '#/x' } } }), /\$ref/);
  assert.match(await rejected({ $defs: { A: { $ref: '#/$defs/A' } }, properties: { a: { $ref: '#/$defs/A' } } }), /\$ref/);
  assert.match(await rejected({ $defs: { A: { type: 'object', properties: { a: { $ref: '#/$defs/A' } } } }, properties: { a: { $ref: '#/$defs/A' } } }), /nesting/);
  const wide = (next: string) => ({ type: 'object', properties: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}`, { $ref: `#/$defs/${next}` }])) });
  assert.match(await rejected({ $defs: { A: wide('B'), B: wide('C'), C: wide('D'), D: wide('A') }, ...wide('A') }), /at most 128/);
  assert.equal((await alice.call('POST', '/api/schemas', { name: 'Parties', fields: [nested] })).status, 201);
  assert.equal((await alice.call('GET', '/api/schemas')).body.data.length, 1);
});

test('housekeeping removes what was abandoned', async () => {
  const visitor = new Client(app);
  const { documentId } = await visitor.document();
  const unused = await visitor.upload();
  const { getStorage } = await import('../src/storage/index.js');
  const keyOf = async (table: string, id: string) => String((await sql(`SELECT storage_key FROM ${table} WHERE id = $1`, [id])).rows[0]?.storage_key);
  const [documentKey, uploadKey] = [await keyOf('documents', documentId), await keyOf('upload_tickets', unused)];
  await sql("UPDATE upload_tickets SET expires_at = now() - interval '2 hours' WHERE id = $1", [unused]);
  await sql(`UPDATE sessions SET expires_at = now() - interval '1 hour' WHERE id = (SELECT owner_session_id FROM documents WHERE id = $1)`, [documentId]);
  const tick = await app.inject({ method: 'POST', url: '/api/internal/maintenance/tick', headers: { 'x-worker-token': 'test-worker-token' } });
  assert.equal(tick.statusCode, 200);
  assert.equal(await getStorage().head(uploadKey), null);
  assert.equal(await getStorage().head(documentKey), null);
  assert.equal((await sql('SELECT 1 FROM documents WHERE id = $1', [documentId])).rowCount, 0);
});

test('maintenance reports dispatch failures so Cloud Tasks can retry reconciliation', async () => {
  dispatcher.down = true;
  try {
    await new Client(app).document({ operation: 'PARSE' });
    const tick = await app.inject({
      method: 'POST', url: '/api/internal/maintenance/tick',
      headers: { 'x-worker-token': 'test-worker-token' },
    });
    assert.equal(tick.statusCode, 503);
    assert.match(tick.json().error.message, /dispatch/);
  } finally {
    dispatcher.down = false;
  }
});
