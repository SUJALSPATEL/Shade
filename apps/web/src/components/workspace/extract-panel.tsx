'use client';

import { stripExtension, type ExtractResult, type ExtractedField } from '@shade/shared';
import { CopyButton, DownloadButton } from '@/components/ui/copy-button';
import { SkeletonLines } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/states';
import { cn } from '@/lib/cn';
import { useJobResult } from '@/lib/hooks/use-job-result';
import type { OperationDraft } from '@/lib/operation-inputs';
import { JobPanel, StatusBadge, UsageLine, Warnings, type JobControls } from './job-panel';
import type { Selection } from './page-view';
import { SchemaEditor } from './schema-editor';

interface ExtractPanelProps {
  filename: string;
  controls: JobControls;
  draft: OperationDraft;
  onDraftChange: (patch: Partial<OperationDraft>) => void;
  selection: Selection | null;
  onSelect: (selection: Selection) => void;
}

export function ExtractPanel({ controls, draft, onDraftChange, ...rest }: ExtractPanelProps) {
  return (
    <JobPanel
      operation="EXTRACT"
      controls={controls}
      draft={draft}
      intro="List the values you need. Each one comes back with the passage it was read from, and stays empty when the document does not state it."
      form={(disabled) => (
        <SchemaEditor name={draft.schemaName} fields={draft.fields} onChange={onDraftChange} disabled={disabled} />
      )}
    >
      {(jobId) => <Result key={jobId} jobId={jobId} {...rest} />}
    </JobPanel>
  );
}

function Result({
  jobId,
  filename,
  selection,
  onSelect,
}: { jobId: string } & Pick<ExtractPanelProps, 'filename' | 'selection' | 'onSelect'>) {
  const result = useJobResult('EXTRACT', jobId);
  if (result.error) return <ErrorState error={result.error} onRetry={result.reload} compact />;
  if (!result.data) return <SkeletonLines lines={8} className="p-5" />;
  const extraction: ExtractResult = result.data;
  const json = JSON.stringify(extraction.data, null, 2);

  return (
    <>
      <Warnings warnings={extraction.warnings} />
      <div className="flex items-center gap-1 border-b border-line px-4 py-2">
        <h3 className="mr-auto truncate text-[0.8125rem] font-semibold text-ink">{extraction.schemaName}</h3>
        <CopyButton value={json} label="Copy JSON" variant="ghost" />
        <DownloadButton
          value={json}
          filename={`${stripExtension(filename)}.${extraction.schemaName}.json`}
          mimeType="application/json"
          variant="ghost"
        />
      </div>
      <ul className="divide-y divide-line">
        {extraction.fields.map((field) => (
          <li key={field.path}>
            <FieldResult
              field={field}
              selected={field.evidence !== null && field.evidence.chunkId === selection?.chunkId}
              onSelect={onSelect}
            />
          </li>
        ))}
      </ul>
      <UsageLine usage={extraction.usage} />
    </>
  );
}

function FieldResult({
  field,
  selected,
  onSelect,
}: {
  field: ExtractedField;
  selected: boolean;
  onSelect: (selection: Selection) => void;
}) {
  const { evidence } = field;
  const content = (
    <>
      <span className="flex items-center gap-2">
        <span className="truncate font-mono text-xs text-ink-muted">{field.path}</span>
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {evidence ? <span className="font-mono text-[0.6875rem] text-ink-muted">p{evidence.pageNumber}</span> : null}
          <StatusBadge status={field.status} />
        </span>
      </span>
      <span className="mt-1 block text-sm text-ink wrap-anywhere">
        {field.status === 'unverified' ? (
          <span className="text-[0.8125rem] text-ink-muted">
            Left out of the result. The model answered “{display(field.value)}”, but its source is not in the document.
          </span>
        ) : field.value === null || field.value === undefined ? (
          <span className="text-ink-muted">Empty</span>
        ) : (
          display(field.value)
        )}
      </span>
      {evidence ? (
        <span className={cn('mt-1 block text-xs leading-relaxed text-ink-muted wrap-anywhere', !selected && 'line-clamp-2')}>
          “{evidence.sourceText}”
        </span>
      ) : null}
      {field.alternatives.length > 0 ? (
        <span className="mt-1 block text-xs text-warning">
          The document also states: {field.alternatives.map(display).join(', ')}
        </span>
      ) : null}
    </>
  );
  if (!evidence) return <div className="px-4 py-3">{content}</div>;
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={() => onSelect({ chunkId: evidence.chunkId, pageNumber: evidence.pageNumber, box: evidence.boundingBox })}
      className={cn('block w-full px-4 py-3 text-left', selected ? 'bg-accent-soft' : 'hover:bg-raised/60')}
    >
      {content}
    </button>
  );
}

function display(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.map(display).join(', ');
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}
