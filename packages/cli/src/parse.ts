import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { MarkdownProfile, ParseResult, Shade } from '../../sdk/src/index.js';
import { UsageError, collect, type Source } from './inputs.js';

export interface ParseCommand {
  paths: string[];
  output?: string;
  profile: MarkdownProfile;
  json: boolean;
  concurrency: number;
  deleteAfter: boolean;
}

interface Written {
  source: Source;
  title: string;
  pages: number;
}

/** Returns the process exit code: one failed document does not stop the others. */
export async function parseCommand(shade: Shade, command: ParseCommand, log: (line: string) => void): Promise<number> {
  const sources = await collect(command.paths);
  if (!command.output) {
    if (sources.length > 1) throw new UsageError(`Found ${sources.length} PDFs. Pass --output <folder> to save them.`);
    const { documentId, result } = await shade.parse(await sources[0]!.open(), { extractImages: false });
    const text = command.json ? JSON.stringify(result, null, 2) : await shade.documents.markdown(documentId, command.profile);
    process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
    result.warnings.forEach((warning) => log(`warning: ${warning}`));
    if (command.deleteAfter) await shade.documents.delete(documentId);
    else log(`document: ${documentId}`);
    return 0;
  }

  const output = command.output;
  const written = new Map<Source, Written>();
  let failed = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(command.concurrency, sources.length) }, async () => {
      for (let source = sources[next++]; source; source = sources[next++]) {
        try {
          const result = await parseTo(shade, source, output, command);
          written.set(source, { source, title: result.document.title ?? basename(source.name), pages: result.document.pageCount });
          log(`parsed  ${source.label} (${result.document.pageCount} pages)`);
          result.warnings.forEach((warning) => log(`        ${warning}`));
        } catch (error) {
          failed += 1;
          log(`failed  ${source.label}: ${(error as Error).message}`);
        }
      }
    }),
  );
  if (written.size) {
    await mkdir(output, { recursive: true });
    await writeFile(join(output, 'index.md'), index(sources.flatMap((source) => written.get(source) ?? [])));
  }
  log(`${written.size} parsed, ${failed} failed`);
  return failed ? 1 : 0;
}

async function parseTo(shade: Shade, source: Source, output: string, command: ParseCommand): Promise<ParseResult> {
  const { documentId, result } = await shade.parse(await source.open());
  const folder = join(output, source.name);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'document.md'), await shade.documents.markdown(documentId, command.profile));
  if (command.json) await writeFile(join(folder, 'document.json'), JSON.stringify(result, null, 2));
  if (result.assets.length) await mkdir(join(folder, 'assets'), { recursive: true });
  for (const { name } of result.assets) {
    // The server names these, but a file name from elsewhere never picks its own folder.
    await writeFile(join(folder, 'assets', basename(name)), await shade.documents.asset(documentId, name));
  }
  if (command.deleteAfter) await shade.documents.delete(documentId);
  return result;
}

function index(documents: Written[]): string {
  const lines = documents.map(({ source, title, pages }) => {
    const text = title.replace(/\s+/g, ' ').replace(/[[\]\\]/g, '\\$&');
    return `- [${text}](${encodeURI(`${source.name}/document.md`)}), ${pages} ${pages === 1 ? 'page' : 'pages'}`;
  });
  return `# Documents\n\n${lines.join('\n')}\n`;
}
