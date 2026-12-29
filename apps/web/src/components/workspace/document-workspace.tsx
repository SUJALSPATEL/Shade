'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ApiError,
  OPERATIONS,
  OPERATION_LABELS,
  formatBytes,
  formatPageCount,
  isTerminalJobStatus,
  relativeTime,
  type DocumentDetailResponse,
  type Operation,
  type PageInfo,
  type ProcessingJob,
} from '@shade/shared';
import { DocumentStatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SkeletonLines } from '@/components/ui/skeleton';
import { EmptyState, ErrorState } from '@/components/ui/states';
import { Tabs } from '@/components/ui/tabs';
import { documents as documentsApi, jobs as jobsApi } from '@/lib/endpoints';
import { useJobPoll } from '@/lib/hooks/use-job-poll';
import { useResource } from '@/lib/hooks/use-resource';
import { useSession } from '@/lib/hooks/use-session';
import { INITIAL_DRAFT, type OperationDraft } from '@/lib/operation-inputs';
import { ClassifyPanel } from './classify-panel';
import { DocumentViewer } from './document-viewer';
import { ExtractPanel } from './extract-panel';
import type { JobControls } from './job-panel';
import type { Selection } from './page-view';
import { ParsePanel } from './parse-panel';
import { ProcessingPanel } from './processing-panel';
import { SplitPanel } from './split-panel';

const NO_PAGES: PageInfo[] = [];

/**
 * One document and everything done to it: the page on one side, results on the
 * other, and a shared selection that connects them.
 */
