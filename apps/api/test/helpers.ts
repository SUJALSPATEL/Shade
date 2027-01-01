import type { JobEnvelope, ParseResult } from '@shade/shared';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JobDispatcher } from '../src/queue/dispatcher.js';

/**
 * API tests run the real server against a real PostgreSQL, because what they
 * check (row locks, compare-and-set, constraints) lives there. Point
 * TEST_DATABASE_URL at a migrated, disposable database.
 */
const url = process.env.TEST_DATABASE_URL;
const storageRoot = mkdtempSync(join(tmpdir(), 'shade-api-'));
process.on('exit', () => rmSync(storageRoot, { recursive: true, force: true }));
if (!url) throw new Error('Set TEST_DATABASE_URL to a disposable, migrated database.');
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: url,
  LOG_LEVEL: 'silent',
  SHADE_SECRET: 'test-secret-that-is-long-enough',
  WORKER_SHARED_TOKEN: 'test-worker-token',
  STORAGE_DRIVER: 'local',
  STORAGE_LOCAL_ROOT: storageRoot,
  API_PUBLIC_URL: 'http://localhost:4000',
  API_CORS_ORIGINS: 'http://localhost:3000',
  ANONYMOUS_JOB_QUOTA: '2',
  ANONYMOUS_DAILY_JOB_QUOTA: process.env.ANONYMOUS_DAILY_JOB_QUOTA ?? '100',
  AUTH_RATE_LIMIT_PER_MINUTE: process.env.AUTH_RATE_LIMIT_PER_MINUTE ?? '0',
  RATE_LIMIT_PER_MINUTE: '0',
  SOURCE_RETENTION_MINUTES: '0',
  JOB_MAX_ATTEMPTS: '3',
  MODEL_MAX_TOKENS_PER_JOB: '100000',
  MODEL_INPUT_USD_PER_MILLION_TOKENS: '1',
  MODEL_OUTPUT_USD_PER_MILLION_TOKENS: '2',
  MODEL_GLOBAL_DAILY_LIMIT_USD: '10000',
  MODEL_ACCOUNT_DAILY_LIMIT_USD: '100',
});

/**
 * A migrated database of this suite's own, for tests that look at all jobs at
 * once. Suites run in parallel and share the usual one. Call before startApp.
 */
export async function ownDatabase(): Promise<{ url: string; drop(): Promise<void> }> {
  const { Client: Postgres } = await import('pg');
  const name = `shade_test_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = async (sql: string): Promise<void> => {
    const client = new Postgres({ connectionString: url });
    await client.connect();
    await client.query(sql).finally(() => client.end());
  };
  await admin(`CREATE DATABASE ${name}`);
  const own = new URL(url!);
  own.pathname = `/${name}`;
  process.env.DATABASE_URL = own.toString();
  const { migrate } = await import('../src/db/migrate.js');
  await migrate();
  return { url: own.toString(), drop: () => admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`) };
}

/** Remembers what was sent, and can be told to fail. */
export class FakeDispatcher implements JobDispatcher {
  readonly kind = 'redis' as const;
  sent: JobEnvelope[] = [];
  down = false;
  async send(envelopes: JobEnvelope[]): Promise<void> {
    if (this.down) throw new Error('queue is down');
    this.sent.push(...envelopes);
  }
  async depth(): Promise<number> {
    return 0;
  }
  async healthy(): Promise<boolean> {
    return !this.down;
  }
  async close(): Promise<void> {}
  for(jobId: string): JobEnvelope[] {
    return this.sent.filter((envelope) => envelope.jobId === jobId);
  }
}

export async function startApp(): Promise<{ app: FastifyInstance; dispatcher: FakeDispatcher; close(): Promise<void> }> {
  const { buildServer } = await import('../src/server.js');
  const { closePool } = await import('../src/db/client.js');
  const dispatcher = new FakeDispatcher();
  const app = await buildServer({ dispatcher });
  return { app, dispatcher, close: async () => { await app.close(); await closePool(); } };
}

/** A caller with its own cookie jar or API key. */
export class Client {
  cookie = '';
  constructor(private readonly app: FastifyInstance, private readonly apiKey?: string) {}

  async call(method: InjectOptions['method'], url: string, payload?: unknown, headers: Record<string, string> = {}) {
    const response = await this.app.inject({
      method, url,
      ...(payload === undefined ? {} : { payload: payload as InjectOptions['payload'] }),
      headers: {
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        ...headers,
      },
    });
    const set = response.cookies.find((cookie) => cookie.name === 'shade_session');
    if (set) this.cookie = set.value ? `shade_session=${set.value}` : '';
    const json = response.headers['content-type']?.toString().includes('json');
    return { status: response.statusCode, body: json ? response.json() : response.body, headers: response.headers };
  }

  async register(): Promise<string> {
    const email = `user-${crypto.randomUUID()}@example.test`;
    const { status, body } = await this.call('POST', '/api/auth/register', { email, password: 'a-long-password', name: 'Test' });
    if (status !== 201) throw new Error(`register failed: ${JSON.stringify(body)}`);
    return email;
  }

