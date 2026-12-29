import type { JobResult, JobStatusResponse, ListResponse, Operation, ProcessingJob } from '@shade/shared';
import { createJobRequestSchema, listJobsQuerySchema } from '@shade/shared/contracts';
import type { FastifyInstance } from 'fastify';
import { ownerOf } from '../auth/plugin.js';
import { findJobArtifact } from '../db/repositories/artifacts.js';
import { findJobForOwner, listJobs, toJob, type JobRow } from '../db/repositories/jobs.js';
import { errors } from '../http/errors.js';
import { parseBody, parseQuery } from '../http/validate.js';
import { readObject } from '../services/artifacts.js';
import { getDocumentWithJob } from '../services/documents.js';
import { cancelJob, createJobForDocument, resolveJobInput, retryJob } from '../services/jobs.js';
import type { AppDeps } from './deps.js';

interface JobParams {
  Params: { jobId: string };
}

const RESULT_LABEL: Record<Operation, string> = {
  PARSE: 'document',
  EXTRACT: 'extraction',
  SPLIT: 'split',
  CLASSIFY: 'classification',
};

export async function registerJobRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  app.post('/api/jobs', async (request, reply) => {
    const input = parseBody(createJobRequestSchema, request.body);
    const job = await createJobForDocument({
      documentId: input.documentId,
      owner: ownerOf(request),
      operation: input.operation,
      jobInput: resolveJobInput(input.operation, input),
      dispatcher: deps.dispatcher,
      clientAddress: request.clientAddress,
    });
    return reply.code(202).send({ job: toJob(job) });
  });

  app.get<JobParams & { Querystring: { result?: string } }>('/api/jobs/:jobId', async (request) => {
    const owner = ownerOf(request);
    const job = await findJobForOwner(request.params.jobId, owner);
    if (!job) throw errors.notFound('Job');
    const { id, filename, status, pageCount, summary } = await getDocumentWithJob(job.document_id, owner);
    const wanted = request.query.result !== 'false' && job.status === 'COMPLETED';
    const response: JobStatusResponse = {
      job: toJob(job),
      document: { id, filename, status, pageCount, summary },
      result: wanted ? await loadResult(job) : null,
    };
    return response;
  });

  app.get('/api/jobs', async (request) => {
    const query = parseQuery(listJobsQuerySchema, request.query);
    const response: ListResponse<ProcessingJob> = { data: await listJobs({ ...query, owner: ownerOf(request) }), nextCursor: null };
    return response;
  });

  app.post<JobParams>('/api/jobs/:jobId/cancel', async (request) => ({
    job: toJob(await cancelJob(request.params.jobId, ownerOf(request))),
  }));

  app.post<JobParams>('/api/jobs/:jobId/retry', async (request, reply) =>
    reply.code(202).send({ job: toJob(await retryJob(request.params.jobId, ownerOf(request), deps.dispatcher, request.clientAddress)) }),
  );
}

async function loadResult(job: JobRow): Promise<JobResult | null> {
  const artifact = await findJobArtifact(job.id, 'JSON', RESULT_LABEL[job.operation]);
  return artifact ? (JSON.parse((await readObject(artifact.storageKey)).toString('utf8')) as JobResult) : null;
}
