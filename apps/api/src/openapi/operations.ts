import type { ApiErrorCode } from '@shade/shared';
import {
  chunksQuerySchema,
  createDocumentRequestSchema,
  createJobRequestSchema,
  createProjectRequestSchema,
  extractionSchemaRequestSchema,
  listDocumentsQuerySchema,
  listHistoryQuerySchema,
  listJobsQuerySchema,
  listProjectsQuerySchema,
  markdownQuerySchema,
  presignUploadRequestSchema,
  splitQueryRequestSchema,
  updateDocumentRequestSchema,
  updateProjectRequestSchema,
} from '@shade/shared/contracts';
import { z } from 'zod';
import type { ApiResponses } from './responses.js';

type JsonOperation = Exclude<keyof ApiResponses, 'error'>;
type OtherOperation = 'deleteDocument' | 'getPageImage' | 'getAsset' | 'getSourceFile' | 'deleteProject' | 'deleteSchema';

export interface Operation {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  tag: 'Uploads' | 'Documents' | 'Results' | 'Jobs' | 'Projects' | 'Schemas' | 'History' | 'Health';
  summary: string;
  description?: string;
  /** Default 200. */
  status?: number;
  query?: z.ZodObject;
  body?: [name: string, schema: z.ZodType];
  /** Response types besides JSON. */
  media?: string[];
  errors?: ApiErrorCode[];
  public?: true;
}

const document = '/api/documents/{documentId}';
const result: ApiErrorCode[] = ['NOT_FOUND', 'ARTIFACT_NOT_READY'];

