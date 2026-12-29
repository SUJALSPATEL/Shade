import type { JobStage, Operation } from './constants.js';
import type { ClassDefinition } from './document.js';
import type { JobError, SchemaField } from './types.js';

/**
 * The protocol between the API and the Python worker.
 *
 * PostgreSQL holds the record of every job; Redis only delivers envelopes. An
 * envelope may therefore be lost or delivered twice without harm: undelivered
 * jobs are dispatched again, and `start` succeeds once per attempt.
 *
 * Every report carries the attempt it belongs to. The API answers 409 when that
 * attempt no longer owns the job (cancelled, timed out, superseded), and the
 * worker then drops its work. Mirrored by `shade_worker/models.py`.
 */

export const JOB_PROTOCOL_VERSION = 2;

export interface ParseJobInput {
  extractImages: boolean;
  /** Keep running headers and footers in the standard Markdown. */
  keepFurniture: boolean;
}

export interface ExtractJobInput {
  schemaName: string;
  fields: SchemaField[];
}

export interface SplitJobInput {
  query: string;
  limit: number;
}

export interface ClassifyJobInput {
  classes: ClassDefinition[];
}

export type JobInput = ParseJobInput | ExtractJobInput | SplitJobInput | ClassifyJobInput;

export const DEFAULT_PARSE_INPUT: ParseJobInput = { extractImages: true, keepFurniture: false };
export const DEFAULT_SPLIT_LIMIT = 8;

/** What the API queues. Object keys only: no bytes, no URLs, no credentials. */
export interface JobEnvelope {
  protocolVersion: typeof JOB_PROTOCOL_VERSION;
  jobId: string;
  documentId: string;
  operation: Operation;
  input: JobInput;
  document: {
    filename: string;
    mimeType: string;
    sizeBytes: number;
    /** SHA-256 of the exact source bytes validated when the document was created. */
    sourceSha256: string | null;
    /** Null once the uploaded file has been deleted. */
    storageKey: string | null;
    /** The stored `document.json`, when the document is already parsed. */
    parseKey: string | null;
  };
  attempt: number;
  enqueuedAt: string;
}

/* ── Worker → API ────────────────────────────────────────────────────────── */

export interface JobStartResponse {
  claimed: boolean;
  /** How long the claim lasts without a heartbeat or progress report. */
  leaseSeconds: number;
}

export interface JobProgressReport {
  attempt: number;
  progress: number;
  stage: JobStage;
  message?: string | null;
}

export interface ArtifactReport {
  type: 'MARKDOWN' | 'JSON' | 'ASSET' | 'PAGE_IMAGE';
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  /** The Markdown profile, `document` / `extraction` / `classification`, or a file name. */
  label?: string | null;
}

export interface JobCompleteReport {
  attempt: number;
  artifacts: ArtifactReport[];
  document: {
    pageCount: number;
    title?: string | null;
    author?: string | null;
    summary?: string | null;
  };
  /** Counts only. Document content stays in object storage. */
  metrics: {
    chunkCount: number;
    assetCount: number;
    tableCount: number;
    markdownBytes: number;
    scannedPages: number;
    inputTokens?: number | null;
    outputTokens?: number | null;
  };
  metadata: { engine: string; version: string; durationMs: number };
}

export interface JobFailReport {
  attempt: number;
  /** A plain string: a newer worker may know codes this API does not. */
  error: Omit<JobError, 'code'> & { code: string };
}
