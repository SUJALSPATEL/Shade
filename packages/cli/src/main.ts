import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { JobFailedError, Shade, ShadeError, type ExtractSchema, type MarkdownProfile, type WaitOptions } from '../../sdk/src/index.js';
import { UsageError, collect } from './inputs.js';
import { serveMcp } from './mcp.js';
import { parseCommand } from './parse.js';

const HELP = `Usage: shade <command> [options]

  parse <pdf|folder|zip>...           Print Markdown, or save it with --output
      -o, --output <folder>           One folder per document, plus index.md
      -p, --profile <name>            standard (default), agent, compact or full
          --json                      The full result as JSON (with --output: as well)
      -c, --concurrency <n>           Documents at a time (default 3)
  extract <pdf|document id>           Read values into JSON
      -s, --schema <file>             JSON Schema, or a Shade field list
          --evidence                  Include the source of each value
  split <pdf|document id> <query>     Find the passages that match a description
      -n, --limit <n>                 Most passages to return (default 8)
          --json                      Include positions and scores
  classify <pdf|document id>          Decide which class a document belongs to
      --class <name[: description]>   Repeat for each class
  mcp                                 Serve documents to an agent over stdio

      --delete                        Delete the document from Shade afterwards
      --api-key <key>                 Default: SHADE_API_KEY
      --base-url <url>                Default: SHADE_BASE_URL, then http://localhost:4000
`;

const PROFILES: readonly string[] = ['standard', 'agent', 'compact', 'full'] satisfies MarkdownProfile[];
const log = (line: string): void => void process.stderr.write(`${line}\n`);
const print = (value: unknown): void => void process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

async function run(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: {
        output: { type: 'string', short: 'o' }, profile: { type: 'string', short: 'p', default: 'standard' }, json: { type: 'boolean', default: false },
        concurrency: { type: 'string', short: 'c', default: '3' }, schema: { type: 'string', short: 's' }, evidence: { type: 'boolean', default: false },
        limit: { type: 'string', short: 'n', default: '8' }, class: { type: 'string', multiple: true, default: [] }, delete: { type: 'boolean', default: false },
        'api-key': { type: 'string' }, 'base-url': { type: 'string' }, help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals: [command, ...args] } = parsed;
  if (values.help || !command) {
    process.stdout.write(HELP);
    return values.help ? 0 : 2;
  }
  const shade = new Shade({
    ...(values['api-key'] ? { apiKey: values['api-key'] } : {}), ...(values['base-url'] ? { baseUrl: values['base-url'] } : {}),
  });
  const integer = (name: 'limit' | 'concurrency', max: number): number => {
    const value = Number(values[name]);
    if (!Number.isInteger(value) || value < 1 || value > max) throw new UsageError(`--${name} must be between 1 and ${max}.`);
    return value;
  };
  const wait: WaitOptions = {};

  switch (command) {
    case 'parse': {
      if (!args.length) throw new UsageError('Name at least one PDF, folder or ZIP.');
      if (!PROFILES.includes(values.profile)) throw new UsageError(`--profile must be one of: ${PROFILES.join(', ')}.`);
      return parseCommand(shade, {
        paths: args, profile: values.profile as MarkdownProfile, json: values.json, concurrency: integer('concurrency', 16),
        deleteAfter: values.delete, ...(values.output ? { output: values.output } : {}),
      }, log);
    }
    case 'extract': {
      if (!values.schema) throw new UsageError('Pass --schema <file>.');
      const { documentId, result } = await shade.extract(await target(args[0]), await readSchema(values.schema), wait);
      print(values.evidence ? result : result.data);
      result.warnings.forEach((warning) => log(`warning: ${warning}`));
      return finish(shade, documentId, values.delete);
    }
    case 'classify': {
      const classes = values.class.map((text) => {
        const [name, ...description] = text.split(':');
        return { name: name!.trim(), ...(description.length ? { description: description.join(':').trim() } : {}) };
      });
      if (classes.length < 2) throw new UsageError('Pass --class at least twice.');
      const { documentId, result } = await shade.classify(await target(args[0]), classes, wait);
      print({ label: result.label, status: result.status, evidence: result.evidence?.sourceText ?? null, page: result.evidence?.pageNumber ?? null });
      result.warnings.forEach((warning) => log(`warning: ${warning}`));
      return finish(shade, documentId, values.delete);
    }
    case 'split': {
      const query = args.slice(1).join(' ');
      if (!query) throw new UsageError('Say what to find: shade split report.pdf "termination clause".');
      const limit = integer('limit', 25);
      const input = await target(args[0]);
      const documentId = typeof input === 'object' && 'documentId' in input ? input.documentId : (await shade.parse(input)).documentId;
      const { matches } = await shade.search(documentId, query, { limit });
      if (values.json) print(matches);
      else process.stdout.write(matches.map((match) => `[p${match.page_number}] ${match.section_path.join(' > ')}\n${match.text}\n`).join('\n'));
      if (!matches.length) log('No passage matches.');
      return finish(shade, documentId, values.delete);
    }
    case 'mcp':
      await serveMcp(shade);
      return 0;
    default:
      throw new UsageError(`Unknown command "${command}".`);
  }
}

async function finish(shade: Shade, documentId: string, remove: boolean): Promise<number> {
  if (remove) await shade.documents.delete(documentId);
  else log(`document: ${documentId}`);
  return 0;
}

async function target(value: string | undefined) {
  if (!value) throw new UsageError('Name a PDF or a document id.');
  if (/^doc_[a-z0-9]{8,}$/.test(value)) return { documentId: value };
  const sources = await collect([value]);
  if (sources.length > 1) throw new UsageError('This command takes one PDF at a time.');
  return sources[0]!.open();
}

async function readSchema(path: string): Promise<ExtractSchema> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new UsageError(`Could not read ${path}: ${(error as Error).message}`);
  }
  if (Array.isArray(value)) return { fields: value };
  const schema = value as Record<string, unknown>;
  const named = typeof schema.title === 'string' ? { schemaName: schema.title } : {};
  return Array.isArray(schema.fields) ? { fields: schema.fields, ...named } : { jsonSchema: schema, ...named };
}

function explain(error: unknown): string {
  if (error instanceof ShadeError) {
    if (error.code === 'UNAUTHENTICATED') return 'Set SHADE_API_KEY to a key from the Developers page.';
    return `${error.message}${error.requestId ? `\n  request ${error.requestId}` : ''}`;
  }
  if (error instanceof JobFailedError) return `${error.message}${error.job.error ? ` (${error.job.error.code})` : ''}`;
  return error instanceof Error ? error.message : String(error);
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  log(`shade: ${explain(error)}`);
  if (error instanceof UsageError) log('Run "shade --help" for usage.');
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
