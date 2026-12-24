import { z } from 'zod';
import {
  ARTIFACT_TYPES,
  CHUNK_TYPES,
  JOB_STAGES,
  JOB_STATUSES,
  MARKDOWN_PROFILES,
  OPERATIONS,
  SCHEMA_FIELD_TYPES,
} from '../constants.js';
import type { SchemaField } from '../types.js';

/**
 * Request validation schemas.
 *
 * These live in the shared package (not in the API) because the same rules
 * back the browser forms, the API's request parsing, and — later — the CLI and
 * any published OpenAPI document. One definition, three consumers.
 */

const id = z
  .string()
  .min(1)
  .max(64)
  // Ids are always server-minted; reject anything that could not have been.
  .regex(/^[a-z]{3}_[a-z0-9]{8,}$/, 'Malformed identifier');

export const idSchema = id;

/* ── Auth ────────────────────────────────────────────────────────────────── */

export const signUpRequestSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z
    .string()
    .min(10, 'Use at least 10 characters')
    .max(200, 'That password is too long'),
  name: z.string().trim().min(1).max(120),
});

export const signInRequestSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(200),
});

/* ── Projects ────────────────────────────────────────────────────────────── */

export const createProjectRequestSchema = z.object({
  name: z.string().trim().min(1, 'Give the project a name').max(120),
  summary: z.string().trim().max(2000).optional(),
});

export const updateProjectRequestSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  summary: z.string().trim().max(2000).nullable().optional(),
});

export const listProjectsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});

/* ── Uploads ─────────────────────────────────────────────────────────────── */

/**
 * The browser asks for a ticket before it uploads. The API decides the storage
 * key; the client never proposes one.
 */
export const presignUploadRequestSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(128),
  sizeBytes: z.number().int().positive(),
  projectId: id.nullable().optional(),
});

/* ── Documents ───────────────────────────────────────────────────────────── */

const fieldName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z_][A-Za-z0-9_-]*$/, 'Use letters, digits, "_" and "-"');

const MAX_FIELDS = 128;
const MAX_DEPTH = 5;

export const schemaFieldSchema: z.ZodType<SchemaField> = z.lazy(() =>
  z.object({
    name: fieldName,
    type: z.enum(SCHEMA_FIELD_TYPES),
    description: z.string().trim().max(500).optional(),
    required: z.boolean().optional(),
    options: z.array(z.string().trim().min(1).max(120)).max(100).optional(),
    fields: z.array(schemaFieldSchema).max(MAX_FIELDS).optional(),
  }),
);

/** Checks what the shape alone cannot: children, options, uniqueness, total size. */
function checkFields(fields: SchemaField[], ctx: z.RefinementCtx): void {
  let total = 0;
  const visit = (level: SchemaField[], path: Array<string | number>, depth: number): void => {
    const issue = (at: Array<string | number>, message: string) =>
      ctx.addIssue({ code: 'custom', path: [...path, ...at], message });
    if (depth > MAX_DEPTH) return issue([], `Nesting is limited to ${MAX_DEPTH} levels`);
    const names = new Set<string>();
    level.forEach((field, index) => {
      total += 1;
      if (names.has(field.name)) issue([index, 'name'], 'This name is already used');
      names.add(field.name);
      if (field.type === 'enum' && !field.options?.length) issue([index, 'options'], 'Add at least one option');
      if (field.type === 'object' || field.type === 'array<object>') {
        if (!field.fields?.length) issue([index, 'fields'], 'Add at least one nested field');
        else visit(field.fields, [...path, index, 'fields'], depth + 1);
      }
    });
  };
  visit(fields, [], 1);
  if (total > MAX_FIELDS) ctx.addIssue({ code: 'custom', path: [], message: `Use at most ${MAX_FIELDS} fields` });
}

const fieldsSchema = z.array(schemaFieldSchema).min(1, 'Add at least one field').max(MAX_FIELDS).superRefine(checkFields);

export const parseInputSchema = z.object({
  extractImages: z.boolean().default(true),
  keepFurniture: z.boolean().default(false),
});

/** Give either `fields` or a standard JSON Schema as `jsonSchema`. */
export const extractInputSchema = z
  .object({
    schemaName: z.string().trim().min(1).max(120).default('extraction'),
    fields: fieldsSchema.optional(),
    jsonSchema: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((value, ctx) => {
    if (Boolean(value.fields) === Boolean(value.jsonSchema)) {
      ctx.addIssue({ code: 'custom', path: ['fields'], message: 'Provide either "fields" or "jsonSchema"' });
    }
  });

export const splitInputSchema = z.object({
  query: z.string().trim().min(3, 'Describe what to find').max(500),
  limit: z.number().int().min(1).max(25).default(8),
});

export const classifyInputSchema = z.object({
  classes: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(80),
        description: z.string().trim().max(500).nullable().optional(),
      }),
    )
    .min(2, 'Give at least two classes')
    .max(50)
    .refine((classes) => new Set(classes.map((c) => c.name.toLowerCase())).size === classes.length, 'Class names must be unique'),
});

