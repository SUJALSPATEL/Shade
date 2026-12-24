'use client';

import { useEffect, useState } from 'react';
import { ApiError, isTerminalJobStatus, type ProcessingJob } from '@shade/shared';
import { jobs as jobsApi } from '../endpoints';
import { isAbort } from '../api';

/** Quick at first, because short documents finish in seconds; then it settles. */
const DELAYS_MS = [500, 700, 1000, 1500, 2000, 3000] as const;
const FAILURES_BEFORE_WARNING = 3;

/**
 * Follows one job until it completes, fails or is cancelled.
 *
 * A lost connection does not end the poll: the job keeps running on the server,
 * so this reports `error` and keeps trying.
 */
export function useJobPoll(jobId: string | null): { job: ProcessingJob | null; error: ApiError | null } {
  const [job, setJob] = useState<ProcessingJob | null>(null);
  const [error, setError] = useState<ApiError | null>(null);

  useEffect(() => {
    setJob(null);
    setError(null);
    if (!jobId) return;

    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let polls = 0;
    let failures = 0;

    const tick = async () => {
      try {
        const next = await jobsApi.status(jobId, abort.signal);
        if (abort.signal.aborted) return;
        failures = 0;
        setJob(next.job);
        setError(null);
        if (isTerminalJobStatus(next.job.status)) return;
      } catch (cause) {
        if (isAbort(cause) || abort.signal.aborted) return;
        failures += 1;
        const known = cause instanceof ApiError ? cause : null;
        const permanent = known !== null && known.status >= 400 && known.status < 500 && known.status !== 429;
        if (permanent || failures >= FAILURES_BEFORE_WARNING) {
          setError(
            known ?? new ApiError(0, { code: 'SERVICE_UNAVAILABLE', message: 'Connection lost. Still trying…' }),
          );
        }
        if (permanent) return;
      }
      timer = setTimeout(() => void tick(), DELAYS_MS[Math.min(polls, DELAYS_MS.length - 1)]);
      polls += 1;
    };
    void tick();

    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [jobId]);

  return { job, error };
}
