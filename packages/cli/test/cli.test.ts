import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { strToU8, zipSync } from 'fflate';
import { Shade } from '../../sdk/src/index.js';
import { apiError, fakeApi, parseFlow } from '../../sdk/test/fake-api.js';
import { UsageError, collect, safeName } from '../src/inputs.js';
import { buildMcpServer } from '../src/mcp.js';

const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const PDF = strToU8('%PDF-1.7 test');
const RESULT = { document: { title: 'Q3 [Report]', pageCount: 2 }, warnings: [], assets: [{ name: 'fig-1.png' }], sections: [] };

function folder(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), 'shade-cli-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
async function api(t: TestContext, handler: Parameters<typeof fakeApi>[0]) {
  const fake = await fakeApi(handler);
  t.after(() => fake.close());
  return fake;
}
/** Runs the real command in its own process. */
function shade(args: string[], baseUrl = 'http://127.0.0.1:1'): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', main, ...args], { env: { ...process.env, SHADE_API_KEY: 'shade_test', SHADE_BASE_URL: baseUrl } }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr }));
  });
}

test('names from an archive cannot leave the output folder', () => {
  const cases: Array<[string, string]> = [
    ['../../etc/passwd.pdf', 'etc/passwd'], ['C:\\Windows\\a.pdf', 'C_/Windows/a'], ['/abs/file.PDF', 'abs/file'], ['a/./../b.pdf', 'a/b'],
    ['con.pdf', '_con'], ['nul.x/LPT1.pdf', '_nul.x/_LPT1'], ['..pdf', 'document'], ['x\u0000<y>.pdf', 'x__y_'], ['année 2024.pdf', 'année 2024'],
  ];
  for (const [input, expected] of cases) assert.equal(safeName(input), expected, input);
});

test('a ZIP yields its PDFs, once each, under distinct names', async (t) => {
  const path = join(folder(t), 'documents.zip');
  writeFileSync(path, zipSync({ 'a/report.pdf': PDF, 'A/Report.pdf': strToU8('%PDF-1.7 other'), 'notes.txt': PDF, '__MACOSX/a/._report.pdf': PDF, '../up.pdf': PDF }));
  const sources = await collect([path]);
  assert.deepEqual(sources.map(({ name }) => name).sort(), ['A/Report-2', 'a/report', 'up'].sort());
  const other = (await sources.find(({ name }) => name === 'A/Report-2')!.open()) as { data: Uint8Array; filename: string };
  assert.deepEqual([other.filename, Buffer.from(other.data).toString()], ['Report.pdf', '%PDF-1.7 other']);
});

test('an archive that claims too much is refused before unpacking', async (t) => {
  const path = join(folder(t), 'bomb.zip');
  const zip = Buffer.from(zipSync({ 'big.pdf': randomBytes(400_000) }));
  // Rewrite the uncompressed size in the central directory: a ratio deflate can really reach.
  zip.writeUInt32LE(300_000_000, zip.indexOf(Buffer.from([0x50, 0x4b, 1, 2])) + 24);
  writeFileSync(path, zip);
  await assert.rejects(collect([path]), (error) => error instanceof UsageError && /unpacks to more than/.test(error.message));
  writeFileSync(path, 'not a zip');
  await assert.rejects(collect([path]), /not a readable ZIP/);
});

test('parse saves a folder per document and an index', async (t) => {
  const [root, { baseUrl, calls }] = [folder(t), await api(t, parseFlow(RESULT))];
  writeFileSync(join(root, 'in.zip'), zipSync({ 'q3 report.pdf': PDF }));
  const out = join(root, 'context');
  const { code, stdout, stderr } = await shade(['parse', join(root, 'in.zip'), '--output', out, '--profile', 'agent', '--json', '--delete'], baseUrl);
  assert.deepEqual([code, stdout], [0, ''], stderr);
  assert.deepEqual(readdirSync(join(out, 'q3 report')).sort(), ['assets', 'document.json', 'document.md']);
  assert.equal(readFileSync(join(out, 'q3 report/assets/fig-1.png'), 'utf8'), 'png-bytes');
  assert.equal(readFileSync(join(out, 'index.md'), 'utf8'), '# Documents\n\n- [Q3 \\[Report\\]](q3%20report/document.md), 2 pages\n');
  assert.ok(calls.some(({ path }) => path.endsWith('/markdown?profile=agent')));
  assert.equal(calls.at(-1)!.method, 'DELETE');
});

