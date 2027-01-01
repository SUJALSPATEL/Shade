import {
  jobCompleteRequestSchema,
  jobFailRequestSchema,
  jobHeartbeatRequestSchema,
  jobProgressRequestSchema,
  jobStartRequestSchema,
} from '@shade/shared/contracts';
import type { FastifyInstance } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from '../config/env.js';
import { errors } from '../http/errors.js';
import { parseBody } from '../http/validate.js';
import { completeJob, failJob, heartbeat, resumeRetries, startJob } from '../services/jobs.js';
import { runMaintenance } from '../services/scheduler.js';
import { findJobEnvelope, jobExists } from '../db/repositories/jobs.js';
import type { AppDeps } from './deps.js';

interface JobParams {
  Params: { jobId: string };
}

/** Endpoints for the worker and for cron. Authenticated by the shared token, never by a session. */
export async function registerInternalRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  await app.register(async (scope) => {
    scope.addHook('onRequest', async (request) => {
      const token = request.headers['x-worker-token'];
      if (typeof token !== 'string' || !sameSecret(token, config.worker.sharedToken)) {
        throw errors.unauthenticated('A valid worker token is required.');
      }
    });

    scope.post<JobParams>('/api/internal/jobs/:jobId/start', async (request) =>
      startJob(request.params.jobId, parseBody(jobStartRequestSchema, request.body)),
    );

    scope.get<JobParams>('/api/internal/jobs/:jobId/envelope', async (request) => {
      const envelope = await findJobEnvelope(request.params.jobId);
      if (!envelope) {
        // 409 tells a repeated delivery to stop quietly; 404 is a real mistake.
        if (await jobExists(request.params.jobId)) throw errors.conflict('This job is not waiting to run.');
        throw errors.notFound('Job');
      }
      return envelope;
    });

    scope.post<JobParams>('/api/internal/jobs/:jobId/heartbeat', async (request) => {
      await heartbeat(request.params.jobId, parseBody(jobHeartbeatRequestSchema, request.body));
      return { ok: true };
    });

    scope.post<JobParams>('/api/internal/jobs/:jobId/progress', async (request) => {
      await heartbeat(request.params.jobId, parseBody(jobProgressRequestSchema, request.body));
      return { ok: true };
    });

    // A long document reports one page image per page.
    scope.post<JobParams>('/api/internal/jobs/:jobId/complete', { bodyLimit: 16 * 1024 * 1024 }, async (request) => {
      await completeJob(request.params.jobId, parseBody(jobCompleteRequestSchema, request.body));
      return { ok: true };
    });

    scope.post<JobParams>('/api/internal/jobs/:jobId/fail', async (request) => {
      const report = parseBody(jobFailRequestSchema, request.body);
      const requeued = await failJob(request.params.jobId, {
        attempt: report.attempt,
        error: { ...report.error, detail: report.error.detail ?? undefined },
      });
      if (requeued) {
        await resumeRetries(deps.dispatcher).catch((error: unknown) => request.log.warn({ err: error }, 'Retry left to the next maintenance run'));
      }
      return { ok: true };
    });

    scope.post('/api/internal/maintenance/tick', async (request) => {
      const report = await runMaintenance(deps.dispatcher, request.log, { housekeeping: true });
      if (report.failedSteps.length > 0) {
        throw errors.unavailable(`Maintenance failed in: ${report.failedSteps.join(', ')}.`);
      }
      return report;
    });
  });
}

/** Compares digests, so neither the length nor a matching prefix can be timed. */
function sameSecret(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}
