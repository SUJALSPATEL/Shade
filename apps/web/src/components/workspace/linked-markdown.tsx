'use client';

import { useEffect, useMemo, useRef } from 'react';
import type { DocumentChunk } from '@shade/shared';
import { cn } from '@/lib/cn';
import { MarkdownView } from './markdown-view';
import { selectionOf, type Selection } from './page-view';

interface Segment {
  /** Blocks written into this stretch of Markdown. Several when a table spans pages. */
  chunks: DocumentChunk[];
  /** What sits between the previous block and this one: blank lines and page markers. */
  before: string;
  text: string;
}

/** Cuts standard Markdown at the ranges the parser recorded for each block. */
export function segmentMarkdown(markdown: string, chunks: DocumentChunk[]): Segment[] {
  // Ranges count code points; JavaScript strings count UTF-16 units.
  const points = Array.from(markdown);
  const slice =
    points.length === markdown.length
      ? (from: number, to: number) => markdown.slice(from, to)
      : (from: number, to: number) => points.slice(from, to).join('');

  const segments: Segment[] = [];
  let position = 0;
  for (const chunk of chunks) {
    const { markdown_start: start, markdown_end: end } = chunk;
    if (start === null || end === null || start < position) continue;
    const before = slice(position, start);
    const text = slice(start, end);
    const previous = segments.at(-1);
    if (previous && before === '\n') {
      previous.chunks.push(chunk);
      previous.text += before + text;
    } else {
      segments.push({ chunks: [chunk], before, text });
    }
    position = end;
  }
  return segments;
}

/** Rendered Markdown in which every block leads back to its place on the page. */
export function LinkedMarkdown({
  markdown,
  chunks,
  selection,
  onSelect,
  resolveAsset,
}: {
  markdown: string;
  chunks: DocumentChunk[];
  selection: Selection | null;
  onSelect: (selection: Selection) => void;
  resolveAsset: (src: string) => string;
}) {
  const segments = useMemo(() => segmentMarkdown(markdown, chunks), [markdown, chunks]);
  const selectedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: 'nearest' });
  }, [selection?.chunkId]);

  return (
    <div className="space-y-1">
      {segments.map((segment) => {
        const [first] = segment.chunks;
        if (!first) return null;
        const selected = segment.chunks.some((chunk) => chunk.chunk_id === selection?.chunkId);
        return (
          <div key={first.chunk_id} className="[contain-intrinsic-size:auto_4rem] [content-visibility:auto]">
            {segment.before.trim() ? <MarkdownView markdown={segment.before} className="max-w-none" /> : null}
            {/* A pointer shortcut. The Blocks tab offers the same selection as real buttons. */}
            {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
            <div
              ref={selected ? selectedRef : undefined}
              onClick={(event) => {
                // Links keep working, and selecting text to copy is not a click on the block.
                if ((event.target as HTMLElement).closest('a') || window.getSelection()?.toString()) return;
                onSelect(selectionOf(first));
              }}
              className={cn(
                '-mx-3 cursor-pointer scroll-my-16 rounded-lg px-3 py-1.5',
                selected ? 'bg-lime-soft' : 'hover:bg-raised/70',
              )}
            >
              <MarkdownView markdown={segment.text} resolveAsset={resolveAsset} className="max-w-none [&>*]:!my-0" />
            </div>
          </div>
        );
      })}
    </div>
  );
}
