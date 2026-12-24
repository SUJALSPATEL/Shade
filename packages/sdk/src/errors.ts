import type { ApiErrorCode, ProcessingJob } from './types.js';

/** The API refused a request, or could not be reached (`status` 0). */
export class ShadeError extends Error {
  override name = 'ShadeError';
  constructor(
    message: string,
    readonly status: number,
    readonly code: ApiErrorCode | 'NETWORK_ERROR' | 'UNEXPECTED_RESPONSE',
    /** What was wrong with each field, for `VALIDATION_ERROR`. */
    readonly details?: Record<string, string>,
    readonly requestId?: string,
    options?: ErrorOptions,
  ) {
    super([message, ...Object.entries(details ?? {}).map(([field, problem]) => `  ${field}: ${problem}`)].join('\n'), options);
  }
}

/** The job ran and did not complete. `job.error` says why. */
export class JobFailedError extends Error {
  override name = 'JobFailedError';
  constructor(readonly job: ProcessingJob) {
    super(job.status === 'CANCELLED' ? 'The job was cancelled.' : (job.error?.message ?? 'The job failed.'));
  }
}

/** Waiting took longer than `timeoutMs`. The job may still finish. */
export class WaitTimeoutError extends Error {
  override name = 'WaitTimeoutError';
  constructor(readonly job: ProcessingJob) {
    super(`Job ${job.id} is still ${job.status.toLowerCase()}. Call jobs.wait("${job.id}") to keep waiting.`);
  }
}
