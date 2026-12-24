'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChunkType, DocumentChunk, TableData } from '@shade/shared';
import { CHUNK_LABELS, ChunkTypeChip } from '@/components/ui/badge';
import { CopyButton } from '@/components/ui/copy-button';
import { Select } from '@/components/ui/input';
import { cn } from '@/lib/cn';
import { selectionOf, type Selection } from './page-view';

/** Below this, recognised text is worth checking against the page. */
const LOW_CONFIDENCE = 0.85;

export function ChunkList({
  chunks,
  activePage,
  selection,
  onSelect,
}: {
  chunks: DocumentChunk[];
  activePage: number;
  selection: Selection | null;
  onSelect: (selection: Selection) => void;
}) {
  const [scope, setScope] = useState<'page' | 'document'>('page');
  const [type, setType] = useState<ChunkType | ''>('');
  const selectedRef = useRef<HTMLLIElement>(null);

  const types = useMemo(() => [...new Set(chunks.map((chunk) => chunk.type))], [chunks]);
  const visible = useMemo(
    () =>
      chunks.filter(
        (chunk) => (scope === 'document' || chunk.page_number === activePage) && (!type || chunk.type === type),
      ),
    [chunks, scope, type, activePage],
  );

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: 'nearest' });
  }, [selection?.chunkId, scope]);

  return (
    <div>
      <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-line bg-surface px-4 py-2">
        <Select
          aria-label="Which pages"
          value={scope}
          onChange={(event) => setScope(event.target.value as 'page' | 'document')}
          className="h-8 text-[0.8125rem]"
        >
          <option value="page">Page {activePage}</option>
          <option value="document">All pages</option>
        </Select>
        <Select
          aria-label="Block type"
          value={type}
          onChange={(event) => setType(event.target.value as ChunkType | '')}
          className="h-8 text-[0.8125rem]"
        >
          <option value="">All types</option>
          {types.map((value) => (
            <option key={value} value={value}>
              {CHUNK_LABELS[value]}
            </option>
          ))}
        </Select>
        <span className="ml-auto text-xs tabular-nums text-ink-muted">
          {visible.length} {visible.length === 1 ? 'block' : 'blocks'}
        </span>
      </div>

      {visible.length === 0 ? (
        <p className="px-5 py-10 text-center text-[0.8125rem] text-ink-muted">
          {scope === 'page' ? 'Nothing of this kind on this page.' : 'Nothing of this kind in the document.'}
        </p>
      ) : (
        <ul className="divide-y divide-line">
          {visible.map((chunk) => {
            const selected = chunk.chunk_id === selection?.chunkId;
            return (
              <li
                key={chunk.chunk_id}
                ref={selected ? selectedRef : undefined}
                // Long documents have thousands of rows; the browser skips the ones out of view.
                className={cn(
                  'scroll-mt-14 [contain-intrinsic-size:auto_5.5rem] [content-visibility:auto]',
                  selected && 'bg-accent-soft',
                )}
              >
                <button
                  type="button"
                  onClick={() => onSelect(selectionOf(chunk))}
                  aria-pressed={selected}
                  className={cn('block w-full px-4 py-3 text-left', !selected && 'hover:bg-raised/60')}
                >
                  <span className="flex items-center gap-2">
                    <ChunkTypeChip type={chunk.type} />
                    <span className="font-mono text-[0.6875rem] tabular-nums text-ink-muted">p{chunk.page_number}</span>
                    {chunk.confidence !== null ? (
                      <span
                        className={cn(
                          'ml-auto font-mono text-[0.6875rem] tabular-nums',
                          chunk.confidence < LOW_CONFIDENCE ? 'text-warning' : 'text-ink-muted',
                        )}
                      >
                        OCR {Math.round(chunk.confidence * 100)}%
                      </span>
                    ) : null}
                  </span>
                  {selected && chunk.table ? null : (
                    <span
                      className={cn(
                        'mt-1.5 block text-[0.8125rem] leading-relaxed text-ink wrap-anywhere',
                        !selected && 'line-clamp-3',
                      )}
                    >
                      {chunk.text || <span className="text-ink-muted">No text in this figure</span>}
                    </span>
                  )}
                </button>
                {selected ? <BlockDetail chunk={chunk} /> : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function BlockDetail({ chunk }: { chunk: DocumentChunk }) {
  return (
    <div className="space-y-3 px-4 pb-3">
      {chunk.table ? <TableGrid table={chunk.table} /> : null}
      <div className="flex items-center gap-3">
        <CopyButton value={chunk.text} label="Copy text" />
        <code className="truncate font-mono text-[0.6875rem] text-ink-muted">{chunk.chunk_id}</code>
      </div>
    </div>
  );
}

/** The table as recognised, with merged cells kept merged. */
function TableGrid({ table }: { table: TableData }) {
  const rows = Array.from({ length: table.rows }, (_, row) => table.cells.filter((cell) => cell.row === row));
  return (
    <div className="max-h-96 overflow-auto rounded-lg border border-line bg-surface">
      <table className="w-full border-collapse text-xs text-ink">
        <tbody>
          {rows.map((cells, row) => (
            <tr key={row}>
              {cells.map((cell) => {
                const Cell = row < table.header_rows ? 'th' : 'td';
                return (
                  <Cell
                    key={cell.col}
                    rowSpan={cell.row_span}
                    colSpan={cell.col_span}
                    className={cn(
                      'border border-line px-2 py-1 text-left align-top',
                      row < table.header_rows && 'bg-raised font-semibold',
                    )}
                  >
                    {cell.text}
                  </Cell>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
