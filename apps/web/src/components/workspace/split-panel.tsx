'use client';

import { useState } from 'react';
import { ApiError, stem, type SplitMatch } from '@shade/shared';
import { ChunkTypeChip } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Field, Input } from '@/components/ui/input';
import { EmptyState } from '@/components/ui/states';
import { cn } from '@/lib/cn';
import { split as splitApi } from '@/lib/endpoints';
import { useJobResult } from '@/lib/hooks/use-job-result';
import type { Selection } from './page-view';

/** Finds passages by description. Answers directly from the parsed document, without a job. */
export function SplitPanel({
  documentId,
  latestJobId,
  selection,
  onSelect,
}: {
  documentId: string;
  /** A Split requested at upload, whose answer opens the panel. */
  latestJobId: string | null;
  selection: Selection | null;
  onSelect: (selection: Selection) => void;
}) {
  const saved = useJobResult('SPLIT', latestJobId);
  const [draft, setDraft] = useState<string | null>(null);
  const [answer, setAnswer] = useState<{ query: string; matches: SplitMatch[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const result = answer ?? saved.data;
  const query = draft ?? saved.data?.query ?? '';

  const run = async () => {
    if (query.trim().length < 3) {
      setError('Use at least three characters.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setAnswer(await splitApi.query({ documentId, query: query.trim(), limit: 10 }));
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'The search did not run. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-auto p-4">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        <Field
          label="What are you looking for?"
          hint="Matches words and their variations, and weighs the headings above each passage."
          error={error}
        >
          {({ invalid, ...props }) => (
            <div className="flex gap-2">
              <Input
                {...props}
                invalid={invalid}
                value={query}
                maxLength={500}
                placeholder="termination and notice period"
                onChange={(event) => setDraft(event.target.value)}
              />
              <Button type="submit" variant="primary" loading={busy} className="shrink-0">
                Find
              </Button>
            </div>
          )}
        </Field>
      </form>

      {result && result.matches.length === 0 ? (
        <EmptyState
          title="No passages matched"
          description="None of these words appear in the document. Try the words the document itself would use."
        />
      ) : null}

      {result && result.matches.length > 0 ? (
        <>
          <div className="mt-5 flex items-center justify-between gap-3">
            <p className="text-[0.8125rem] text-ink-muted">
              {result.matches.length} {result.matches.length === 1 ? 'passage' : 'passages'}, best first
            </p>
            <CopyButton value={toMarkdown(result.matches)} label="Copy all" variant="ghost" />
          </div>
          <ol className="mt-1 divide-y divide-line border-y border-line">
            {result.matches.map((match) => {
              const selected = selection?.chunkId === match.chunk_id;
              return (
                <li key={match.chunk_id}>
                  <button
                    type="button"
                    aria-pressed={selected}
                    onClick={() =>
                      onSelect({ chunkId: match.chunk_id, pageNumber: match.page_number, box: match.bounding_box })
                    }
                    className={cn('block w-full px-2 py-3 text-left', selected ? 'bg-accent-soft' : 'hover:bg-raised/60')}
                  >
                    <span className="flex items-center gap-2">
                      <ChunkTypeChip type={match.type} />
                      <span className="font-mono text-[0.6875rem] text-ink-muted">p{match.page_number}</span>
                      <span className="min-w-0 truncate text-xs text-ink-muted">{match.section_path.join(' › ')}</span>
                    </span>
                    <span className="mt-1.5 line-clamp-6 text-[0.8125rem] leading-relaxed text-ink wrap-anywhere">
                      <Highlighted text={match.text} terms={match.matched_terms} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </>
      ) : null}
    </div>
  );
}

function Highlighted({ text, terms }: { text: string; terms: string[] }) {
  const words = new Set(terms.map((term) => stem(term.toLowerCase())));
  return text.split(/([\p{L}\p{N}]+)/u).map((part, index) =>
    part && words.has(stem(part.toLowerCase())) ? (
      <mark key={index} className="rounded-sm bg-lime/40 text-inherit">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

/** Passages with their location, ready to paste into a prompt. */
function toMarkdown(matches: SplitMatch[]): string {
  return matches
    .map((match) => `[p${match.page_number}] ${match.section_path.join(' > ')}\n${match.text}`.trim())
    .join('\n\n');
}
