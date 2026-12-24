import assert from 'node:assert/strict';
import { Shade } from '../packages/sdk/src/index.js';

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

/** A one-page PDF, written by hand so this needs no library. */
function pdf(lines: Array<[size: number, text: string]>): Uint8Array {
  let y = 760;
  const content = lines.map(([size, text]) => `BT /F1 ${size} Tf 72 ${(y -= size * 2)} Td (${text}) Tj ET`).join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let file = '%PDF-1.4\n';
  const offsets = objects.map((body, at) => {
    const offset = file.length;
    file += `${at + 1} 0 obj\n${body}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const start = file.length;
  file += `xref\n0 6\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return new TextEncoder().encode(file);
}

const started = performance.now();
const shade = new Shade({ apiKey: await apiKey(), baseUrl });
const file = { filename: 'smoke.pdf', data: pdf([[22, 'Supply Agreement'], [11, 'Either party may terminate with thirty days notice.'], [11, 'Invoices are payable within forty five days.']]) };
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
