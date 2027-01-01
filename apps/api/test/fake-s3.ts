import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * An in-memory S3 for tests: the operations Shade uses, in both URL styles. It
 * checks every signature, so a request a real bucket would refuse fails here too.
 */
export const S3_KEYS = { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key', region: 'auto', bucket: 'shade-test' };

export interface FakeS3 {
  url: string;
  port: number;
  objects: Map<string, { body: Buffer; contentType: string }>;
  /** `METHOD host path` of each request, for checking the URL style. */
  requests: string[];
  /** Parts of uploads that were neither completed nor abandoned. */
  readonly openUploads: number;
  close(): Promise<void>;
}

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hmac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest();
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** AWS Signature Version 4, from the header or from a presigned URL. */
function signatureIsValid(request: IncomingMessage, url: URL): boolean {
  const query = url.searchParams;
  const presigned = query.has('X-Amz-Signature');
  const parts = presigned
    ? { credential: query.get('X-Amz-Credential'), signed: query.get('X-Amz-SignedHeaders'), signature: query.get('X-Amz-Signature') }
    : {
        credential: /Credential=([^,]+)/.exec(request.headers.authorization ?? '')?.[1],
        signed: /SignedHeaders=([^,]+)/.exec(request.headers.authorization ?? '')?.[1],
        signature: /Signature=(\w+)/.exec(request.headers.authorization ?? '')?.[1],
      };
  if (!parts.credential || !parts.signed || !parts.signature) return false;
  const [accessKey, ...scope] = parts.credential.split('/');
  const date = presigned ? query.get('X-Amz-Date')! : String(request.headers['x-amz-date']);
  const canonicalQuery = [...query].filter(([name]) => name !== 'X-Amz-Signature')
    .map(([name, value]) => `${encode(name)}=${encode(value)}`).sort().join('&');
  const headers = parts.signed.split(';').map((name) => `${name}:${String(request.headers[name] ?? '').trim()}\n`).join('');
  const payload = presigned ? 'UNSIGNED-PAYLOAD' : String(request.headers['x-amz-content-sha256']);
  const canonical = [request.method, url.pathname, canonicalQuery, headers, parts.signed, payload].join('\n');
  const key = scope.reduce<string | Buffer>((value, part) => hmac(value, part), `AWS4${S3_KEYS.secretAccessKey}`);
  const expected = hmac(key, ['AWS4-HMAC-SHA256', date, scope.join('/'), sha256(canonical)].join('\n')).toString('hex');
  return accessKey === S3_KEYS.accessKeyId && expected === parts.signature;
}

export async function fakeS3(options: { corsOrigin?: string } = {}): Promise<FakeS3> {
  const objects: FakeS3['objects'] = new Map();
  const uploads = new Map<string, Map<number, Buffer>>();
  const requests: string[] = [];

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const host = request.headers.host ?? '';
    const url = new URL(request.url ?? '/', `http://${host}`);
    requests.push(`${request.method} ${host} ${url.pathname}`);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const send = (status: number, text: string | Buffer = '', headers: Record<string, string> = {}) =>
      void response.writeHead(status, { ...(options.corsOrigin ? { 'access-control-allow-origin': options.corsOrigin } : {}), ...headers }).end(text);
    const xml = (text: string) => send(200, `<?xml version="1.0"?>${text}`, { 'content-type': 'application/xml' });
    const refuse = (status: number, code: string) => send(status, `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`);

    if (request.method === 'OPTIONS') {
      const allowed = options.corsOrigin !== undefined && request.headers.origin === options.corsOrigin;
      return allowed ? send(200, '', { 'access-control-allow-methods': 'PUT', 'access-control-allow-headers': 'content-type' }) : refuse(403, 'AccessForbidden');
    }
    if (!signatureIsValid(request, url)) return refuse(403, 'SignatureDoesNotMatch');

    const path = decodeURIComponent(url.pathname).slice(1);
    const hosted = host.startsWith(`${S3_KEYS.bucket}.`);
    if (!hosted && path.split('/')[0] !== S3_KEYS.bucket) return refuse(404, 'NoSuchBucket');
    const key = hosted ? path : path.slice(S3_KEYS.bucket.length + 1);
    const query = url.searchParams;
    const uploadId = query.get('uploadId') ?? '';

    if (request.method === 'GET' && query.get('list-type') === '2') {
      const found = [...objects].filter(([name]) => name.startsWith(query.get('prefix') ?? ''));
      return xml(`<ListBucketResult><IsTruncated>false</IsTruncated>${found.map(([name, { body: bytes }]) =>
        `<Contents><Key>${name}</Key><Size>${bytes.length}</Size></Contents>`).join('')}</ListBucketResult>`);
    }
    if (request.method === 'POST' && query.has('delete')) {
      for (const [, name] of body.toString().matchAll(/<Key>([^<]+)<\/Key>/g)) objects.delete(name!);
      return xml('<DeleteResult></DeleteResult>');
    }
    if (request.method === 'POST' && query.has('uploads')) {
      const id = `upload-${requests.length}`;
      uploads.set(id, new Map());
      return xml(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (request.method === 'PUT' && uploadId) {
      uploads.get(uploadId)?.set(Number(query.get('partNumber')), body);
      return send(200, '', { etag: `"${sha256(body)}"` });
    }
    if (request.method === 'POST' && uploadId) {
      const sorted = [...(uploads.get(uploadId) ?? [])].sort(([a], [b]) => a - b).map(([, part]) => part);
      uploads.delete(uploadId);
      objects.set(key, { body: Buffer.concat(sorted), contentType: 'application/pdf' });
      return xml('<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>');
    }
    if (request.method === 'DELETE') {
      if (uploadId) uploads.delete(uploadId);
      else objects.delete(key);
      return send(204);
    }
    if (request.method === 'PUT') {
      objects.set(key, { body, contentType: request.headers['content-type'] ?? '' });
      return send(200, '', { etag: `"${sha256(body)}"` });
    }
    const object = objects.get(key);
    if (!object) return refuse(404, 'NoSuchKey');
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
    const bytes = range ? object.body.subarray(Number(range[1]), Number(range[2]) + 1) : object.body;
    return send(range ? 206 : 200, request.method === 'HEAD' ? '' : bytes, { 'content-length': String(bytes.length), 'content-type': object.contentType });
  };

  const server = createServer((request, response) => {
    answer(request, response).catch(() => response.destroy());
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`, port, objects, requests,
    get openUploads() { return uploads.size; },
    close: async () => { server.closeAllConnections(); server.close(); await once(server, 'close'); },
  };
}
