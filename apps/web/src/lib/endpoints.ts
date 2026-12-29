import type {
  Activity,
  ApiKey,
  ChunksResponse,
  CreateApiKeyResponse,
  CreateDocumentResponse,
  DocumentDetailResponse,
  DocumentWithJob,
  ExtractionSchema,
  JobStatusResponse,
  ListResponse,
  MarkdownArtifactResponse,
  MarkdownProfile,
  Operation,
  PresignUploadResponse,
  ProcessingJob,
  Project,
  ProjectDetailResponse,
  SchemaField,
  SectionResponse,
  SectionsResponse,
  SessionResponse,
  SplitQueryResponse,
  User,
} from '@shade/shared';
import type { OperationInputs } from '@shade/shared/contracts';
import { apiUrl, request, uploadTarget } from './api';

/**
 * Every endpoint the app calls, in one place.
 *
 * Components never build a URL. That keeps the surface small enough to audit —
 * "what does this app ask the server for?" is answered by reading one file — and
 * it means a path change is a one-line edit rather than a search.
 *
 * Request bodies are declared inline rather than imported from
 * `@shade/shared/contracts`: those are zod schemas, and importing them would put
 * the whole validation library into the browser bundle to type four fields. The
 * types below mirror the zod-inferred request types exactly; the server
 * validates regardless, so the cost of a drift is a 400 with a field message,
 * not a silent bad write.
 */

/* ── Auth ─────────────────────────────────────────────────────────────────── */

export const auth = {
  session: () => request<SessionResponse>('/api/auth/session'),

  register: (input: { email: string; password: string; name: string }) =>
    request<SessionResponse>('/api/auth/register', { method: 'POST', body: input }),

  login: (input: { email: string; password: string }) =>
    request<SessionResponse>('/api/auth/login', { method: 'POST', body: input }),

  logout: () => request<void>('/api/auth/logout', { method: 'POST' }),
};

/* ── Uploads ──────────────────────────────────────────────────────────────── */

export const uploads = {
  /**
   * Reserves a destination and returns where to send the bytes.
   *
   * The client describes the file; the server decides the storage key. Nothing
   * about where the bytes land is decided here.
   */
  presign: (input: { filename: string; mimeType: string; sizeBytes: number; projectId?: string | null }, signal?: AbortSignal) =>
    request<PresignUploadResponse>('/api/uploads/presign', {
      method: 'POST',
      body: {
        filename: input.filename,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        ...(input.projectId ? { projectId: input.projectId } : {}),
      },
      signal,
    }),

  /**
   * Sends the bytes to the URL the presign call returned.
   *
   * `progress` is wired to `XMLHttpRequest` rather than `fetch`, because fetch
   * still cannot report upload progress — and a 40 MB PDF with no feedback is
   * the single most common way an upload UI feels broken.
   */
  put(
    uploadUrl: string,
    file: File,
    headers: Record<string, string>,
    options: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {},
  ): Promise<void> {
    const { url, credentials } = uploadTarget(uploadUrl);

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url, true);
      xhr.withCredentials = credentials;

      for (const [key, value] of Object.entries(headers)) {
        // `content-length` is set by the browser and cannot be assigned.
        if (key.toLowerCase() === 'content-length') continue;
        xhr.setRequestHeader(key, value);
      }

      xhr.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable && options.onProgress) {
          options.onProgress(event.loaded / event.total);
        }
      });

      xhr.addEventListener('load', () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          options.onProgress?.(1);
          resolve();
          return;
        }
        reject(new Error(uploadFailureMessage(xhr)));
      });

      xhr.addEventListener('error', () =>
        reject(new Error('The upload could not reach the server.')),
      );
      xhr.addEventListener('abort', () =>
        reject(new DOMException('The upload was cancelled.', 'AbortError')),
      );

      options.signal?.addEventListener('abort', () => xhr.abort(), { once: true });

      xhr.send(file);
    });
  },
};

/** Pulls the API's own message out of an upload failure, when there is one. */
function uploadFailureMessage(xhr: XMLHttpRequest): string {
  try {
    const parsed = JSON.parse(xhr.responseText) as { error?: { message?: string } };
    if (parsed.error?.message) return parsed.error.message;
  } catch {
    // Not JSON — fall through.
  }
  if (xhr.status === 413) return 'That file is larger than the upload limit.';
  if (xhr.status === 415) return 'Only PDF files are supported right now.';
  return `The upload failed with HTTP ${xhr.status}.`;
}

/* ── Request shapes ───────────────────────────────────────────────────────── */

export type { OperationInputs };

const documentPath = (documentId: string, rest = '') =>
  `/api/documents/${encodeURIComponent(documentId)}${rest}`;

