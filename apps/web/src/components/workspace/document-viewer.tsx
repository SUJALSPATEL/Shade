'use client';

import { useEffect, useMemo, useState } from 'react';
import type { DocumentChunk, PageInfo } from '@shade/shared';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';
import { PageView, type Selection } from './page-view';

const ZOOM_LEVELS = [0.5, 0.75, 1, 1.5, 2, 3] as const;

/** The source side of the workspace: one page at a time, with blocks over it. */
export function DocumentViewer({
  documentId,
  pages,
  chunks,
  activePage,
  onPageChange,
  selection,
  onSelect,
  className,
}: {
  documentId: string;
  pages: PageInfo[];
  chunks: DocumentChunk[];
  activePage: number;
  onPageChange: (page: number) => void;
  selection: Selection | null;
  onSelect: (selection: Selection) => void;
  className?: string;
}) {
  const [showBlocks, setShowBlocks] = useState(true);
  const [zoom, setZoom] = useState(2);
  const page = pages.find((candidate) => candidate.page_number === activePage) ?? pages[0];
  const onPage = useMemo(
    () => chunks.filter((chunk) => chunk.page_number === page?.page_number),
    [chunks, page?.page_number],
  );

  if (!page) return null;
  const goTo = (target: number) => onPageChange(Math.min(Math.max(target, 1), pages.length));

  return (
    <section aria-label="Source document" className={cn('flex min-h-0 flex-col', className)}>
      <div className="flex min-h-13 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-3 py-2">
        <div className="flex items-center gap-1">
          <IconButton label="Previous page" disabled={page.page_number <= 1} onClick={() => goTo(page.page_number - 1)}>
            <path d="M10 4 6 8l4 4" />
          </IconButton>
          <PageInput value={page.page_number} count={pages.length} onCommit={goTo} />
          <IconButton
            label="Next page"
            disabled={page.page_number >= pages.length}
            onClick={() => goTo(page.page_number + 1)}
          >
            <path d="m6 4 4 4-4 4" />
          </IconButton>
        </div>

        {page.kind === 'scanned' ? <span className="text-xs text-ink-muted">Scanned page, read with OCR</span> : null}

        <div className="ml-auto flex items-center gap-1">
          <label className="mr-2 flex cursor-pointer items-center gap-2 text-xs text-ink-muted">
            <input
              type="checkbox"
              checked={showBlocks}
              onChange={(event) => setShowBlocks(event.target.checked)}
              className="size-3.5 accent-[var(--color-accent)]"
            />
            Blocks ({onPage.length})
          </label>
          <IconButton label="Zoom out" disabled={zoom === 0} onClick={() => setZoom(zoom - 1)}>
            <path d="M4 8h8" />
          </IconButton>
          <span className="w-10 text-center font-mono text-xs tabular-nums text-ink-muted">
            {Math.round((ZOOM_LEVELS[zoom] ?? 1) * 100)}%
          </span>
          <IconButton label="Zoom in" disabled={zoom === ZOOM_LEVELS.length - 1} onClick={() => setZoom(zoom + 1)}>
            <path d="M4 8h8M8 4v8" />
          </IconButton>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto bg-canvas p-4">
        <div className="mx-auto" style={{ width: `${(ZOOM_LEVELS[zoom] ?? 1) * 100}%` }}>
          <PageView
            documentId={documentId}
            page={page}
            chunks={onPage}
            selection={selection}
            onSelect={onSelect}
            showBlocks={showBlocks}
          />
        </div>
      </div>
    </section>
  );
}

function PageInput({ value, count, onCommit }: { value: number; count: number; onCommit: (page: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);

  const commit = () => {
    const page = Number.parseInt(draft, 10);
    if (Number.isNaN(page)) setDraft(String(value));
    else onCommit(page);
  };

  return (
    <span className="flex items-center gap-1.5 font-mono text-xs tabular-nums text-ink-muted">
      <input
        aria-label="Page"
        inputMode="numeric"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
        }}
        className="h-7 w-11 rounded-md border border-line bg-raised text-center text-ink focus:border-accent focus:outline-none"
      />
      / {count}
    </span>
  );
}

function IconButton({
  label,
  children,
  ...props
}: { label: string; children: React.ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <Button variant="ghost" size="sm" aria-label={label} title={label} className="px-2" {...props}>
      <svg
        className="size-4"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {children}
      </svg>
    </Button>
  );
}