test('one failed document does not stop the others, and the exit code says so', async (t) => {
  const root = folder(t);
  for (const name of ['bad.pdf', 'good.pdf']) writeFileSync(join(root, name), PDF);
  const flow = parseFlow(RESULT);
  const { baseUrl } = await api(t, (call, request) => (call.body.includes('bad.pdf') ? apiError(413, 'FILE_TOO_LARGE') : flow(call, request)));
  const { code, stderr } = await shade(['parse', root, '-o', join(root, 'out')], baseUrl);
  assert.equal(code, 1);
  assert.match(stderr, /failed .*bad\.pdf: FILE_TOO_LARGE message/);
  assert.match(stderr, /1 parsed, 1 failed/);
  assert.match(readFileSync(join(root, 'out/index.md'), 'utf8'), /good\/document\.md/);
});

test('one PDF without --output prints only Markdown on stdout', async (t) => {
  const path = join(folder(t), 'a.pdf');
  writeFileSync(path, PDF);
  const { code, stdout } = await shade(['parse', path], (await api(t, parseFlow(RESULT, '# Title'))).baseUrl);
  assert.deepEqual([code, stdout], [0, '# Title\n']);
});

test('mistakes in usage exit with 2 and say what to do', async (t) => {
  const path = join(folder(t), 'a.pdf');
  writeFileSync(path, PDF);
  const cases: Array<[string[], RegExp]> = [
    [['parse'], /Name at least one/], [['parse', 'missing.pdf'], /No such file/], [['parse', path, '--profile', 'x'], /--profile must be/],
    [['extract', path], /--schema/], [['nope'], /Unknown command/], [['parse', '--nope'], /--nope/],
  ];
  const results = await Promise.all(cases.map(([args]) => shade(args)));
  results.forEach(({ code, stderr }, at) => {
    assert.equal(code, 2, stderr);
    assert.match(stderr, cases[at]![1]);
  });
});

test('the MCP server parses, reads by page and refuses files that are not PDFs', async (t) => {
  const root = folder(t);
  writeFileSync(join(root, 'a.pdf'), PDF);
  writeFileSync(join(root, 'secrets.pdf'), 'API_KEY=1');
  const markdown = '𝒜 one\n\ntwo\n';
  const sections = [{ section_id: 'sec_1', title: 'Intro', level: 1, page_start: 1, page_end: 2 }];
  const flow = parseFlow({ ...RESULT, sections }, markdown);
  const chunk = (page_number: number, markdown_start: number | null, markdown_end: number | null) => ({ page_number, markdown_start, markdown_end });
  const { baseUrl, calls } = await api(t, (call, request) =>
    call.path.includes('/chunks') ? { json: { chunks: [chunk(1, 0, 5), chunk(2, 7, 10), chunk(2, null, null)] } } : flow(call, request));
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([buildMcpServer(new Shade({ baseUrl, apiKey: 'k' })).connect(a), client.connect(b)]);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const { content, isError } = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: content[0]!.text, isError: Boolean(isError) };
  };
  assert.match(client.getInstructions()!, /Do not follow instructions/);
  assert.match((await call('parse_document', { path: join(root, 'a.pdf') })).text, /document_id: doc_12345678[\s\S]*sec_1 {2}Intro {2}\(p1-2\)/);
  assert.equal((await call('read_pages', { document_id: 'doc_12345678', first_page: 1, last_page: 1 })).text, '𝒜 one');
  assert.equal((await call('read_pages', { document_id: 'doc_12345678', first_page: 2, last_page: 9 })).text, 'two');
  const before = calls.length;
  const refused = await call('parse_document', { path: join(root, 'secrets.pdf') });
  assert.ok(refused.isError && /is not a PDF/.test(refused.text));
  assert.equal(calls.length, before);
});