export const documents = {
  /**
   * Confirms a completed upload, creating the document row.
   *
   * `operation` is optional and enqueues the first job in the same round trip.
   * The workspace always passes it: a document with no job is a row nobody can
   * do anything with, so creating one and then immediately asking for a job
   * would be two requests that can disagree.
   */
  create: (
    input: {
      ticketId: string;
      projectId?: string | null;
      operation?: Operation;
    } & OperationInputs,
    signal?: AbortSignal,
  ) => request<CreateDocumentResponse>('/api/documents', { method: 'POST', body: input, signal }),

  list: (params: { projectId?: string; limit?: number; cursor?: string } = {}) =>
    request<ListResponse<DocumentWithJob>>(`/api/documents${queryString(params)}`),

  get: (documentId: string, signal?: AbortSignal) =>
    request<DocumentDetailResponse>(documentPath(documentId), { signal }),

  assignProject: (documentId: string, projectId: string | null) =>
    request<DocumentWithJob>(documentPath(documentId), { method: 'PATCH', body: { projectId } }),

  remove: (documentId: string) => request<void>(documentPath(documentId), { method: 'DELETE' }),

  markdown: (documentId: string, profile: MarkdownProfile, signal?: AbortSignal) =>
    request<MarkdownArtifactResponse>(documentPath(documentId, `/markdown?profile=${profile}`), { signal }),

  /** The complete parse, as text: it is shown and saved verbatim, never read here. */
  json: (documentId: string, signal?: AbortSignal) =>
    request<string>(documentPath(documentId, '/json'), { asText: true, signal }),

  chunks: (documentId: string, signal?: AbortSignal) =>
    request<ChunksResponse>(documentPath(documentId, '/chunks'), { signal }),

  sections: (documentId: string, signal?: AbortSignal) =>
    request<SectionsResponse>(documentPath(documentId, '/sections'), { signal }),

  section: (documentId: string, sectionId: string) =>
    request<SectionResponse>(documentPath(documentId, `/sections/${encodeURIComponent(sectionId)}`)),

  pageImageUrl: (documentId: string, name: string) =>
    apiUrl(documentPath(documentId, `/pages/${encodeURIComponent(name)}`)),

  /** Markdown names figures by bare filename, so they resolve against their document. */
  assetUrl: (documentId: string, name: string) =>
    apiUrl(documentPath(documentId, `/assets/${encodeURIComponent(name)}`)),
};

/* ── Jobs ─────────────────────────────────────────────────────────────────── */

const jobPath = (jobId: string, rest = '') => `/api/jobs/${encodeURIComponent(jobId)}${rest}`;

export const jobs = {
  create: (input: { documentId: string; operation: Operation } & OperationInputs) =>
    request<{ job: ProcessingJob }>('/api/jobs', { method: 'POST', body: input }),

  /** Progress only. Results can be large, so they are never fetched while polling. */
  status: (jobId: string, signal?: AbortSignal) =>
    request<JobStatusResponse>(jobPath(jobId, '?result=false'), { signal }),

  result: (jobId: string, signal?: AbortSignal) => request<JobStatusResponse>(jobPath(jobId), { signal }),

  cancel: (jobId: string) => request<{ job: ProcessingJob }>(jobPath(jobId, '/cancel'), { method: 'POST' }),

  retry: (jobId: string) => request<{ job: ProcessingJob }>(jobPath(jobId, '/retry'), { method: 'POST' }),
};

/* ── Split (interactive retrieval) ────────────────────────────────────────── */

export const split = {
  query: (input: { documentId: string; query: string; limit?: number }) =>
    request<SplitQueryResponse>('/api/split', { method: 'POST', body: input }),
};

/* ── Account ──────────────────────────────────────────────────────────────── */

export const apiKeys = {
  list: () => request<{ data: ApiKey[] }>('/api/keys'),
  create: (input: { name: string; expiresInDays: number | null }) =>
    request<CreateApiKeyResponse>('/api/keys', { method: 'POST', body: input }),
  revoke: (id: string) => request<void>(`/api/keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

export const schemas = {
  list: () => request<{ data: ExtractionSchema[] }>('/api/schemas'),
  create: (input: { name: string; fields: SchemaField[] }) =>
    request<ExtractionSchema>('/api/schemas', { method: 'POST', body: input }),
  update: (id: string, input: { name: string; fields: SchemaField[] }) =>
    request<ExtractionSchema>(`/api/schemas/${encodeURIComponent(id)}`, { method: 'PUT', body: input }),
  remove: (id: string) => request<void>(`/api/schemas/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

/* ── Projects ─────────────────────────────────────────────────────────────── */

export const projects = {
  create: (input: { name: string; summary?: string }) =>
    request<Project>('/api/projects', { method: 'POST', body: input }),

  list: (params: { limit?: number; cursor?: string } = {}) =>
    request<ListResponse<Project>>(`/api/projects${queryString(params)}`),

  get: (projectId: string) =>
    request<ProjectDetailResponse>(`/api/projects/${encodeURIComponent(projectId)}`),

  update: (projectId: string, input: { name?: string; summary?: string | null }) =>
    request<Project>(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      body: input,
    }),

  remove: (projectId: string) =>
    request<void>(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' }),
};

/* ── History ──────────────────────────────────────────────────────────────── */

export interface HistorySummary {
  counts: Record<string, number>;
  total: number;
}

export const history = {
  list: (params: { limit?: number; cursor?: string; projectId?: string; type?: string } = {}) =>
    request<ListResponse<Activity>>(`/api/history${queryString(params)}`),

  summary: () => request<HistorySummary>('/api/history/summary'),
};

/* ── Helpers ──────────────────────────────────────────────────────────────── */

/**
 * Builds a query string, dropping empty values.
 *
 * `URLSearchParams` would serialise `cursor=undefined` and `projectId=`, and the
 * API's zod schemas reject an id that is not a real id — so an unfiltered list
 * request must carry no filter keys at all.
 */
function queryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
}

export type { User };
