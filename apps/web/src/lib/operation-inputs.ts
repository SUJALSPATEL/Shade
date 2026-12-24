import type { ClassDefinition, Operation, SchemaField } from '@shade/shared';
import {
  classifyInputSchema,
  extractInputSchema,
  splitInputSchema,
  type OperationInputs,
} from '@shade/shared/contracts';

/** Everything the forms collect. Only the part `operation` needs is sent. */
export interface OperationDraft {
  extractImages: boolean;
  keepFurniture: boolean;
  schemaName: string;
  fields: SchemaField[];
  query: string;
  classes: ClassDefinition[];
}

export const EMPTY_FIELD: SchemaField = { name: '', type: 'string', required: false };

export const INITIAL_DRAFT: OperationDraft = {
  extractImages: true,
  keepFurniture: false,
  schemaName: 'invoice',
  fields: [
    { name: 'invoice_number', type: 'string', required: true },
    { name: 'total_amount', type: 'number', required: true },
    { name: 'due_date', type: 'date', required: false },
  ],
  query: '',
  classes: [
    { name: 'invoice', description: 'A request for payment' },
    { name: 'contract', description: 'An agreement between parties' },
    { name: 'report', description: '' },
  ],
};

/** Drops rows and descriptions left blank, at every level. */
export function cleanFields(fields: SchemaField[]): SchemaField[] {
  return fields
    .filter((field) => field.name.trim())
    .map(({ name, type, description, required, options, fields: children }) => ({
      name: name.trim(),
      type,
      required: Boolean(required),
      ...(description?.trim() ? { description: description.trim() } : {}),
      ...(type === 'enum' ? { options: options ?? [] } : {}),
      ...(type === 'object' || type === 'array<object>' ? { fields: cleanFields(children ?? []) } : {}),
    }));
}

/**
 * Builds the request for `operation`, or says what still has to be filled in.
 *
 * Uses the API's own rules, so a mistake is caught before a file is uploaded.
 */
export function buildInputs(
  operation: Operation,
  draft: OperationDraft,
): { inputs: OperationInputs; problem: null } | { inputs: null; problem: string } {
  if (operation === 'PARSE') {
    const { extractImages, keepFurniture } = draft;
    return { inputs: { parseInput: { extractImages, keepFurniture } }, problem: null };
  }
  if (operation === 'EXTRACT') {
    const parsed = extractInputSchema.safeParse({
      schemaName: draft.schemaName.trim() || undefined,
      fields: cleanFields(draft.fields),
    });
    return parsed.success
      ? { inputs: { extractInput: parsed.data }, problem: null }
      : { inputs: null, problem: describe(parsed.error.issues, draft) };
  }
  if (operation === 'SPLIT') {
    const parsed = splitInputSchema.safeParse({ query: draft.query });
    return parsed.success
      ? { inputs: { splitInput: parsed.data }, problem: null }
      : { inputs: null, problem: 'Describe what to find, in at least three characters.' };
  }
  const parsed = classifyInputSchema.safeParse({
    classes: draft.classes
      .filter((entry) => entry.name.trim())
      .map((entry) => ({ name: entry.name.trim(), description: entry.description?.trim() || null })),
  });
  return parsed.success
    ? { inputs: { classifyInput: parsed.data }, problem: null }
    : { inputs: null, problem: parsed.error.issues[0]?.message ?? 'Check the classes.' };
}

/** Names the field a problem is about: `parties.name: Use letters…`. */
function describe(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>, draft: OperationDraft): string {
  const issue = issues[0];
  if (!issue) return 'Check the schema.';
  let level: SchemaField[] | undefined = cleanFields(draft.fields);
  const names: string[] = [];
  for (const part of issue.path) {
    if (typeof part !== 'number') continue;
    const field: SchemaField | undefined = level?.[part];
    if (!field) break;
    names.push(field.name);
    level = field.fields;
  }
  return names.length ? `${names.join('.')}: ${issue.message}` : issue.message;
}