/** Every operation an API key can call. Session and key management are left out: keys cannot use them. */
export const OPERATIONS_BY_ID: Record<JsonOperation | OtherOperation, Operation> = {
  presignUpload: {
    method: 'post', path: '/api/uploads/presign', tag: 'Uploads', summary: 'Reserve an upload',
    description:
      'Returns a signed `uploadUrl`. Send the file there with the given `method` and `headers`, and without your API key: the URL is the permission. Then pass `ticketId` to `POST /api/documents`.',
    body: ['PresignUploadRequest', presignUploadRequestSchema], errors: ['INVALID_FILE_TYPE', 'FILE_TOO_LARGE'],
  },
  createDocument: {
    method: 'post', path: '/api/documents', tag: 'Documents', summary: 'Create a document from an upload', status: 201,
    description:
      'Checks the uploaded file and, when `operation` is given, starts it. Safe to repeat: the same ticket returns the same document with status 200.',
    body: ['CreateDocumentRequest', createDocumentRequestSchema], errors: ['NOT_FOUND', 'INVALID_FILE_TYPE', 'FILE_TOO_LARGE', 'QUOTA_EXCEEDED'],
  },
  listDocuments: { method: 'get', path: '/api/documents', tag: 'Documents', summary: 'List documents, newest first', query: listDocumentsQuerySchema },
  getDocument: { method: 'get', path: document, tag: 'Documents', summary: 'Get a document with its jobs and artifacts', errors: ['NOT_FOUND'] },
  updateDocument: {
    method: 'patch', path: document, tag: 'Documents', summary: 'Move a document to a project', errors: ['NOT_FOUND'],
    body: ['UpdateDocumentRequest', updateDocumentRequestSchema],
  },
  deleteDocument: { method: 'delete', path: document, tag: 'Documents', summary: 'Delete a document and everything made from it', status: 204, errors: ['NOT_FOUND'] },
  listDocumentActivity: { method: 'get', path: `${document}/activity`, tag: 'Documents', summary: 'List what happened to a document', errors: ['NOT_FOUND'] },
  getSourceFile: {
    method: 'get', path: `${document}/raw`, tag: 'Documents', summary: 'Download the uploaded file',
    description: 'The file is deleted after processing; this then answers 410.', media: ['application/pdf'], errors: ['NOT_FOUND', 'SOURCE_EXPIRED'],
  },
  getMarkdown: {
    method: 'get', path: `${document}/markdown`, tag: 'Results', summary: 'Get the document as Markdown',
    description: 'Send `Accept: text/markdown` for the bare text.', query: markdownQuerySchema, media: ['text/markdown'], errors: result,
  },
  getParseResult: { method: 'get', path: `${document}/json`, tag: 'Results', summary: 'Get the full parse result', errors: result },
  listChunks: { method: 'get', path: `${document}/chunks`, tag: 'Results', summary: 'List blocks in reading order', query: chunksQuerySchema, errors: result },
  listSections: { method: 'get', path: `${document}/sections`, tag: 'Results', summary: 'List sections', errors: result },
  getSection: { method: 'get', path: `${document}/sections/{sectionId}`, tag: 'Results', summary: 'Get one section as Markdown', errors: result },
  getPageImage: { method: 'get', path: `${document}/pages/{name}`, tag: 'Results', summary: 'Get a page image', description: 'Names are in `pages[].image`.', media: ['image/webp'], errors: result },
  getAsset: { method: 'get', path: `${document}/assets/{name}`, tag: 'Results', summary: 'Get an extracted figure', description: 'Names are in `assets[].name`.', media: ['image/*'], errors: result },
  searchDocument: {
    method: 'post', path: '/api/split', tag: 'Results', summary: 'Find passages by description',
    description: 'Searches a parsed document and answers directly. No job is created.', body: ['SplitQueryRequest', splitQueryRequestSchema], errors: result,
  },
  createJob: {
    method: 'post', path: '/api/jobs', tag: 'Jobs', summary: 'Run an operation on a document', status: 202,
    description: 'Extract, Split and Classify reuse an existing parse. Extract and Classify need a model provider configured on the worker.',
    body: ['CreateJobRequest', createJobRequestSchema], errors: ['NOT_FOUND', 'SOURCE_EXPIRED', 'QUOTA_EXCEEDED'],
  },
  listJobs: { method: 'get', path: '/api/jobs', tag: 'Jobs', summary: 'List jobs, newest first', query: listJobsQuerySchema },
  getJob: {
    method: 'get', path: '/api/jobs/{jobId}', tag: 'Jobs', summary: 'Get a job and, once completed, its result', errors: ['NOT_FOUND'],
    query: z.object({ result: z.enum(['true', 'false']).default('true').describe('Use `false` while polling to leave the result out.') }),
  },
  cancelJob: { method: 'post', path: '/api/jobs/{jobId}/cancel', tag: 'Jobs', summary: 'Cancel a job', errors: ['NOT_FOUND', 'CONFLICT'] },
  retryJob: { method: 'post', path: '/api/jobs/{jobId}/retry', tag: 'Jobs', summary: 'Run a failed job again', status: 202, errors: ['NOT_FOUND', 'CONFLICT', 'SOURCE_EXPIRED'] },
  createProject: { method: 'post', path: '/api/projects', tag: 'Projects', summary: 'Create a project', status: 201, body: ['CreateProjectRequest', createProjectRequestSchema] },
  listProjects: { method: 'get', path: '/api/projects', tag: 'Projects', summary: 'List projects', query: listProjectsQuerySchema },
  getProject: { method: 'get', path: '/api/projects/{projectId}', tag: 'Projects', summary: 'Get a project with its documents', errors: ['NOT_FOUND'] },
  updateProject: { method: 'patch', path: '/api/projects/{projectId}', tag: 'Projects', summary: 'Update a project', body: ['UpdateProjectRequest', updateProjectRequestSchema], errors: ['NOT_FOUND'] },
  deleteProject: { method: 'delete', path: '/api/projects/{projectId}', tag: 'Projects', summary: 'Delete a project and keep its documents', status: 204, errors: ['NOT_FOUND'] },
  listSchemas: { method: 'get', path: '/api/schemas', tag: 'Schemas', summary: 'List saved extraction schemas' },
  createSchema: { method: 'post', path: '/api/schemas', tag: 'Schemas', summary: 'Save an extraction schema', status: 201, body: ['ExtractionSchemaRequest', extractionSchemaRequestSchema] },
  updateSchema: { method: 'put', path: '/api/schemas/{id}', tag: 'Schemas', summary: 'Replace an extraction schema', body: ['ExtractionSchemaRequest', extractionSchemaRequestSchema], errors: ['NOT_FOUND'] },
  deleteSchema: { method: 'delete', path: '/api/schemas/{id}', tag: 'Schemas', summary: 'Delete an extraction schema', status: 204, errors: ['NOT_FOUND'] },
  listHistory: { method: 'get', path: '/api/history', tag: 'History', summary: 'List activity, newest first', query: listHistoryQuerySchema },
  getHistorySummary: { method: 'get', path: '/api/history/summary', tag: 'History', summary: 'Count activity by type' },
  getHealth: { method: 'get', path: '/api/health', tag: 'Health', summary: 'Check the service and what it depends on', description: 'Answers 503 with the same body when something is down.', public: true },
};
