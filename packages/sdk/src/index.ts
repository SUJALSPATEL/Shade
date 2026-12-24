import { JobFailedError, WaitTimeoutError } from './errors.js';
import { HttpClient, sleep, type ClientOptions } from './http.js';
import type {
  ChunksResponse,
  ChunkType,
  ClassDefinition,
  ClassifyResult,
  DocumentDetailResponse,
  DocumentWithJob,
  ExtractResult,
  JobResult,
  JobStatusResponse,
  ListResponse,
  MarkdownProfile,
  Operation,
  ParseResult,
  PresignUploadResponse,
  ProcessingJob,
  SchemaField,
  SectionResponse,
  SectionsResponse,
  SplitQueryResponse,
} from './types.js';

export * from './errors.js';
export type * from './types.js';
export type { ClientOptions };

/** A path (Node), a `File`, or bytes with a name. */
export type FileInput = string | File | { data: Uint8Array | Blob; filename: string };
/** A file to upload, or a document that is already there. */
export type DocumentInput = FileInput | { documentId: string };

export interface WaitOptions {
  signal?: AbortSignal;
  /** How long to wait for the job. Default 15 minutes. */
  timeoutMs?: number;
  onProgress?: (job: ProcessingJob) => void;
}

export interface ParseOptions extends WaitOptions {
  projectId?: string;
  /** Save figures as images. Default true. */
  extractImages?: boolean;
  /** Keep page headers, footers and page numbers. Default false. */
  keepFurniture?: boolean;
}

export type ExtractSchema =
  | { fields: SchemaField[]; schemaName?: string }
  | { jsonSchema: Record<string, unknown>; schemaName?: string };

export interface Completed<T> {
  documentId: string;
  jobId: string;
  result: T;
}

type JobInputs = Partial<Record<'parseInput' | 'extractInput' | 'splitInput' | 'classifyInput', unknown>>;

const path = (documentId: string, rest = '') => `/api/documents/${encodeURIComponent(documentId)}${rest}`;

export class Shade {
  private readonly http: HttpClient;

  constructor(options: ClientOptions = {}) {
    this.http = new HttpClient(options);
  }

  /** Uploads and parses a PDF. Read the Markdown with `documents.markdown(documentId)`. */
  parse(file: FileInput, options: ParseOptions = {}): Promise<Completed<ParseResult>> {
    const { extractImages, keepFurniture } = options;
    return this.run<ParseResult>(file, 'PARSE', { parseInput: { extractImages, keepFurniture } }, options);
  }

  /** Reads the values a schema describes, each with the passage it came from. */
  extract(input: DocumentInput, schema: ExtractSchema, options: WaitOptions = {}): Promise<Completed<ExtractResult>> {
    return this.run<ExtractResult>(input, 'EXTRACT', { extractInput: schema }, options);
  }

  /** Decides which class a document belongs to. */
  classify(input: DocumentInput, classes: ClassDefinition[], options: WaitOptions = {}): Promise<Completed<ClassifyResult>> {
    return this.run<ClassifyResult>(input, 'CLASSIFY', { classifyInput: { classes } }, options);
  }

  /** Finds the passages of a parsed document that match a description. */
  search(documentId: string, query: string, options: { limit?: number; signal?: AbortSignal } = {}): Promise<SplitQueryResponse> {
    return this.http.json('POST', '/api/split', {
      body: { documentId, query, limit: options.limit }, idempotent: true, ...pick(options.signal),
    });
  }

  readonly documents = {
    list: (options: { projectId?: string; limit?: number; cursor?: string } = {}) =>
      this.http.json<ListResponse<DocumentWithJob>>('GET', '/api/documents', { query: options }),
    get: (documentId: string) => this.http.json<DocumentDetailResponse>('GET', path(documentId)),
    delete: (documentId: string) => this.http.json<void>('DELETE', path(documentId)),
    markdown: async (documentId: string, profile: MarkdownProfile = 'standard') =>
      (await this.http.send('GET', path(documentId, '/markdown'), { query: { profile }, accept: 'text/markdown' })).text(),
    json: (documentId: string) => this.http.json<ParseResult>('GET', path(documentId, '/json')),
    chunks: (documentId: string, filter: { page?: number; type?: ChunkType } = {}) =>
      this.http.json<ChunksResponse>('GET', path(documentId, '/chunks'), { query: filter }),
    sections: (documentId: string) => this.http.json<SectionsResponse>('GET', path(documentId, '/sections')),
    section: (documentId: string, sectionId: string) =>
      this.http.json<SectionResponse>('GET', path(documentId, `/sections/${encodeURIComponent(sectionId)}`)),
    /** A figure (`result.assets[].name`) as bytes. */
    asset: (documentId: string, name: string) => this.bytes(path(documentId, `/assets/${encodeURIComponent(name)}`)),
    /** A page image (`result.pages[].image`) as bytes. */
    pageImage: (documentId: string, name: string) => this.bytes(path(documentId, `/pages/${encodeURIComponent(name)}`)),
  };

