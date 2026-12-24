/**
 * Domain vocabulary for Shade.
 *
 * Every enum is declared as a frozen const object plus a derived union type
 * rather than a TypeScript `enum`. Const objects are erasable, survive
 * `isolatedModules`, serialise cleanly across the API boundary, and can be
 * mirrored 1:1 by the Python worker without a code-generation step.
 */

/* ── Processing operations ───────────────────────────────────────────────── */

export const OPERATIONS = ['PARSE', 'EXTRACT', 'SPLIT', 'CLASSIFY'] as const;
export type Operation = (typeof OPERATIONS)[number];

export const OPERATION_LABELS: Record<Operation, string> = {
  PARSE: 'Parse',
  EXTRACT: 'Extract',
  SPLIT: 'Split',
  CLASSIFY: 'Classify',
};

export const OPERATION_BLURBS: Record<Operation, string> = {
  PARSE: 'Convert a document into clean Markdown and structured JSON.',
  EXTRACT: 'Pull a typed schema out of a document, field by field.',
  SPLIT: 'Find the passages that match a plain-language description.',
  CLASSIFY: 'Decide which of your classes a document belongs to.',
};

/* ── Job lifecycle ───────────────────────────────────────────────────────── */

export const JOB_STATUSES = [
  'QUEUED',
  'PROCESSING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** Terminal states never transition again; the UI stops polling on them. */
export const TERMINAL_JOB_STATUSES: readonly JobStatus[] = [
  'COMPLETED',
  'FAILED',
  'CANCELLED',
];

export function isTerminalJobStatus(status: JobStatus): boolean {
  return TERMINAL_JOB_STATUSES.includes(status);
}

/**
 * Named processing stages. The worker reports the stage alongside a numeric
 * progress value so the UI can show meaningful feedback instead of a bare bar.
 * Ordered — `STAGE_ORDER.indexOf(stage)` gives a stable sort key.
 */
export const JOB_STAGES = [
  'ACCEPTED',
  'FETCHING',
  'PARSING',
  'LAYOUT',
  'IMAGES',
  'STRUCTURE',
  'MARKDOWN',
  'EXTRACTING',
  'VALIDATING',
  'SEARCHING',
  'PERSISTING',
  'DONE',
] as const;
export type JobStage = (typeof JOB_STAGES)[number];

export const JOB_STAGE_LABELS: Record<JobStage, string> = {
  ACCEPTED: 'Accepted',
  FETCHING: 'Fetching document',
  PARSING: 'Reading pages',
  LAYOUT: 'Understanding layout',
  IMAGES: 'Saving figures',
  STRUCTURE: 'Building sections',
  MARKDOWN: 'Writing Markdown',
  EXTRACTING: 'Reading values',
  VALIDATING: 'Checking sources',
  SEARCHING: 'Searching passages',
  PERSISTING: 'Saving results',
  DONE: 'Done',
};

const PARSE_STAGES: readonly JobStage[] = [
  'ACCEPTED', 'FETCHING', 'PARSING', 'LAYOUT', 'IMAGES', 'STRUCTURE', 'MARKDOWN',
];

/** Stages an operation can pass through. Work on a parsed document skips the parse. */
export const OPERATION_STAGES: Record<Operation, readonly JobStage[]> = {
  PARSE: [...PARSE_STAGES, 'PERSISTING', 'DONE'],
  EXTRACT: [...PARSE_STAGES, 'EXTRACTING', 'PERSISTING', 'DONE'],
  SPLIT: [...PARSE_STAGES, 'SEARCHING', 'PERSISTING', 'DONE'],
  CLASSIFY: [...PARSE_STAGES, 'EXTRACTING', 'PERSISTING', 'DONE'],
};

export const DOCUMENT_STATUSES = [
  'UPLOADING',
  'UPLOADED',
  'QUEUED',
  'PROCESSING',
  'READY',
  'FAILED',
] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

/* ── Artifacts ───────────────────────────────────────────────────────────── */

export const ARTIFACT_TYPES = ['MARKDOWN', 'JSON', 'ASSET', 'PAGE_IMAGE'] as const;
export type ArtifactType = (typeof ARTIFACT_TYPES)[number];

/* ── Chunks ──────────────────────────────────────────────────────────────── */

/**
 * Semantic role of a detected region. The Markdown generator maps these onto
 * Markdown constructs, so the set is deliberately small and structural rather
 * than a full layout taxonomy.
 */
export const CHUNK_TYPES = [
  'heading',
  'paragraph',
  'list',
  'table',
  'figure',
  'caption',
  'footnote',
  'form_field',
  'header',
  'footer',
  'page_number',
] as const;
export type ChunkType = (typeof CHUNK_TYPES)[number];

/* ── Activity feed ───────────────────────────────────────────────────────── */

export const ACTIVITY_TYPES = [
  'PROJECT_CREATED',
  'DOCUMENT_UPLOADED',
  'DOCUMENT_PARSED',
  'DOCUMENT_EXTRACTED',
  'DOCUMENT_SPLIT',
  'DOCUMENT_CLASSIFIED',
  'JOB_STARTED',
  'JOB_CANCELLED',
  'JOB_FAILED',
] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

/* ── Schema field types (Extract) ────────────────────────────────────────── */

export const SCHEMA_FIELD_TYPES = [
  'string',
  'number',
  'integer',
  'boolean',
  'date',
  'enum',
  'object',
  'array<string>',
  'array<number>',
  'array<object>',
] as const;
export type SchemaFieldType = (typeof SCHEMA_FIELD_TYPES)[number];

/* ── Auth ────────────────────────────────────────────────────────────────── */

/**
 * A request is served by exactly one principal kind. Anonymous principals are
 * real, server-issued sessions with a usage quota — not a client-side flag —
 * so the pre-auth limit cannot be bypassed by clearing localStorage.
 */
export const PRINCIPAL_KINDS = ['USER', 'ANONYMOUS'] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

/* ── Storage ─────────────────────────────────────────────────────────────── */

export const STORAGE_DRIVERS = ['local', 's3'] as const;
export type StorageDriver = (typeof STORAGE_DRIVERS)[number];

/** Renderings of one parsed document. They differ in decoration, not content. */
export const MARKDOWN_PROFILES = ['standard', 'agent', 'compact', 'full'] as const;
export type MarkdownProfile = (typeof MARKDOWN_PROFILES)[number];
