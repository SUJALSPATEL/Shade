import type {
  ActivityType,
  ArtifactType,
  DocumentStatus,
  JobStage,
  JobStatus,
  Operation,
  PrincipalKind,
  SchemaFieldType,
} from './constants.js';

/** ISO-8601 timestamp string as it appears on the wire. */
export type IsoDateTime = string;

/** Every persisted entity uses a prefixed opaque id, e.g. `doc_01H...`. */
export type EntityId = string;

/* ── Identity ────────────────────────────────────────────────────────────── */

export interface User {
  id: EntityId;
  email: string;
  name: string;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

/** The authenticated-or-anonymous actor attached to a request. */
export interface Principal {
  kind: PrincipalKind;
  /** Present when `kind === 'USER'`. */
  userId: EntityId | null;
  /** Null for a visitor who has not uploaded yet, and for API-key requests. */
  sessionId: EntityId | null;
  email: string | null;
  name: string | null;
  /**
   * Processing jobs this principal may still run. `null` means unlimited
   * (authenticated accounts are metered by plan, not by this counter).
   */
  jobsRemaining: number | null;
}

/* ── Projects ────────────────────────────────────────────────────────────── */

export interface Project {
  id: EntityId;
  userId: EntityId;
  name: string;
  summary: string | null;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  /** Denormalised counts for list views — never the documents themselves. */
  documentCount?: number;
  lastActivityAt?: IsoDateTime | null;
}

/* ── Documents ───────────────────────────────────────────────────────────── */

export interface DocumentSummary {
  id: EntityId;
  projectId: EntityId | null;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  pageCount: number | null;
  status: DocumentStatus;
  /** Whether the uploaded file still exists. It is deleted after processing. */
  sourceAvailable: boolean;
  /** Title found in the document, if any. */
  title: string | null;
  /** The document's opening paragraph, quoted. */
  summary: string | null;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

/**
 * A document plus its most recent job, which is what list and detail views
 * actually need. Keeping this as one shape avoids an N+1 fetch in the UI.
 */
export interface DocumentWithJob extends DocumentSummary {
  latestJob: ProcessingJob | null;
}

/* ── Jobs ────────────────────────────────────────────────────────────────── */

export interface ProcessingJob {
  id: EntityId;
  documentId: EntityId;
  operation: Operation;
  status: JobStatus;
  /** 0–100. Monotonic within a job. */
  progress: number;
  stage: JobStage | null;
  error: JobError | null;
  /** 1-based. Above 1 means an earlier attempt failed and was retried. */
  attempt: number;
  maxAttempts: number;
  /** Counts reported on completion. */
  metrics: Record<string, number> | null;
  engine: string | null;
  createdAt: IsoDateTime;
  startedAt: IsoDateTime | null;
  completedAt: IsoDateTime | null;
}

export interface JobError {
  code: JobErrorCode;
  message: string;
  /** Whether re-running the job has a reasonable chance of succeeding. */
  retryable: boolean;
  detail?: string;
}

export const JOB_ERROR_CODES = [
  'UNSUPPORTED_FORMAT',
  'FILE_TOO_LARGE',
  'PAGE_LIMIT_EXCEEDED',
  'SCANNED_PAGE_LIMIT_EXCEEDED',
  'SOURCE_CHANGED',
  'CORRUPT_DOCUMENT',
  'ENCRYPTED_DOCUMENT',
  'NO_TEXT_LAYER',
  'SOURCE_EXPIRED',
  'PROVIDER_NOT_CONFIGURED',
  'PROVIDER_ERROR',
  'MODEL_TOKEN_LIMIT',
  'PROCESSOR_TIMEOUT',
  'PROCESSOR_ERROR',
  'WORKER_SHUTDOWN',
  'STORAGE_ERROR',
  'INTERNAL_ERROR',
] as const;
export type JobErrorCode = (typeof JOB_ERROR_CODES)[number];

/* ── Artifacts ───────────────────────────────────────────────────────────── */

/**
 * Metadata only. The bytes live in object storage and are reached through
 * `storageKey` — never through PostgreSQL and never through this object.
 */
export interface Artifact {
  id: EntityId;
  documentId: EntityId;
  jobId: EntityId | null;
  type: ArtifactType;
  /** Storage-namespaced key, e.g. `artifacts/doc_abc/parse.md`. */
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  /** For `ASSET` artifacts, the filename referenced from Markdown. */
  label: string | null;
  createdAt: IsoDateTime;
}

/**
 * An artifact as exposed to clients.
 *
 * `storageKey` is dropped rather than blanked: the API never tells a browser
 * where bytes live, and a type that cannot represent the key is a stronger
 * guarantee than a convention that it stays empty.
 */
export type PublicArtifact = Omit<Artifact, 'storageKey'>;

/**
 * Per-dependency health.
 *
 * `skipped` is a first-class state, not a synonym for `ok`: it means the
 * configured drivers do not use this dependency at all (no Redis under the
 * inline queue), which is a different claim from "checked and fine".
 */
export type HealthCheckStatus = 'ok' | 'error' | 'skipped';

export interface SchemaField {
  /** Key used in the extraction output. */
  name: string;
  type: SchemaFieldType;
  description?: string;
  required?: boolean;
  /** Allowed values, for `enum`. */
  options?: string[];
  /** Children, for `object` and `array<object>`. */
  fields?: SchemaField[];
}

export interface ExtractionSchema {
  id: EntityId;
  name: string;
  description: string | null;
  fields: SchemaField[];
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export interface Activity {
  id: EntityId;
  userId: EntityId | null;
  projectId: EntityId | null;
  documentId: EntityId | null;
  jobId: EntityId | null;
  type: ActivityType;
  /** Denormalised at write time so the feed renders without joins. */
  message: string;
  createdAt: IsoDateTime;
}

/** Never carries the key itself; that is shown once, on creation. */
export interface ApiKey {
  id: EntityId;
  name: string;
  /** First characters, to recognise the key by. */
  prefix: string;
  createdAt: IsoDateTime;
  lastUsedAt: IsoDateTime | null;
  expiresAt: IsoDateTime | null;
}