  async upload(bytes: Buffer | string = '%PDF-1.7 test', filename = 'report.pdf'): Promise<string> {
    const body = Buffer.from(bytes);
    const presigned = await this.call('POST', '/api/uploads/presign', { filename, mimeType: 'application/pdf', sizeBytes: body.length });
    const target = new URL(presigned.body.uploadUrl);
    const put = await this.call('PUT', target.pathname + target.search, body, { 'content-type': 'application/pdf' });
    if (put.status !== 201) throw new Error(`upload failed: ${JSON.stringify(put.body)}`);
    return presigned.body.ticketId;
  }

  async document(extra: Record<string, unknown> = {}): Promise<{ documentId: string; jobId: string }> {
    const { body, status } = await this.call('POST', '/api/documents', { ticketId: await this.upload(), ...extra });
    if (status !== 201) throw new Error(`create failed: ${JSON.stringify(body)}`);
    return { documentId: body.document.id, jobId: body.job?.id };
  }
}

/** Speaks the worker's side of the protocol. */
export class FakeWorker {
  constructor(private readonly app: FastifyInstance, readonly id = `worker-${crypto.randomUUID()}`) {}

  report(jobId: string, action: string, payload: Record<string, unknown>) {
    return this.app
      .inject({
        method: 'POST', url: `/api/internal/jobs/${jobId}/${action}`, payload,
        headers: { 'x-worker-token': 'test-worker-token' },
      })
      .then((response) => ({ status: response.statusCode, body: response.json() }));
  }

  start(jobId: string, attempt = 1) {
    return this.report(jobId, 'start', { attempt, workerId: this.id });
  }

  /** Stores what a real parse would and reports it. */
  async completeParse(envelope: JobEnvelope, attempt = envelope.attempt) {
    const { getStorage } = await import('../src/storage/index.js');
    const prefix = `artifacts/${envelope.documentId}/${envelope.jobId}/`;
    const files: Array<[string, string, string, string]> = [
      ['document.md', 'MARKDOWN', 'standard', MARKDOWN],
      ['document.agent.md', 'MARKDOWN', 'agent', MARKDOWN],
      ['document.json', 'JSON', 'document', JSON.stringify(sampleParse(envelope.documentId))],
      ['pages/page-0001.webp', 'PAGE_IMAGE', 'page-0001.webp', 'image-bytes'],
    ];
    const artifacts = [];
    for (const [name, type, label, body] of files) {
      const stored = await getStorage().put({ key: prefix + name, body, contentType: 'text/plain' });
      artifacts.push({ type, storageKey: prefix + name, mimeType: 'text/plain', sizeBytes: stored.sizeBytes, label });
    }
    return this.report(envelope.jobId, 'complete', { ...COMPLETION, attempt, artifacts });
  }
}

export const COMPLETION = {
  document: { pageCount: 1, title: 'Agreement', author: null, summary: 'Either party may terminate.' },
  metrics: { chunkCount: 4, assetCount: 0, tableCount: 0, markdownBytes: 10, scannedPages: 0 },
  metadata: { engine: 'shade-layout', version: '1', durationMs: 12.5 },
};

const MARKDOWN = '# Agreement 𝒜\n\n## Termination\n\nEither party may terminate with 30 days notice.\n\n## Payment\n\nInvoices are due in 45 days.\n';

function sampleParse(id: string): ParseResult {
  const at = (needle: string) => Array.from(MARKDOWN.slice(0, MARKDOWN.indexOf(needle))).length;
  const box = { x: 0.1, y: 0.1, width: 0.5, height: 0.05 };
  const chunk = (chunk_id: string, type: 'heading' | 'paragraph', text: string, parent_id: string | null, order: number) => ({
    chunk_id, type, text, page_number: 1, bounding_box: box, reading_order: order, parent_id, confidence: null,
    heading_level: type === 'heading' ? 2 : null, group_id: null, repeated_header_rows: 0, lines: [], items: null,
    ordered: null, table: null, form: null, links: null, asset: null, markdown_start: null, markdown_end: null,
  });
  return {
    schemaVersion: 2,
    document: { id, filename: 'report.pdf', mimeType: 'application/pdf', sizeBytes: 1, pageCount: 1, title: 'Agreement', author: null },
    pages: [{ page_number: 1, width: 612, height: 792, kind: 'digital', image: 'page-0001.webp' }],
    chunks: [
      chunk('c1', 'heading', 'Termination', null, 0),
      chunk('c2', 'paragraph', 'Either party may terminate with 30 days notice.', 'c1', 1),
      chunk('c3', 'heading', 'Payment', null, 2),
      chunk('c4', 'paragraph', 'Invoices are due in 45 days.', 'c3', 3),
    ],
    sections: [
      { section_id: 's1', title: 'Termination', level: 2, parent_id: null, page_start: 1, page_end: 1, chunk_ids: ['c1', 'c2'], markdown_start: at('## Termination'), markdown_end: at('## Payment') },
      { section_id: 's2', title: 'Payment', level: 2, parent_id: null, page_start: 1, page_end: 1, chunk_ids: ['c3', 'c4'], markdown_start: at('## Payment'), markdown_end: Array.from(MARKDOWN).length },
    ],
    assets: [], warnings: [],
    metadata: { engine: 'shade-layout', version: '1', durationMs: 1, processedAt: new Date().toISOString() },
  };
}
