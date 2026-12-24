import type { DocumentChunk, SplitMatch } from './document.js';

/**
 * Finds the passages of one document that match a plain-language description.
 *
 * BM25 over blocks, with two additions that matter inside a single document: a
 * block also scores for the headings above it, and blocks that cover more of the
 * query rank above blocks that repeat one word of it. It is lexical: it finds
 * what the document says, not synonyms of it. `npm run bench:split` measures it.
 */

export const RETRIEVER_NAME = 'bm25-sections-v1';

const K1 = 1.2;
const B = 0.6;
/** How much a word in a heading counts for the blocks beneath it. */
const HEADING_WEIGHT = 0.5;

const STOP_WORDS = new Set(
  ('a about all an and any are as at be been but by can could did do does each find for from get give had has have ' +
    'how i if in into is it its list me my of on or our section sections part parts please show some tell that the ' +
    'their them there these they this those to us was we were what when where which who whom whose why will with ' +
    'would you your').split(' '),
);

const SEARCHABLE = new Set(['paragraph', 'list', 'table', 'figure', 'caption', 'footnote', 'form_field']);

/** Conflates common English endings, so "terminating" finds "termination". */
export function stem(word: string): string {
  if (word.length < 4 || /\d/.test(word)) return word;
  let out = word;
  if (out.endsWith('ies') && out.length > 4) out = `${out.slice(0, -3)}y`;
  else if (/(?:s|x|z|ch|sh)es$/.test(out)) out = out.slice(0, -2);
  else if (out.endsWith('s') && !/(?:ss|us|is)$/.test(out)) out = out.slice(0, -1);
  for (const ending of ['ations', 'ation', 'ating', 'ated', 'ate', 'ments', 'ment', 'ings', 'ing', 'ions', 'ion', 'ed', 'er', 'ly', 'al']) {
    if (out.endsWith(ending) && out.length - ending.length >= 4) {
      out = out.slice(0, -ending.length);
      break;
    }
  }
  if (out.endsWith('e') && out.length > 4) out = out.slice(0, -1);
  if (out.endsWith('y') && out.length > 4) out = `${out.slice(0, -1)}i`;
  return out;
}

function words(text: string): string[] {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function searchableText(chunk: DocumentChunk): string {
  if (chunk.form) {
    return [chunk.form.label ?? chunk.form.name.replace(/[_.]/g, ' '), chunk.form.value].filter(Boolean).join(' ');
  }
  return chunk.text;
}

export function splitDocument(chunks: DocumentChunk[], query: string, limit: number): SplitMatch[] {
  const wanted = new Map<string, string>();
  const queryWords = words(query);
  const meaningful = queryWords.filter((word) => !STOP_WORDS.has(word));
  // A query of stop words only ("who are we") still deserves a literal search.
  for (const word of meaningful.length > 0 ? meaningful : queryWords) {
    if (!wanted.has(stem(word))) wanted.set(stem(word), word);
  }
  if (wanted.size === 0) return [];

  const byId = new Map(chunks.map((chunk) => [chunk.chunk_id, chunk]));
  const pathOf = (chunk: DocumentChunk): string[] => {
    const path: string[] = [];
    const seen = new Set<string>();
    for (let id = chunk.parent_id; id && !seen.has(id); id = byId.get(id)?.parent_id ?? null) {
      seen.add(id);
      const heading = byId.get(id);
      if (heading) path.unshift(heading.text);
    }
    return path;
  };

  const entries = chunks
    .filter((chunk) => SEARCHABLE.has(chunk.type) && searchableText(chunk).trim())
    .map((chunk) => {
      const own = words(searchableText(chunk)).map(stem);
      const path = pathOf(chunk);
      const counts = new Map<string, number>();
      for (const term of own) if (wanted.has(term)) counts.set(term, (counts.get(term) ?? 0) + 1);
      return { chunk, path, counts, headings: new Set(path.flatMap(words).map(stem)), length: own.length };
    });
  if (entries.length === 0) return [];

  const average = entries.reduce((sum, entry) => sum + entry.length, 0) / entries.length;
  const weights = new Map<string, number>();
  for (const term of wanted.keys()) {
    const containing = entries.filter((entry) => entry.counts.has(term) || entry.headings.has(term)).length;
    weights.set(term, Math.log(1 + (entries.length - containing + 0.5) / (containing + 0.5)));
  }
  const total = [...weights.values()].reduce((sum, weight) => sum + weight, 0);

  const matches: Array<SplitMatch & { order: number }> = [];
  for (const { chunk, path, counts, headings, length } of entries) {
    let score = 0;
    let covered = 0;
    const matched: string[] = [];
    for (const [term, original] of wanted) {
      const count = counts.get(term) ?? 0;
      const inHeading = headings.has(term);
      if (count === 0 && !inHeading) continue;
      const weight = weights.get(term) ?? 0;
      const frequency = (count * (K1 + 1)) / (count + K1 * (1 - B + (B * length) / average));
      score += weight * (frequency + (inHeading ? HEADING_WEIGHT : 0));
      covered += weight * (count > 0 ? 1 : HEADING_WEIGHT);
      matched.push(original);
    }
    if (matched.length === 0) continue;
    matches.push({
      chunk_id: chunk.chunk_id,
      type: chunk.type,
      page_number: chunk.page_number,
      text: searchableText(chunk),
      bounding_box: chunk.bounding_box,
      score: Math.round(score * (0.3 + (0.7 * covered) / total) * 1000) / 1000,
      matched_terms: matched,
      section_path: path,
      order: chunk.reading_order,
    });
  }
  return matches
    .sort((a, b) => b.score - a.score || a.page_number - b.page_number || a.order - b.order)
    .slice(0, limit)
    .map(({ order: _order, ...match }) => match);
}