const operationInputs = {
  parseInput: parseInputSchema.optional(),
  extractInput: extractInputSchema.optional(),
  splitInput: splitInputSchema.optional(),
  classifyInput: classifyInputSchema.optional(),
};

export const createDocumentRequestSchema = z.object({
  ticketId: z.string().min(1).max(128),
  projectId: id.nullable().optional(),
  /** Start this operation straight away. */
  operation: z.enum(OPERATIONS).optional(),
  ...operationInputs,
});

export const updateDocumentRequestSchema = z.object({ projectId: id.nullable() });

export const extractionSchemaRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  fields: fieldsSchema,
});

export const createApiKeyRequestSchema = z.object({
  name: z.string().trim().min(1, 'Name this key').max(80),
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
});

export const chunksQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
  type: z.enum(CHUNK_TYPES).optional(),
});

export const markdownQuerySchema = z.object({ profile: z.enum(MARKDOWN_PROFILES).default('standard') });

export const listDocumentsQuerySchema = z.object({
  projectId: id.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});

/* ── Jobs ────────────────────────────────────────────────────────────────── */

export const createJobRequestSchema = z.object({
  documentId: id,
  operation: z.enum(OPERATIONS),
  ...operationInputs,
});

export const listJobsQuerySchema = z.object({
  documentId: id.optional(),
  status: z.enum(JOB_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/* ── History ─────────────────────────────────────────────────────────────── */

export const listHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
  projectId: id.optional(),
  type: z.string().max(64).optional(),
});

/* ── Split retrieval (query endpoint, no job) ────────────────────────────── */

export const splitQueryRequestSchema = splitInputSchema.extend({ documentId: id });

/* ── Worker reports ──────────────────────────────────────────────────────── */

const attempt = z.number().int().min(1);

export const jobStartRequestSchema = z.object({ attempt, workerId: z.string().min(1).max(200) });
export const jobHeartbeatRequestSchema = z.object({ attempt });

export const jobProgressRequestSchema = z.object({
  attempt,
  progress: z.number().min(0).max(100),
  stage: z.enum(JOB_STAGES),
  message: z.string().max(500).nullable().optional(),
});

const count = z.number().int().nonnegative();

export const jobCompleteRequestSchema = z.object({
  attempt,
  artifacts: z.array(
    z.object({
      type: z.enum(ARTIFACT_TYPES),
      storageKey: z.string().min(1).max(512),
      mimeType: z.string().min(1).max(128),
      sizeBytes: count,
      label: z.string().max(255).nullable().optional(),
    }),
  ),
  document: z.object({
    pageCount: z.number().int().positive(),
    title: z.string().max(500).nullable().optional(),
    author: z.string().max(500).nullable().optional(),
    summary: z.string().max(2000).nullable().optional(),
  }),
  metrics: z.object({
    chunkCount: count,
    assetCount: count,
    tableCount: count,
    markdownBytes: count,
    scannedPages: count,
    inputTokens: count.nullable().optional(),
    outputTokens: count.nullable().optional(),
  }),
  metadata: z.object({
    engine: z.string().max(64),
    version: z.string().max(64),
    durationMs: z.number().nonnegative(),
  }),
});

export const jobFailRequestSchema = z.object({
  attempt,
  error: z.object({
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(1000),
    retryable: z.boolean(),
    detail: z.string().max(4000).nullable().optional(),
  }),
});

export type SignUpRequest = z.infer<typeof signUpRequestSchema>;
export type SignInRequest = z.infer<typeof signInRequestSchema>;
export type CreateProjectRequest = z.infer<typeof createProjectRequestSchema>;
export type UpdateProjectRequest = z.infer<typeof updateProjectRequestSchema>;
export type PresignUploadRequest = z.infer<typeof presignUploadRequestSchema>;
export type CreateDocumentRequest = z.infer<typeof createDocumentRequestSchema>;
export type CreateJobRequest = z.infer<typeof createJobRequestSchema>;
export type SplitQueryRequest = z.infer<typeof splitQueryRequestSchema>;
export type ExtractInput = z.infer<typeof extractInputSchema>;
export type OperationInputs = Pick<CreateJobRequest, 'parseInput' | 'extractInput' | 'splitInput' | 'classifyInput'>;