export function DocumentWorkspace({
  documentId,
  initialView = 'PARSE',
  breadcrumb,
  actions,
}: {
  documentId: string;
  initialView?: Operation;
  breadcrumb?: (detail: DocumentDetailResponse) => React.ReactNode;
  actions?: (detail: DocumentDetailResponse, reload: () => void) => React.ReactNode;
}) {
  const [view, setView] = useState<Operation>(initialView);
  const [activePage, setActivePage] = useState(1);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [draft, setDraft] = useState<OperationDraft>(INITIAL_DRAFT);
  const [startError, setStartError] = useState<string | null>(null);
  const { session } = useSession();
  const operations = OPERATIONS.filter((operation) =>
    operation !== 'EXTRACT' && operation !== 'CLASSIFY' ? true : session?.modelOperationsEnabled,
  );

  useEffect(() => {
    if (!operations.includes(view)) setView('PARSE');
  }, [operations, view]);

  const detail = useResource(`document:${documentId}`, (signal) => documentsApi.get(documentId, signal));
  const reload = detail.reload;
  const activeId = detail.data?.jobs.find((job) => !isTerminalJobStatus(job.status))?.id ?? null;
  const poll = useJobPoll(activeId);

  const finished = poll.job && isTerminalJobStatus(poll.job.status) ? poll.job.id : null;
  useEffect(() => {
    if (finished) reload();
  }, [finished, reload]);

  // The poll is fresher than the list it came from.
  const jobs = useMemo<ProcessingJob[]>(
    () => (detail.data?.jobs ?? []).map((job) => (job.id === poll.job?.id ? poll.job : job)),
    [detail.data, poll.job],
  );

  const parseArtifact = detail.data?.artifacts.find((artifact) => artifact.type === 'MARKDOWN');
  const parsed = parseArtifact !== undefined;
  const content = useResource(parsed ? `chunks:${documentId}:${parseArtifact.jobId}` : 'chunks:none', (signal) =>
    parsed ? documentsApi.chunks(documentId, signal) : Promise.resolve(null),
  );

  const select = useCallback((next: Selection) => {
    setSelection(next);
    setActivePage(next.pageNumber);
  }, []);

  const attempt = useCallback(
    async (action: () => Promise<unknown>, fallback: string): Promise<string | null> => {
      try {
        await action();
        reload();
        return null;
      } catch (cause) {
        return cause instanceof ApiError ? cause.message : fallback;
      }
    },
    [reload],
  );
  const controls: JobControls = {
    jobs,
    start: (operation, inputs) =>
      attempt(() => jobsApi.create({ documentId, operation, ...inputs }), 'The job did not start. Try again.'),
    retry: (jobId) => attempt(() => jobsApi.retry(jobId), 'The job did not restart. Try again.'),
    cancel: (jobId) => attempt(() => jobsApi.cancel(jobId), 'The job was not cancelled. Try again.'),
  };

  if (detail.error && !detail.data) return <ErrorState error={detail.error} onRetry={reload} />;
  if (!detail.data) {
    return (
      <div className="space-y-6 p-4 sm:p-6">
        <SkeletonLines lines={2} className="max-w-sm" />
        <div className="h-[36rem] rounded-[var(--radius-card)] border border-line bg-surface" />
      </div>
    );
  }

  const { document } = detail.data;
  const latest = jobs[0] ?? null;
  const running = jobs.find((job) => !isTerminalJobStatus(job.status)) ?? null;
  const pages = content.data?.pages ?? NO_PAGES;
  const chunks = content.data?.chunks ?? [];
  const latestSplit = jobs.find((job) => job.operation === 'SPLIT' && job.status === 'COMPLETED')?.id ?? null;
  const run = async (action: Promise<string | null>) => setStartError(await action);

  return (
    <div className="flex min-h-0 flex-1 flex-col lg:flex-none lg:h-[calc(100dvh-var(--shell-top,0px))]">
      <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 px-4 pt-4 pb-3 sm:px-6">
        <div className="min-w-0">
          {breadcrumb?.(detail.data)}
          <h1 className="truncate text-lg font-semibold tracking-[-0.02em] text-ink">{document.filename}</h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
            <DocumentStatusBadge status={document.status} />
            {document.pageCount ? <span>{formatPageCount(document.pageCount)}</span> : null}
            <span>{formatBytes(document.sizeBytes)}</span>
            <span>Added {relativeTime(document.createdAt)}</span>
          </p>
        </div>
        <div className="flex items-center gap-2">{actions?.(detail.data, reload)}</div>
      </header>

      {poll.error ? (
        <p role="status" className="px-4 pb-3 text-[0.8125rem] text-warning sm:px-6">
          {poll.error.message}
        </p>
      ) : null}

      {parsed ? (
        <>
          <div className="overflow-x-auto px-4 pb-3 sm:px-6">
            <Tabs
              aria-label="Operation"
              value={view}
              onValueChange={setView}
              items={operations.map((operation) => ({
                value: operation,
                label: running?.operation === operation ? `${OPERATION_LABELS[operation]}…` : OPERATION_LABELS[operation],
              }))}
            />
          </div>
          {content.error ? <ErrorState error={content.error} onRetry={content.reload} /> : null}
          {!content.error ? (
            <div className="grid min-h-0 flex-1 gap-4 px-4 pb-4 sm:px-6 sm:pb-6 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
              <div className={PANE}>
                {content.data ? (
                  <DocumentViewer
                    documentId={documentId}
                    pages={pages}
                    chunks={chunks}
                    activePage={activePage}
                    onPageChange={setActivePage}
                    selection={selection}
                    onSelect={select}
                    className="flex-1"
                  />
                ) : (
                  <SkeletonLines lines={12} className="p-6" />
                )}
              </div>
              <section aria-label={OPERATION_LABELS[view]} className={PANE}>
                {view === 'PARSE' && content.data ? (
                  <ParsePanel
                    documentId={documentId}
                    filename={document.filename}
                    chunks={chunks}
                    warnings={content.data.warnings}
                    activePage={activePage}
                    selection={selection}
                    onSelect={select}
                  />
                ) : null}
                {view === 'EXTRACT' ? (
                  <ExtractPanel
                    filename={document.filename}
                    controls={controls}
                    draft={draft}
                    onDraftChange={(patch) => setDraft((previous) => ({ ...previous, ...patch }))}
                    selection={selection}
                    onSelect={select}
                  />
                ) : null}
                {view === 'SPLIT' ? (
                  <SplitPanel documentId={documentId} latestJobId={latestSplit} selection={selection} onSelect={select} />
                ) : null}
                {view === 'CLASSIFY' ? (
                  <ClassifyPanel
                    controls={controls}
                    draft={draft}
                    onDraftChange={(patch) => setDraft((previous) => ({ ...previous, ...patch }))}
                    onSelect={select}
                  />
                ) : null}
              </section>
            </div>
          ) : null}
        </>
      ) : latest ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-5 py-12">
          <ProcessingPanel
            filename={document.filename}
            sizeBytes={document.sizeBytes}
            operation={latest.operation}
            upload={null}
            job={latest}
            failure={failureOf(latest, document.sourceAvailable)}
            onRetry={() => void run(controls.retry(latest.id))}
            onCancel={running ? () => void run(controls.cancel(running.id)) : undefined}
          />
          {startError ? (
            <p role="alert" className="text-[0.8125rem] text-danger">
              {startError}
            </p>
          ) : null}
        </div>
      ) : (
        <EmptyState
          title="Not processed yet"
          description={
            document.sourceAvailable
              ? 'The file is uploaded and waiting. Unused uploads are deleted after a day.'
              : 'The uploaded file has expired. Upload it again to process it.'
          }
          action={
            document.sourceAvailable ? (
              <Button
                variant="primary"
                onClick={() => void run(controls.start('PARSE', { parseInput: { extractImages: true, keepFurniture: false } }))}
              >
                Parse document
              </Button>
            ) : undefined
          }
        />
      )}
    </div>
  );
}

const PANE =
  'flex h-[80dvh] min-h-[28rem] flex-col overflow-hidden rounded-[var(--radius-card)] border border-line bg-surface lg:h-auto lg:min-h-0';

function failureOf(job: ProcessingJob, sourceAvailable: boolean) {
  if (job.status !== 'FAILED' && job.status !== 'CANCELLED') return null;
  return {
    message: job.status === 'CANCELLED' ? 'This job was cancelled.' : (job.error?.message ?? 'Processing failed.'),
    retryable: sourceAvailable && (job.status === 'CANCELLED' || (job.error?.retryable ?? false)),
    hint: sourceAvailable ? null : 'The uploaded file has been deleted. Upload it again to retry.',
    stage: job.status === 'FAILED' ? job.stage : null,
  };
}
