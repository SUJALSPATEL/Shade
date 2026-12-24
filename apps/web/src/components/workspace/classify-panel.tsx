'use client';

import { SkeletonLines } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/states';
import { Button } from '@/components/ui/button';
import { useJobResult } from '@/lib/hooks/use-job-result';
import type { OperationDraft } from '@/lib/operation-inputs';
import { ClassEditor } from './class-editor';
import { JobPanel, StatusBadge, UsageLine, Warnings, type JobControls } from './job-panel';
import type { Selection } from './page-view';

export function ClassifyPanel({
  controls,
  draft,
  onDraftChange,
  onSelect,
}: {
  controls: JobControls;
  draft: OperationDraft;
  onDraftChange: (patch: Partial<OperationDraft>) => void;
  onSelect: (selection: Selection) => void;
}) {
  return (
    <JobPanel
      operation="CLASSIFY"
      controls={controls}
      draft={draft}
      intro="Name the kinds of document you handle. The answer is one of them, with the passage that decided it, or no class when none fits."
      form={(disabled) => (
        <ClassEditor classes={draft.classes} onChange={(classes) => onDraftChange({ classes })} disabled={disabled} />
      )}
    >
      {(jobId) => <Result key={jobId} jobId={jobId} onSelect={onSelect} />}
    </JobPanel>
  );
}

function Result({ jobId, onSelect }: { jobId: string; onSelect: (selection: Selection) => void }) {
  const result = useJobResult('CLASSIFY', jobId);
  if (result.error) return <ErrorState error={result.error} onRetry={result.reload} compact />;
  if (!result.data) return <SkeletonLines lines={4} className="p-5" />;
  const { label, status, evidence, classes, warnings, usage } = result.data;

  return (
    <>
      <Warnings warnings={warnings} />
      <div className="space-y-3 border-b border-line p-4">
        <div className="flex items-center gap-3">
          <p className="font-serif text-xl font-semibold text-ink">{label ?? 'No class fits'}</p>
          <StatusBadge status={status} />
        </div>
        {evidence ? (
          <>
            <blockquote className="text-[0.8125rem] leading-relaxed text-ink wrap-anywhere">“{evidence.sourceText}”</blockquote>
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                onSelect({ chunkId: evidence.chunkId, pageNumber: evidence.pageNumber, box: evidence.boundingBox })
              }
            >
              Show on page {evidence.pageNumber}
            </Button>
          </>
        ) : null}
        <p className="text-xs text-ink-muted">Chosen from: {classes.map((entry) => entry.name).join(', ')}</p>
      </div>
      <UsageLine usage={usage} />
    </>
  );
}
