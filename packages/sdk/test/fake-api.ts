import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Call { method: string; path: string; key: string | undefined; body: string }
type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };
type Handler = (call: Call, request: IncomingMessage) => Reply;

/** A small stand-in for the API: scripted replies, recorded calls. */
export async function fakeApi(handler: Handler) {
  const calls: Call[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const call = { method: request.method!, path: request.url!, key: request.headers.authorization, body: Buffer.concat(chunks).toString('utf8') };
    calls.push(call);
    const { status = 200, json, text, headers = {} } = handler(call, request);
    response.writeHead(status, { ...(json === undefined ? {} : { 'content-type': 'application/json' }), ...headers });
    response.end(json === undefined ? (text ?? '') : JSON.stringify(json));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { baseUrl, calls, close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))) };
}

export const job = (status: string, extra: object = {}) => ({ id: 'job_12345678', documentId: 'doc_12345678', status, error: null, ...extra });
export const apiError = (status: number, code: string, extra: object = {}): Reply => ({ status, json: { error: { code, message: `${code} message`, ...extra } } });

/** Plays a successful upload and parse. */
export function parseFlow(result: object, markdown = '# Title\n'): Handler {
  let polls = 0;
  return ({ method, path }) => {
    if (path === '/api/uploads/presign') return { json: { ticketId: 'tkt_1', uploadUrl: '/api/uploads/direct/tkt_1?signature=s', method: 'PUT', headers: { 'content-type': 'application/pdf' } } };
    if (path.startsWith('/api/uploads/direct/')) return { status: 201, json: {} };
    if (path === '/api/documents' && method === 'POST') return { status: 201, json: { document: { id: 'doc_12345678' }, job: job('QUEUED') } };
    if (path.endsWith('result=false')) return { json: { job: job(polls++ ? 'COMPLETED' : 'PROCESSING') } };
    if (path.startsWith('/api/jobs/')) return { json: { job: job('COMPLETED'), result } };
    if (path.includes('/markdown')) return { text: markdown };
    if (path.includes('/assets/')) return { text: 'png-bytes' };
    if (method === 'DELETE') return { status: 204 };
    return apiError(404, 'NOT_FOUND');
  };
}
