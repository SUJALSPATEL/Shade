import { ShadeError } from './errors.js';

export interface ClientOptions {
  /** Defaults to `SHADE_API_KEY`. */
  apiKey?: string;
  /** Where the API runs. Defaults to `SHADE_BASE_URL`, then http://localhost:4000. */
  baseUrl?: string;
  /** Retries after a rate limit, a dropped connection or a gateway error. Default 3. */
  maxRetries?: number;
  /** Per request, not per job. Default 60 seconds. */
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
}

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  accept?: string;
  signal?: AbortSignal;
  /** Set when repeating the request cannot do the work twice. GET always can be. */
  idempotent?: boolean;
}

const GATEWAY_ERRORS = new Set([502, 503, 504]);
const MAX_WAIT_MS = 60_000;

const env = (name: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];

export class HttpClient {
  readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ClientOptions = {}) {
    this.apiKey = options.apiKey ?? env('SHADE_API_KEY');
    this.baseUrl = (options.baseUrl ?? env('SHADE_BASE_URL') ?? 'http://localhost:4000').replace(/\/+$/, '');
    this.maxRetries = options.maxRetries ?? 3;
    this.timeoutMs = options.requestTimeoutMs ?? 60_000;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async json<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.send(method, path, options);
    if (response.status === 204) return undefined as T;
    try {
      return (await response.json()) as T;
    } catch (cause) {
      throw new ShadeError(`${this.baseUrl} did not answer with JSON. Is it a Shade API?`, response.status, 'UNEXPECTED_RESPONSE', undefined, undefined, { cause });
    }
  }

  async send(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const url = new URL(this.baseUrl + path);
    for (const [name, value] of Object.entries(options.query ?? {})) if (value !== undefined) url.searchParams.set(name, String(value));
    const headers: Record<string, string> = { accept: options.accept ?? 'application/json' };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    return this.attempt(url, {
      method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }, options.idempotent ?? method === 'GET', options.signal);
  }

  /** Sends a file to the signed URL. The API key stays out of it: the URL may belong to a storage provider. */
  async upload(target: { uploadUrl: string; method: string; headers: Record<string, string> }, file: Blob, signal?: AbortSignal): Promise<void> {
    await this.attempt(new URL(target.uploadUrl, this.baseUrl), { method: target.method, headers: target.headers, body: file }, true, signal, 10 * 60_000);
  }

  private async attempt(url: URL, init: RequestInit, repeatable: boolean, signal?: AbortSignal, timeoutMs = this.timeoutMs): Promise<Response> {
    for (let retry = 0; ; retry += 1) {
      const last = retry >= this.maxRetries;
      let response: Response;
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        response = await this.fetchImpl(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      } catch (cause) {
        signal?.throwIfAborted();
        if (repeatable && !last) {
          await sleep(backoff(retry), signal);
          continue;
        }
        throw new ShadeError(`Could not reach ${url.origin}.`, 0, 'NETWORK_ERROR', undefined, undefined, { cause });
      }
      if (response.ok) return response;
      // A rate-limited request was not processed, so any method can be repeated.
      if (!last && (response.status === 429 || (repeatable && GATEWAY_ERRORS.has(response.status)))) {
        await response.body?.cancel();
        await sleep(retryAfter(response) ?? backoff(retry), signal);
        continue;
      }
      throw await toError(response, url);
    }
  }
}

async function toError(response: Response, url: URL): Promise<ShadeError> {
  const text = await response.text().catch(() => '');
  try {
    const { error } = JSON.parse(text) as { error: { code: never; message: string; details?: Record<string, string>; requestId?: string } };
    return new ShadeError(error.message, response.status, error.code, error.details, error.requestId);
  } catch {
    return new ShadeError(`${url.origin} answered with HTTP ${response.status}.`, response.status, 'UNEXPECTED_RESPONSE');
  }
}

const backoff = (retry: number): number => Math.min(500 * 2 ** retry, 8_000) * (0.5 + Math.random() / 2);

function retryAfter(response: Response): number | null {
  const seconds = Number(response.headers.get('retry-after') ?? NaN);
  return Number.isFinite(seconds) ? Math.min(seconds * 1000, MAX_WAIT_MS) : null;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}