  readonly jobs = {
    create: async (documentId: string, operation: Operation, inputs: JobInputs = {}) =>
      (await this.http.json<{ job: ProcessingJob }>('POST', '/api/jobs', { body: { documentId, operation, ...inputs } })).job,
    get: (jobId: string, options: { result?: boolean } = {}) =>
      this.http.json<JobStatusResponse>('GET', `/api/jobs/${encodeURIComponent(jobId)}`, { query: { result: options.result ?? true } }),
    cancel: async (jobId: string) =>
      (await this.http.json<{ job: ProcessingJob }>('POST', `/api/jobs/${encodeURIComponent(jobId)}/cancel`)).job,
    retry: async (jobId: string) =>
      (await this.http.json<{ job: ProcessingJob }>('POST', `/api/jobs/${encodeURIComponent(jobId)}/retry`)).job,
    /** Waits until the job completes. Throws `JobFailedError` when it does not. */
    wait: (jobId: string, options: WaitOptions = {}) => this.wait(jobId, options),
  };

  private async bytes(url: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.http.send('GET', url, { accept: '*/*' })).arrayBuffer());
  }

  private async run<T extends JobResult>(
    input: DocumentInput, operation: Operation, inputs: JobInputs, options: WaitOptions & { projectId?: string },
  ): Promise<Completed<T>> {
    let documentId: string;
    let job: ProcessingJob;
    if (typeof input === 'object' && 'documentId' in input) {
      documentId = input.documentId;
      job = await this.jobs.create(documentId, operation, inputs);
    } else {
      const { file, filename } = await open(input);
      const ticket = await this.http.json<PresignUploadResponse>('POST', '/api/uploads/presign', {
        body: { filename, mimeType: 'application/pdf', sizeBytes: file.size }, ...pick(options.signal),
      });
      await this.http.upload(ticket, file, options.signal);
      // One ticket makes one document, so this is safe to repeat.
      const created = await this.http.json<{ document: DocumentWithJob; job: ProcessingJob }>('POST', '/api/documents', {
        body: { ticketId: ticket.ticketId, projectId: options.projectId, operation, ...inputs }, idempotent: true, ...pick(options.signal),
      });
      documentId = created.document.id;
      job = created.job;
    }
    await this.wait(job.id, options);
    const { result } = await this.jobs.get(job.id);
    return { documentId, jobId: job.id, result: result as T };
  }

  private async wait(jobId: string, { signal, timeoutMs = 15 * 60_000, onProgress }: WaitOptions): Promise<ProcessingJob> {
    const deadline = Date.now() + timeoutMs;
    for (let poll = 0; ; poll += 1) {
      const { job } = await this.http.json<JobStatusResponse>('GET', `/api/jobs/${encodeURIComponent(jobId)}`, {
        query: { result: false }, ...pick(signal),
      });
      onProgress?.(job);
      if (job.status === 'COMPLETED') return job;
      if (job.status === 'FAILED' || job.status === 'CANCELLED') throw new JobFailedError(job);
      const left = deadline - Date.now();
      if (left <= 0) throw new WaitTimeoutError(job);
      await sleep(Math.min(500 * 1.3 ** poll, 3_000, left), signal);
    }
  }
}

const pick = (signal: AbortSignal | undefined) => (signal ? { signal } : {});

async function open(input: FileInput): Promise<{ file: Blob; filename: string }> {
  if (typeof input === 'string') {
    // Read when the file is sent, so a large one is never held in memory whole.
    const { openAsBlob } = await import('node:fs');
    return { file: await openAsBlob(input), filename: input.split(/[\\/]/).pop()! };
  }
  if (typeof File !== 'undefined' && input instanceof File) return { file: input, filename: input.name };
  const { data, filename } = input as { data: Uint8Array | Blob; filename: string };
  return { file: data instanceof Blob ? data : new Blob([data as Uint8Array<ArrayBuffer>]), filename };
}
