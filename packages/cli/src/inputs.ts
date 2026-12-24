import { unzipSync } from 'fflate';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import type { FileInput } from '../../sdk/src/index.js';

/** A PDF to process. `open` is called just before its upload, so memory holds only what is in flight. */
export interface Source {
  /** Where it came from, for messages. */
  label: string;
  /** Safe relative path without extension; decides the output folder. */
  name: string;
  open(): Promise<FileInput>;
}

export class UsageError extends Error {}

const LIMITS = { archiveBytes: 500e6, entries: 1_000, entryBytes: 200e6, totalBytes: 2e9 };
const isPdf = (name: string) => name.toLowerCase().endsWith('.pdf');

/** Expands files, folders and ZIP archives into the PDFs they hold. */
export async function collect(paths: string[]): Promise<Source[]> {
  const sources: Source[] = [];
  for (const path of paths) {
    const info = await stat(path).catch(() => null);
    if (!info) throw new UsageError(`No such file or folder: ${path}`);
    if (info.isDirectory()) sources.push(...(await fromFolder(path)));
    else if (path.toLowerCase().endsWith('.zip')) sources.push(...(await fromZip(path, info.size)));
    else if (isPdf(path)) sources.push({ label: path, name: safeName(basename(path)), open: async () => path });
    else throw new UsageError(`${path} is not a PDF, a ZIP or a folder.`);
  }
  if (!sources.length) throw new UsageError('No PDF files found.');
  return uniqueNames(sources);
}

async function fromFolder(folder: string): Promise<Source[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && isPdf(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((path) => ({ label: path, name: safeName(relative(folder, path)), open: async () => path }));
}

/**
 * Entry names and sizes in an archive are claims by whoever made it. Names are
 * only used through `safeName`, sizes are capped before anything is unpacked,
 * and the unpacker never writes more than the size it was given.
 */
async function fromZip(path: string, size: number): Promise<Source[]> {
  if (size > LIMITS.archiveBytes) throw new UsageError(`${path} is larger than ${LIMITS.archiveBytes / 1e6} MB. Unpack it and pass the folder.`);
  const archive = await readFile(path);
  const found: Array<{ name: string; index: number; size: number }> = [];
  let index = 0;
  const invalid = () => new UsageError(`${path} is not a readable ZIP archive.`);
  try {
    unzipSync(archive, {
      filter: (entry) => {
        const at = index++;
        if (isPdf(entry.name) && !entry.name.split(/[\\/]/).some((part) => part === '__MACOSX' || part.startsWith('._'))) {
          found.push({ name: entry.name, index: at, size: entry.originalSize });
        }
        return false;
      },
    });
  } catch {
    throw invalid();
  }
  if (found.length > LIMITS.entries) throw new UsageError(`${path} holds ${found.length} PDFs; the limit is ${LIMITS.entries}.`);
  const large = found.find((entry) => entry.size > LIMITS.entryBytes);
  if (large) throw new UsageError(`${large.name} in ${path} unpacks to more than ${LIMITS.entryBytes / 1e6} MB.`);
  if (found.reduce((sum, entry) => sum + entry.size, 0) > LIMITS.totalBytes) {
    throw new UsageError(`${path} unpacks to more than ${LIMITS.totalBytes / 1e9} GB.`);
  }
  return found.map((entry) => ({
    label: `${path}/${entry.name}`,
    name: safeName(entry.name),
    open: async () => {
      let at = 0;
      const [data] = Object.values(unzipSync(archive, { filter: () => at++ === entry.index }));
      if (!data) throw invalid();
      return { data, filename: entry.name.split(/[\\/]/).pop()! };
    },
  }));
}

/** A relative path that stays inside the output folder on every system. */
export function safeName(name: string): string {
  const parts = name
    .replace(/\.pdf$/i, '')
    .split(/[\\/]+/)
    .map((part) =>
      part
        // oxlint-disable-next-line no-control-regex -- control characters are what this removes
        .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
        .replace(/^[. ]+|[. ]+$/g, '')
        .slice(0, 120)
        .replace(/^(con|prn|aux|nul|com\d|lpt\d)(?=$|\.)/i, '_$1'),
    )
    .filter(Boolean);
  return parts.join('/') || 'document';
}

function uniqueNames(sources: Source[]): Source[] {
  const taken = new Set<string>();
  return sources.map((source) => {
    let name = source.name;
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${source.name}-${n}`;
    taken.add(name.toLowerCase());
    return { ...source, name };
  });
}
