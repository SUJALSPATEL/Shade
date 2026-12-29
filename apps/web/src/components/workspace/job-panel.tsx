'use client';

import { useState } from 'react';
import {
  OPERATION_LABELS,
  OPERATION_STAGES,
  isTerminalJobStatus,
  relativeTime,
  type ExtractionStatus,
  type ModelUsage,
  type ProcessingJob,
} from '@shade/shared';
import type { OperationInputs } from '@shade/shared/contracts';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/input';
import { StageProgress } from '@/components/ui/progress';
import { buildInputs, type OperationDraft } from '@/lib/operation-inputs';

/** What a panel needs to run jobs against the open document. */
export interface JobControls {
  /** This document's jobs, newest first, with live progress on the running one. */
  jobs: ProcessingJob[];
  /** Both resolve to an error message, or null once the job is queued. */
  start: (operation: ProcessingJob['operation'], inputs: OperationInputs) => Promise<string | null>;
  retry: (jobId: string) => Promise<string | null>;
  cancel: (jobId: string) => Promise<string | null>;
}

/** Form, progress, failure and results for an operation that runs as a job. */
export function JobPanel({
  operation,
  controls,
  draft,
  form,
  intro,
  children,
}: {
  operation: 'EXTRACT' | 'CLASSIFY';
  controls: JobControls;
  draft: OperationDraft;
  form: (disabled: boolean) => React.ReactNode;
  intro: string;
  /** Renders the result of a completed job. */
  children: (jobId: string) => React.ReactNode;
}) {
  const runs = controls.jobs.filter((job) => job.operation === operation);
  const completed = runs.filter((job) => job.status === 'COMPLETED');
  const latest = runs[0];
  const running = latest && !isTerminalJobStatus(latest.status) ? latest : null;
  const failed = latest?.status === 'FAILED' ? latest : null;
  const otherJobRunning = !running && controls.jobs.some((job) => !isTerminalJobStatus(job.status));

  const [editing, setEditing] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const shown = completed.find((job) => job.id === chosen) ?? completed[0];
  const showForm = !running && (editing || !shown);
  const verb = OPERATION_LABELS[operation];

  const act = async (action: () => Promise<string | null>) => {
    setBusy(true);
    const problem = await action();
    setBusy(false);
    setError(problem);
    if (!problem) {
      setEditing(false);
      setChosen(null);
    }
  };

  const submit = () => {
    const built = buildInputs(operation, draft);
    if (built.problem !== null) return setError(built.problem);
    void act(() => controls.start(operation, built.inputs));
  };

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      {running ? (
        <div className="border-b border-line p-4">
          <StageProgress value={running.progress} stage={running.stage} stages={OPERATION_STAGES[operation]} />
          <Button variant="ghost" size="sm" className="mt-3" loading={busy} onClick={() => void act(() => controls.cancel(running.id))}>
            Cancel
          </Button>
        </div>
      ) : null}

      {failed ? (
        <div role="alert" className="border-b border-line bg-danger-soft px-4 py-3">
          <p className="text-[0.8125rem] font-medium text-danger">{failed.error?.message ?? `${verb} failed.`}</p>
          {failed.error?.code === 'PROVIDER_NOT_CONFIGURED' ? (
            <p className="mt-1 text-xs leading-relaxed text-ink">
              {verb} needs a language model. Whoever runs this Shade server has to set one up on the worker; parsing and
              Split work without it.
            </p>
          ) : null}
          <Button variant="secondary" size="sm" className="mt-2.5" loading={busy} onClick={() => void act(() => controls.retry(failed.id))}>
            Try again
          </Button>
        </div>
      ) : null}

      {showForm ? (
        <form
          className="space-y-4 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <p className="max-w-prose text-[0.8125rem] leading-relaxed text-ink-muted">{intro}</p>
          {form(busy)}
          {error ? (
            <p role="alert" className="text-[0.8125rem] text-danger">
              {error}
            </p>
          ) : null}
          <div className="flex items-center gap-2">
            <Button type="submit" variant="primary" loading={busy} disabled={otherJobRunning}>
              {verb}
            </Button>
            {shown ? (
              <Button variant="ghost" onClick={() => setEditing(false)}>
                Back to results
              </Button>
            ) : null}
            {otherJobRunning ? <span className="text-xs text-ink-muted">Another job is running.</span> : null}
          </div>
        </form>
      ) : null}

      {!showForm && !running && error ? (
        <p role="alert" className="px-4 pt-3 text-[0.8125rem] text-danger">
          {error}
        </p>
      ) : null}

      {!showForm && shown ? (
        <>
          <div className="flex items-center gap-2 border-b border-line px-4 py-2">
            {completed.length > 1 ? (
              <Select
                aria-label="Which run"
                value={shown.id}
                onChange={(event) => setChosen(event.target.value)}
                className="h-8 text-[0.8125rem]"
              >
                {completed.map((job, index) => (
                  <option key={job.id} value={job.id}>
                    {index === 0 ? 'Latest' : `Run ${completed.length - index}`}, {relativeTime(job.createdAt)}
                  </option>
                ))}
              </Select>
            ) : (
              <span className="text-xs text-ink-muted">Ran {relativeTime(shown.createdAt)}</span>
            )}
            {!running ? (
              <Button variant="secondary" size="sm" className="ml-auto" onClick={() => setEditing(true)}>
                {operation === 'EXTRACT' ? 'Change schema' : 'Change classes'}
              </Button>
            ) : null}
          </div>
          {children(shown.id)}
        </>
      ) : null}
    </div>
  );
}

const STATUS: Record<ExtractionStatus, { label: string; tone: BadgeTone; hint: string }> = {
  verified: { label: 'Verified', tone: 'positive', hint: 'The system matched the supplied evidence and assigned this status. Review the value against the source.' },
  inferred: { label: 'Inferred', tone: 'info', hint: 'The passage is in the document, but the value interprets it.' },
  unverified: { label: 'Withheld', tone: 'warning', hint: 'The quoted passage is not in the document, so the value is withheld.' },
  missing: { label: 'Not found', tone: 'neutral', hint: 'The document does not state this.' },
};

export function StatusBadge({ status }: { status: ExtractionStatus }) {
  const { label, tone, hint } = STATUS[status];
  return (
    <span title={hint}>
      <Badge tone={tone}>{label}</Badge>
    </span>
  );
}

export function Warnings({ warnings }: { warnings: string[] }) {
  if (warnings.length === 0) return null;
  return (
    <ul className="space-y-1 border-b border-line bg-warning-soft px-4 py-2.5 text-xs leading-relaxed text-ink">
      {warnings.map((warning) => (
        <li key={warning}>{warning}</li>
      ))}
    </ul>
  );
}

export function UsageLine({ usage }: { usage: ModelUsage }) {
  return (
    <p className="px-4 py-3 text-xs text-ink-muted">
      {usage.model}: {usage.inputTokens.toLocaleString()} tokens in, {usage.outputTokens.toLocaleString()} out,{' '}
      {usage.requests} {usage.requests === 1 ? 'request' : 'requests'}
    </p>
  );
}
