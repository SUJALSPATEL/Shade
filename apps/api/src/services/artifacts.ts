import { RETRIEVER_NAME, splitDocument } from '@shade/shared';
import type { Artifact, MarkdownProfile, ParseResult, SplitResult } from '@shade/shared';
import { findJobArtifact } from '../db/repositories/artifacts.js';
import { findDocumentRow, type DocumentOwner, type DocumentRow } from '../db/repositories/documents.js';
import { errors } from '../http/errors.js';
import { ObjectNotFoundError, getStorage } from '../storage/index.js';

/**
 * Parsed documents by storage key. Safe to cache without expiry: a key belongs
 * to one job and is never rewritten once that job completed. Bounded by the size
 * of the JSON, since one long document can outweigh a hundred short ones.
 */
const cache = new Map<string, { result: ParseResult; bytes: number }>();
const CACHE_BYTES = 64 * 1024 * 1024;

export async function readParseResult(key: string): Promise<ParseResult> {
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached.result;
  }
  const buffer = await readObject(key);
  const result = JSON.parse(buffer.toString('utf8')) as ParseResult;
  if (buffer.length <= CACHE_BYTES / 4) {
    cache.set(key, { result, bytes: buffer.length });
    let total = [...cache.values()].reduce((sum, entry) => sum + entry.bytes, 0);
    for (const [oldest, entry] of cache) {
      if (total <= CACHE_BYTES) break;
      cache.delete(oldest);
      total -= entry.bytes;
    }
  }
  return result;
}

export async function readObject(key: string): Promise<Buffer> {
  try {
    return await getStorage().get(key);
  } catch (error) {
    throw errors.storage(
      error instanceof ObjectNotFoundError ? 'This result is no longer in storage.' : 'Could not read this result from storage.',
      error,
    );
  }
}

/** The owned document and the job holding its current parse. */
async function requireParsed(documentId: string, owner: DocumentOwner): Promise<{ document: DocumentRow; jobId: string }> {
  const document = await findDocumentRow(documentId, owner);
  if (!document) throw errors.notFound('Document');
  if (!document.parse_job_id) throw errors.artifactNotReady('This document has not been parsed yet.');
  return { document, jobId: document.parse_job_id };
}

async function requireArtifact(jobId: string, type: Artifact['type'], label: string): Promise<Artifact> {
  const artifact = await findJobArtifact(jobId, type, label);
  if (!artifact) throw errors.notFound('Artifact');
  return artifact;
}

export async function getParse(documentId: string, owner: DocumentOwner): Promise<{ document: DocumentRow; parse: ParseResult }> {
  const { document, jobId } = await requireParsed(documentId, owner);
  const artifact = await requireArtifact(jobId, 'JSON', 'document');
  return { document, parse: await readParseResult(artifact.storageKey) };
}

export async function getMarkdown(documentId: string, owner: DocumentOwner, profile: MarkdownProfile = 'standard') {
  const { document, jobId } = await requireParsed(documentId, owner);
  const artifact = await requireArtifact(jobId, 'MARKDOWN', profile);
  const body = await readObject(artifact.storageKey);
  return {
    documentId,
    filename: document.filename,
    profile,
    markdown: body.toString('utf8'),
    bytes: body.length,
    generatedAt: artifact.createdAt,
  };
}

/** A section and everything beneath it, cut from the standard Markdown. */
export async function getSection(documentId: string, owner: DocumentOwner, sectionId: string) {
  const { parse } = await getParse(documentId, owner);
  const section = parse.sections.find((candidate) => candidate.section_id === sectionId);
  if (!section) throw errors.notFound('Section');
  const { markdown } = await getMarkdown(documentId, owner);
  // Offsets count code points, as Python does; JavaScript strings count UTF-16 units.
  const text =
    section.markdown_start === null || section.markdown_end === null
      ? ''
      : Array.from(markdown).slice(section.markdown_start, section.markdown_end).join('');
  return { documentId, section, markdown: text };
}

/** Streams a figure, a page image or the JSON file of the current parse. */
export async function openArtifact(documentId: string, owner: DocumentOwner, type: Artifact['type'], label: string) {
  const { document, jobId } = await requireParsed(documentId, owner);
  const artifact = await requireArtifact(jobId, type, label);
  try {
    return { document, artifact, object: await getStorage().getStream(artifact.storageKey) };
  } catch (error) {
    throw errors.storage('Could not read this file from storage.', error);
  }
}

/** The uploaded file, while it still exists. */
export async function openSource(documentId: string, owner: DocumentOwner) {
  const document = await findDocumentRow(documentId, owner);
  if (!document) throw errors.notFound('Document');
  if (document.source_deleted_at) throw errors.sourceExpired();
  try {
    return { document, object: await getStorage().getStream(document.storage_key) };
  } catch (error) {
    throw errors.storage('The uploaded file could not be read from storage.', error);
  }
}


export function buildSplitResult(parse: ParseResult, query: string, limit: number): SplitResult {
  return { query, matches: splitDocument(parse.chunks, query, limit), retriever: RETRIEVER_NAME, createdAt: new Date().toISOString() };
}
