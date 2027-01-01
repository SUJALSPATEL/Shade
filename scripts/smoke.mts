import assert from 'node:assert/strict';
import { Shade } from '../packages/sdk/src/index.js';
import { samplePdf } from './sample-pdf.mjs';

/**
 * Checks a running Shade from the outside: npm run smoke -- http://localhost:3000
 *
 * Signs up a throwaway account, then uploads, parses, searches and deletes a
 * small PDF through the public API. Needs no language model. Do not point it at
 * a production database: the account stays.
 */
const baseUrl = process.argv[2] ?? 'http://localhost:3000';

async function apiKey(): Promise<string> {
  const post = (path: string, body: object, cookie = '') =>
    fetch(baseUrl + path, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
  const signUp = await post('/api/auth/register', { email: `smoke-${crypto.randomUUID()}@example.test`, password: crypto.randomUUID(), name: 'Smoke test' });
  assert.equal(signUp.status, 201, await signUp.clone().text());
  const cookie = signUp.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  const created = await post('/api/keys', { name: 'smoke', expiresInDays: 1 }, cookie);
  assert.equal(created.status, 201, await created.clone().text());
  return ((await created.json()) as { secret: string }).secret;
}

const started = performance.now();
const shade = new Shade({ apiKey: await apiKey(), baseUrl });
const file = { filename: 'smoke.pdf', data: samplePdf() };
const { documentId, result } = await shade.parse(file, { timeoutMs: 90_000 });
assert.equal(result.document.pageCount, 1);
const markdown = await shade.documents.markdown(documentId);
assert.match(markdown, /# Supply Agreement/);
const { matches } = await shade.search(documentId, 'terminating the agreement');
assert.match(matches[0]?.text ?? '', /terminate/);
assert.ok((await shade.documents.pageImage(documentId, result.pages[0]!.image!)).length > 1000);
await shade.documents.delete(documentId);
await assert.rejects(shade.documents.get(documentId), { status: 404 });
console.log(`ok: uploaded, parsed, searched and deleted a PDF in ${((performance.now() - started) / 1000).toFixed(1)} s`);
