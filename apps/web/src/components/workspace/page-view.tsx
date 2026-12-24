'use client';

import { useEffect, useRef, useState } from 'react';
import type { BoundingBox, DocumentChunk, PageInfo } from '@shade/shared';
import { CHUNK_COLOURS, CHUNK_LABELS } from '@/components/ui/badge';
import { documents } from '@/lib/endpoints';

/** A place in the document. Every panel points at the page through one of these. */
export interface Selection {
  chunkId: string;
  pageNumber: number;
  box: BoundingBox;
}

export function selectionOf(chunk: DocumentChunk): Selection {
  return { chunkId: chunk.chunk_id, pageNumber: chunk.page_number, box: chunk.bounding_box };
}

/** One page image with its detected blocks drawn over it. Boxes are fractions of the page. */
export function PageView({
  documentId,
  page,
  chunks,
  selection,
  onSelect,
  showBlocks,
}: {
  documentId: string;
  page: PageInfo;
  /** Blocks on this page only. */
  chunks: DocumentChunk[];
  selection: Selection | null;
  onSelect: (selection: Selection) => void;
  showBlocks: boolean;
}) {
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const selectedRef = useRef<HTMLDivElement>(null);
  const image = page.image;
  const selected = selection?.pageNumber === page.page_number ? selection : null;
  const selectedChunk = selected ? chunks.find((chunk) => chunk.chunk_id === selected.chunkId) : undefined;

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected?.chunkId, selected?.pageNumber]);

  return (
    <div
      className="relative w-full overflow-hidden rounded-md bg-paper shadow-[0_1px_2px_#161c1114,0_10px_28px_-14px_#161c1147]"
      style={{ aspectRatio: `${page.width} / ${page.height}` }}
    >
      {image && image !== failedImage ? (
        // The API serves these behind the session cookie, so next/image cannot fetch them.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={image}
          src={documents.pageImageUrl(documentId, image)}
          alt={`Page ${page.page_number}`}
          onError={() => setFailedImage(image)}
          className="absolute inset-0 size-full"
        />
      ) : (
        <p className="absolute inset-x-0 bottom-3 text-center text-xs text-ink-muted">
          No page image. Blocks are shown in place.
        </p>
      )}

      {/* The block list is the keyboard route to these, so they stay out of the tab order. */}
      {showBlocks
        ? chunks.map((chunk) => (
            <button
              key={chunk.chunk_id}
              type="button"
              tabIndex={-1}
              onClick={() => onSelect(selectionOf(chunk))}
              title={CHUNK_LABELS[chunk.type]}
              aria-label={`${CHUNK_LABELS[chunk.type]}: ${chunk.text.slice(0, 80)}`}
              className="absolute rounded-[2px] border opacity-70 transition-opacity duration-100 hover:opacity-100"
              style={{
                ...place(chunk.bounding_box),
                borderColor: CHUNK_COLOURS[chunk.type],
                background: `color-mix(in srgb, ${CHUNK_COLOURS[chunk.type]} 9%, transparent)`,
              }}
            />
          ))
        : null}

      {selectedChunk?.table?.cells.map((cell) =>
        cell.bounding_box ? (
          <div
            key={`${cell.row}-${cell.col}`}
            className="pointer-events-none absolute border border-accent/40"
            style={place(cell.bounding_box)}
          />
        ) : null,
      )}
      {selected ? (
        <div
          ref={selectedRef}
          className="pointer-events-none absolute z-10 scroll-m-16 rounded-[3px] border-2 border-accent-deep bg-lime/30"
          style={place(selected.box)}
        />
      ) : null}
    </div>
  );
}

function place(box: BoundingBox): React.CSSProperties {
  return {
    left: `${box.x * 100}%`,
    top: `${box.y * 100}%`,
    width: `${box.width * 100}%`,
    height: `${box.height * 100}%`,
  };
}
