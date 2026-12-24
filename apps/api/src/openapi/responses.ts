import type {
  Activity,
  ApiErrorResponse,
  ChunksResponse,
  CreateDocumentResponse,
  DocumentDetailResponse,
  DocumentWithJob,
  ExtractionSchema,
  HealthResponse,
  JobStatusResponse,
  ListResponse,
  MarkdownArtifactResponse,
  ParseResult,
  PresignUploadResponse,
  ProcessingJob,
  Project,
  ProjectDetailResponse,
  SectionResponse,
  SectionsResponse,
  SplitQueryResponse,
} from '@shade/shared';

/**
 * What each documented operation returns, by operation id. The OpenAPI response
 * schemas are generated from this file, so they cannot drift from the types.
 */
export interface ApiResponses {
  presignUpload: PresignUploadResponse;
  createDocument: CreateDocumentResponse;
  listDocuments: ListResponse<DocumentWithJob>;
  getDocument: DocumentDetailResponse;
  updateDocument: DocumentWithJob;
  listDocumentActivity: { data: Activity[] };
  getMarkdown: MarkdownArtifactResponse;
  getParseResult: ParseResult;
  listChunks: ChunksResponse;
  listSections: SectionsResponse;
  getSection: SectionResponse;
  searchDocument: SplitQueryResponse;
  createJob: { job: ProcessingJob };
  listJobs: ListResponse<ProcessingJob>;
  getJob: JobStatusResponse;
  cancelJob: { job: ProcessingJob };
  retryJob: { job: ProcessingJob };
  createProject: Project;
  listProjects: ListResponse<Project>;
  getProject: ProjectDetailResponse;
  updateProject: Project;
  listSchemas: { data: ExtractionSchema[] };
  createSchema: ExtractionSchema;
  updateSchema: ExtractionSchema;
  listHistory: ListResponse<Activity>;
  getHistorySummary: { counts: Record<string, number>; total: number };
  getHealth: HealthResponse;
  error: ApiErrorResponse;
}
