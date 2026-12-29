import type { ChunkType } from './constants.js';
import type { EntityId, IsoDateTime, SchemaField } from './types.js';

/**
 * The parsed document, exactly as the worker writes it to `document.json`.
 *
 * Mirrors `services/worker/shade_worker/ir.py`; snake_case inside, because the
 * file is a product artifact people consume as well as a wire format. The
 * Markdown profiles, sections, search and extraction evidence all derive from
 * these blocks, so an id or a box means the same thing everywhere.
 */

export const DOCUMENT_SCHEMA_VERSION = 2;

/** Normalised to the page: 0–1 from the top-left corner. */
export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TextLine {
  text: string;
  bounding_box: BoundingBox;
  confidence: number | null;
}

export interface TableCell {
  row: number;
  col: number;
  row_span: number;
  col_span: number;
  text: string;
  bounding_box: BoundingBox | null;
}

export interface TableData {
  rows: number;
  cols: number;
  header_rows: number;
  /** `ruled` cells follow drawn lines; `aligned` ones are inferred from text alignment. */
  method: 'ruled' | 'aligned';
  cells: TableCell[];
}

export interface FormFieldData {
  name: string;
  label: string | null;
  value: string | null;
  field_type: string;
  checked: boolean | null;
}

/** One block of the document, in reading order. */
export interface DocumentChunk {
  chunk_id: string;
  type: ChunkType;
  text: string;
  page_number: number;
  bounding_box: BoundingBox;
  reading_order: number;
  /** The heading this block sits under. */
  parent_id: string | null;
  /** Recognition confidence for scanned text. Null for text read from the file. */
  confidence: number | null;
  heading_level: number | null;
  /** Shared by the parts of a table that continues across pages. */
  group_id: string | null;
  repeated_header_rows: number;
  lines: TextLine[];
  items: string[] | null;
  ordered: boolean | null;
  table: TableData | null;
  form: FormFieldData | null;
  links: Array<{ text: string; url: string }> | null;
  asset: string | null;
  /** Code-point offsets into the standard Markdown. Null when left out of it. */
  markdown_start: number | null;
  markdown_end: number | null;
}

export interface PageInfo {
  page_number: number;
  width: number;
  height: number;
  kind: 'digital' | 'scanned' | 'empty';
  image: string | null;
}

export interface DocumentSection {
  section_id: string;
  title: string;
  level: number;
  parent_id: string | null;
  page_start: number;
  page_end: number;
  chunk_ids: string[];
  markdown_start: number | null;
  markdown_end: number | null;
}

export interface ParseResult {
  schemaVersion: number;
  document: {
    id: EntityId;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    pageCount: number;
    title: string | null;
    author: string | null;
  };
  pages: PageInfo[];
  chunks: DocumentChunk[];
  sections: DocumentSection[];
  assets: Array<{
    name: string;
    mimeType: string;
    pageNumber: number;
    width: number;
    height: number;
    caption: string | null;
  }>;
  warnings: ParseWarning[];
  metadata: { engine: string; version: string; durationMs: number; processedAt: IsoDateTime };
}

export interface ParseWarning {
  code: string;
  message: string;
  page_number: number | null;
  source_text?: string | null;
  /** PDF-point coordinates: x0, top, x1, bottom. May extend beyond the page. */
  source_bounds?: [number, number, number, number] | null;
}

/* ── Extraction and classification ───────────────────────────────────────── */

/**
 * `verified`   the quoted passage is in the document and shows the value.
 * `inferred`   the passage is there, but the value interprets it ("thirty" → 30).
 * `unverified` the passage is not in the document, so the value is withheld.
 * `missing`    the document does not state one.
 */
export type ExtractionStatus = 'verified' | 'inferred' | 'unverified' | 'missing';

export interface Evidence {
  chunkId: string;
  pageNumber: number;
  boundingBox: BoundingBox;
  sourceText: string;
}

export interface ExtractedField {
  /** Address inside `data`, for example `parties[0].name`. */
  path: string;
  type: string;
  status: ExtractionStatus;
  value: unknown;
  evidence: Evidence | null;
  /** Different values the document also states. */
  alternatives: unknown[];
  required: boolean;
}

export interface ModelUsage {
  provider: string;
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

export interface ExtractResult {
  schemaVersion: number;
  schemaName: string;
  data: Record<string, unknown>;
  fields: ExtractedField[];
  warnings: string[];
  usage: ModelUsage;
  createdAt: IsoDateTime;
}

export interface ClassDefinition {
  name: string;
  description?: string | null;
}

export interface ClassifyResult {
  schemaVersion: number;
  /** Null when no class fits or the model's evidence was not in the document. */
  label: string | null;
  status: ExtractionStatus;
  evidence: Evidence | null;
  alternatives: unknown[];
  classes: ClassDefinition[];
  warnings: string[];
  usage: ModelUsage;
  createdAt: IsoDateTime;
}

/* ── Split ───────────────────────────────────────────────────────────────── */

export interface SplitMatch {
  chunk_id: string;
  type: ChunkType;
  page_number: number;
  text: string;
  bounding_box: BoundingBox;
  /** Ranking score. Comparable within one query only; not a probability. */
  score: number;
  /** Words of the query found in this passage or its headings. */
  matched_terms: string[];
  /** Headings above the passage, outermost first. */
  section_path: string[];
}

export interface SplitResult {
  query: string;
  matches: SplitMatch[];
  retriever: string;
  createdAt: IsoDateTime;
}

export type JobResult = ParseResult | ExtractResult | SplitResult | ClassifyResult;

export interface ExtractionRequest {
  schemaName: string;
  fields: SchemaField[];
}
