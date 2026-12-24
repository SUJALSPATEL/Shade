'use client';

import type { ClassifyResult, ExtractResult, ParseResult, SplitResult } from '@shade/shared';
import { jobs } from '../endpoints';
import { useResource, type UseResourceResult } from './use-resource';

interface Results {
  PARSE: ParseResult;
  EXTRACT: ExtractResult;
  SPLIT: SplitResult;
  CLASSIFY: ClassifyResult;
}

/** The stored result of a completed job. `operation` says which kind to expect. */
export function useJobResult<O extends keyof Results>(
  operation: O,
  jobId: string | null,
): UseResourceResult<Results[O] | null> {
  return useResource<Results[O] | null>(`result:${operation}:${jobId ?? 'none'}`, async (signal) => {
    if (!jobId) return null;
    const { job, result } = await jobs.result(jobId, signal);
    return job.operation === operation ? (result as Results[O] | null) : null;
  });
}
