'use client';

import { useMemo, useState } from 'react';
import {
  MARKDOWN_PROFILES,
  formatBytes,
  stripExtension,
  type DocumentChunk,
  type DocumentSection,
  type MarkdownProfile,
  type ParseWarning,
} from '@shade/shared';
import { CopyButton, DownloadButton } from '@/components/ui/copy-button';
import { Select } from '@/components/ui/input';
import { SkeletonLines } from '@/components/ui/skeleton';
import { EmptyState, ErrorState } from '@/components/ui/states';
import { Tabs } from '@/components/ui/tabs';
import { cn } from '@/lib/cn';
import { documents } from '@/lib/endpoints';
import { useResource } from '@/lib/hooks/use-resource';
import { ChunkList } from './chunk-list';
import { LinkedMarkdown } from './linked-markdown';
import { selectionOf, type Selection } from './page-view';

type ParseTab = 'blocks' | 'markdown' | 'outline' | 'json';

interface PanelProps {
  documentId: string;
  filename: string;
  chunks: DocumentChunk[];
  warnings: ParseWarning[];
  activePage: number;
  selection: Selection | null;
  onSelect: (selection: Selection) => void;
}

/** What parsing produced: blocks, Markdown, outline and the raw JSON. */
export function ParsePanel(props: PanelProps) {
  const [tab, setTab] = useState<ParseTab>('markdown');
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="overflow-x-auto border-b border-line px-3 py-2">
        <Tabs
          aria-label="Parse output"
          size="sm"
          value={tab}
          onValueChange={setTab}
          items={[
            { value: 'markdown', label: 'Markdown' },
            { value: 'blocks', label: 'Blocks', count: props.chunks.length },
            { value: 'outline', label: 'Outline' },
            { value: 'json', label: 'JSON' },
          ]}
        />
      </div>
      {props.warnings.length > 0 ? (
        <div role="status" aria-label="Parse warnings" className="space-y-1 border-b border-warning/30 bg-warning/5 px-4 py-3 text-sm text-warning">
          {props.warnings.map((warning, index) => (
            <p key={`${warning.code}-${warning.page_number ?? 'document'}-${index}`}>
              {warning.page_number ? `Page ${warning.page_number}: ` : ''}{warning.message}
            </p>
          ))}
        </div>
      ) : null}
      {props.chunks.length === 0 && props.warnings.length === 0 ? (
        <div role="status" className="border-b border-line bg-raised px-4 py-3 text-sm text-ink-muted">
          No extractable text was found in this PDF. It may contain scanned pages with OCR disabled or pages without readable content.
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto">
        {tab === 'markdown' ? <MarkdownTab {...props} /> : null}
        {tab === 'blocks' ? <ChunkList {...props} /> : null}
        {tab === 'outline' ? <OutlineTab {...props} /> : null}
        {tab === 'json' ? <JsonTab {...props} /> : null}
      </div>
    </div>
  );
}

const PROFILE_LABELS: Record<MarkdownProfile, string> = {
  standard: 'Standard',
  agent: 'For agents',
  compact: 'Compact',
  full: 'Everything',
};

const PROFILE_HINTS: Record<MarkdownProfile, string> = {
  standard: '',
  agent: 'Short [p4] page markers, unpadded tables and figures as text.',
  compact: 'No page markers, tables as tab-separated rows. The fewest tokens.',
  full: 'Includes running headers, footers and page numbers.',
};

function MarkdownTab({ documentId, filename, chunks, selection, onSelect }: PanelProps) {
  const [profile, setProfile] = useState<MarkdownProfile>('standard');
  const [view, setView] = useState<'rendered' | 'source'>('rendered');
  const markdown = useResource(`markdown:${documentId}:${profile}`, (signal) =>
    documents.markdown(documentId, profile, signal),
  );
  // Block positions refer to the standard text. The rest are written for models, so show them as they are.
  const rendered = profile === 'standard' && view === 'rendered';

  return (
    <>
      <Toolbar>
        <Select
          aria-label="Markdown profile"
          value={profile}
          onChange={(event) => setProfile(event.target.value as MarkdownProfile)}
          className="h-8 text-[0.8125rem]"
        >
          {MARKDOWN_PROFILES.map((value) => (
            <option key={value} value={value}>
              {PROFILE_LABELS[value]}
            </option>
          ))}
        </Select>
        {profile === 'standard' ? (
          <Select
            aria-label="Markdown view"
            value={view}
            onChange={(event) => setView(event.target.value as 'rendered' | 'source')}
            className="h-8 text-[0.8125rem]"
          >
            <option value="rendered">Rendered</option>
            <option value="source">Source</option>
          </Select>
        ) : null}
        {markdown.data ? (
          <div className="ml-auto flex items-center gap-1">
            <CopyButton value={markdown.data.markdown} variant="ghost" />
            <DownloadButton
              value={markdown.data.markdown}
              filename={`${stripExtension(filename)}${profile === 'standard' ? '' : `.${profile}`}.md`}
              mimeType="text/markdown;charset=utf-8"
              variant="ghost"
            />
          </div>
        ) : null}
      </Toolbar>
      <Loaded resource={markdown}>
        {(data) =>
          rendered ? (
            <div className="px-6 py-4">
              <LinkedMarkdown
                markdown={data.markdown}
                chunks={chunks}
                selection={selection}
                onSelect={onSelect}
                resolveAsset={(src) => documents.assetUrl(documentId, src.replace(/^\.?\/?assets\//, ''))}
              />
            </div>
          ) : (
            <>
              {PROFILE_HINTS[profile] ? (
                <p className="px-4 pt-3 text-xs text-ink-muted">
                  {PROFILE_HINTS[profile]} {formatBytes(data.bytes)}.
                </p>
              ) : null}
              <Source text={data.markdown} />
            </>
          )
        }
      </Loaded>
    </>
  );
}

function OutlineTab({ documentId, chunks, selection, onSelect }: PanelProps) {
  const sections = useResource(`sections:${documentId}`, (signal) => documents.sections(documentId, signal));
  const byId = useMemo(() => new Map(chunks.map((chunk) => [chunk.chunk_id, chunk])), [chunks]);

  return (
    <Loaded resource={sections}>
      {({ sections: list }) => {
        if (list.length === 0) {
          return <EmptyState title="No headings found" description="This document reads as one continuous section." />;
        }
        const top = Math.min(...list.map((section) => section.level));
        return (
          <ul className="py-2">
            {list.map((section) => (
              <OutlineRow
                key={section.section_id}
                section={section}
                documentId={documentId}
                depth={section.level - top}
                selected={selection !== null && section.chunk_ids.includes(selection.chunkId)}
                onOpen={() => {
                  const first = byId.get(section.chunk_ids[0] ?? '');
                  if (first) onSelect(selectionOf(first));
                }}
              />
            ))}
          </ul>
        );
      }}
    </Loaded>
  );
}

function OutlineRow({
  documentId,
  section,
  depth,
  selected,
  onOpen,
}: {
  documentId: string;
  section: DocumentSection;
  depth: number;
  selected: boolean;
  onOpen: () => void;
}) {
  const pages =
    section.page_start === section.page_end ? `p${section.page_start}` : `p${section.page_start}–${section.page_end}`;
  return (
    <li className={cn('group flex items-center gap-2 pr-3', selected ? 'bg-accent-soft' : 'hover:bg-raised/60')}>
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-baseline gap-3 py-2 text-left"
        style={{ paddingLeft: `${1 + depth * 1.125}rem` }}
      >
        <span className={cn('truncate text-[0.8125rem] text-ink', depth === 0 && 'font-medium')}>{section.title}</span>
        <span className="ml-auto shrink-0 font-mono text-[0.6875rem] tabular-nums text-ink-muted">{pages}</span>
      </button>
      <CopyButton
        value={async () => (await documents.section(documentId, section.section_id)).markdown}
        label="Copy"
        variant="ghost"
      />
    </li>
  );
}

/** Enough to read; larger documents are for downloading. */
const JSON_PREVIEW_CHARS = 150_000;

function JsonTab({ documentId, filename, chunks, selection }: PanelProps) {
  const [scope, setScope] = useState<'block' | 'document'>('document');
  const json = useResource(`json:${documentId}`, async (signal) => {
    const text = await documents.json(documentId, signal);
    return JSON.stringify(JSON.parse(text), null, 2);
  });
  const block = chunks.find((chunk) => chunk.chunk_id === selection?.chunkId);
  const blockText = block ? JSON.stringify(block, null, 2) : null;
  const text = scope === 'block' ? blockText : json.data;

  return (
    <>
      <Toolbar>
        <Select
          aria-label="Which JSON"
          value={scope}
          onChange={(event) => setScope(event.target.value as 'block' | 'document')}
          className="h-8 text-[0.8125rem]"
        >
          <option value="document">Whole document</option>
          <option value="block">Selected block</option>
        </Select>
        {text ? (
          <div className="ml-auto flex items-center gap-1">
            <CopyButton value={text} variant="ghost" />
            <DownloadButton
              value={text}
              filename={`${stripExtension(filename)}${scope === 'block' && block ? `.${block.chunk_id}` : ''}.json`}
              mimeType="application/json"
              variant="ghost"
            />
          </div>
        ) : null}
      </Toolbar>
      {scope === 'block' ? (
        blockText ? (
          <Source text={blockText} />
        ) : (
          <EmptyState title="No block selected" description="Select a block on the page to see its JSON." />
        )
      ) : (
        <Loaded resource={json}>
          {(full) => (
            <>
              {full.length > JSON_PREVIEW_CHARS ? (
                <p className="px-4 pt-3 text-xs text-ink-muted">
                  Showing the first {formatBytes(JSON_PREVIEW_CHARS)} of {formatBytes(full.length)}. Copy and Download
                  include all of it.
                </p>
              ) : null}
              <Source text={full.slice(0, JSON_PREVIEW_CHARS)} />
            </>
          )}
        </Loaded>
      )}
    </>
  );
}

function Toolbar({ children }: { children: React.ReactNode }) {
  return (
    <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-line bg-surface px-4 py-2">
      {children}
    </div>
  );
}

function Source({ text }: { text: string }) {
  return (
    <pre className="px-4 py-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-ink wrap-anywhere">{text}</pre>
  );
}

function Loaded<T>({
  resource,
  children,
}: {
  resource: { data: T | null; error: unknown; reload: () => void };
  children: (data: T) => React.ReactNode;
}) {
  if (resource.data !== null) return children(resource.data);
  if (resource.error) return <ErrorState error={resource.error} onRetry={resource.reload} compact />;
  return (
    <div className="p-5">
      <SkeletonLines lines={10} />
    </div>
  );
}
