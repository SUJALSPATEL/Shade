import type { SchemaField } from './types.js';

/** Raised with a path the caller can act on. */
export class JsonSchemaError extends Error {}

type Node = Record<string, unknown>;

/** Definitions a `$ref` can name, and how many fields have been read so far. */
interface Context {
  root: Node;
  fields: number;
}

const MAX_FIELDS = 128;

/**
 * Reads the subset of JSON Schema that extraction supports: objects, arrays of
 * objects or scalars, strings, numbers, integers, booleans, string enums and
 * `format: "date"`, with local `$ref`s as Pydantic and Zod write them. A
 * nullable type is simply an optional field here, since any value may be absent
 * from a document. Anything else is an error, not ignored.
 */
export function fieldsFromJsonSchema(schema: unknown): SchemaField[] {
  if (!isNode(schema) || !isNode(schema.properties)) {
    throw new JsonSchemaError('The schema must be an object with "properties".');
  }
  return readProperties(schema, '', 0, { root: schema, fields: 0 });
}

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Replaces a reference with what it names. Keywords beside it, such as a description, win. */
function resolve(node: Node, path: string, context: Context): Node {
  let current = node;
  for (let hops = 0; ; hops += 1) {
    if (Array.isArray(current.allOf) && current.allOf.length === 1 && isNode(current.allOf[0])) {
      const { allOf, ...rest } = current;
      current = { ...(allOf as Node[])[0], ...rest };
    }
    if (!('$ref' in current)) return current;
    const { $ref, ...rest } = current;
    const [, group, name] = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(String($ref)) ?? [];
    const definitions = group ? context.root[group] : undefined;
    const target = name && isNode(definitions) && Object.hasOwn(definitions, name) ? definitions[name] : undefined;
    if (!isNode(target) || hops > 10) {
      throw new JsonSchemaError(`${path}: "$ref" must name an entry in this schema's "$defs".`);
    }
    current = { ...target, ...rest };
  }
}

function readProperties(schema: Node, path: string, depth: number, context: Context): SchemaField[] {
  if (depth > 5) throw new JsonSchemaError(`${path}: nesting is limited to 5 levels.`);
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const entries = Object.entries(isNode(schema.properties) ? schema.properties : {});
  if (entries.length === 0) throw new JsonSchemaError(`${path || 'The schema'} has no properties.`);
  context.fields += entries.length;
  // Checked while reading: a few references can stand for a great many fields.
  if (context.fields > MAX_FIELDS) throw new JsonSchemaError(`Use at most ${MAX_FIELDS} fields.`);
  return entries.map(([name, value]) => ({
    ...readNode(value, path ? `${path}.${name}` : name, depth, context),
    name,
    ...(required.has(name) ? { required: true } : {}),
  }));
}

function readNode(raw: unknown, path: string, depth: number, context: Context): Omit<SchemaField, 'name'> {
  if (!isNode(raw)) throw new JsonSchemaError(`${path}: expected a schema object.`);
  const value = resolve(raw, path, context);
  for (const keyword of ['oneOf', 'allOf', 'not']) {
    if (keyword in value) throw new JsonSchemaError(`${path}: "${keyword}" is not supported.`);
  }
  let node = value;
  if (Array.isArray(node.anyOf)) {
    const real = node.anyOf.filter((option) => !(isNode(option) && option.type === 'null'));
    if (real.length !== 1 || !isNode(real[0])) {
      throw new JsonSchemaError(`${path}: "anyOf" is only supported for "a type or null".`);
    }
    const { anyOf: _anyOf, ...rest } = node;
    node = { ...resolve(real[0], path, context), ...rest };
  }
  const types = (Array.isArray(node.type) ? node.type : [node.type]).filter((type) => type !== 'null');
  const type = types.length === 1 ? types[0] : Array.isArray(node.enum) ? 'string' : undefined;
  const description = typeof node.description === 'string' ? { description: node.description.slice(0, 500) } : {};

  if (Array.isArray(node.enum)) {
    const options = node.enum.filter((option) => option !== null);
    if (options.length === 0 || options.some((option) => typeof option !== 'string')) {
      throw new JsonSchemaError(`${path}: only string enums are supported.`);
    }
    return { type: 'enum', options: options as string[], ...description };
  }
  switch (type) {
    case 'string':
      return { type: node.format === 'date' ? 'date' : 'string', ...description };
    case 'number':
    case 'integer':
    case 'boolean':
      return { type, ...description };
    case 'object':
      return { type: 'object', fields: readProperties(node, path, depth + 1, context), ...description };
    case 'array': {
      const item = readNode(node.items, `${path}[]`, depth, context);
      if (item.type === 'object') return { type: 'array<object>', fields: item.fields, ...description };
      if (item.type === 'string') return { type: 'array<string>', ...description };
      if (item.type === 'number' || item.type === 'integer') return { type: 'array<number>', ...description };
      throw new JsonSchemaError(`${path}: arrays of ${item.type} are not supported.`);
    }
    default:
      throw new JsonSchemaError(`${path}: a single "type" is required.`);
  }
}
