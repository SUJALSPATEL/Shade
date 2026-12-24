import { httpStatusForErrorCode, type ApiErrorCode } from '@shade/shared';
import { extractInputSchema, schemaFieldSchema } from '@shade/shared/contracts';
import { createGenerator } from 'ts-json-schema-generator';
import { z } from 'zod';
import { OPERATIONS_BY_ID, type Operation } from './operations.js';

/**
 * Builds the OpenAPI document. Runs at development time only (`npm run openapi`);
 * the server reads the finished `openapi.json`.
 *
 * Requests come from the zod schemas the API validates with, and responses from
 * the TypeScript types the routes return.
 */

type Json = Record<string, unknown>;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

function requestSchemas(): Json {
  const registry = z.registry<{ id: string }>();
  registry.add(schemaFieldSchema, { id: 'SchemaFieldInput' });
  registry.add(extractInputSchema, { id: 'ExtractInput' });
  for (const { body } of Object.values(OPERATIONS_BY_ID)) {
    if (body && !registry.has(body[1])) registry.add(body[1], { id: body[0] });
  }
  const { schemas } = z.toJSONSchema(registry, { io: 'input', uri: (id) => ref(id).$ref });
  return Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, withoutIds(schema as Json)]));
}

function withoutIds({ $schema: _schema, $id: _id, ...schema }: Json): Json {
  return schema;
}

function responseSchemas(sourceFile: string, tsconfig: string): { byOperation: Record<string, Json>; schemas: Json } {
  const { definitions = {} } = createGenerator({
    path: sourceFile, tsconfig, type: 'ApiResponses', topRef: true, jsDoc: 'extended', skipTypeCheck: true, additionalProperties: true,
    encodeRefs: false,
  }).createSchema('ApiResponses');
  // `ListResponse<Project>` is not a legal component name.
  const rename = (name: string) => name.replace(/^ListResponse<(.+)>$/, '$1List').replace(/[^A-Za-z0-9._-]+/g, '_');
  const text = JSON.stringify(definitions).replace(/"#\/definitions\/([^"]+)"/g, (_match, name: string) => `"${ref(rename(name)).$ref}"`);
  const { ApiResponses, ...schemas } = JSON.parse(text) as Record<string, Json>;
  return {
    byOperation: ApiResponses!.properties as Record<string, Json>,
    schemas: Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [rename(name), schema])),
  };
}

function parameters(operation: Operation): Json[] {
  const path = [...operation.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    name, in: 'path', required: true, schema: { type: 'string' },
  }));
  if (!operation.query) return path;
  const { properties = {}, required = [] } = z.toJSONSchema(operation.query, { io: 'input' });
  const query = Object.entries(properties).map(([name, schema]) => ({ name, in: 'query', required: required.includes(name), schema }));
  return [...path, ...query];
}

export function buildOpenApi(options: { responsesFile: string; tsconfig: string }): Json {
  const requests = requestSchemas();
  const responses = responseSchemas(options.responsesFile, options.tsconfig);
  const clash = Object.keys(requests).filter((name) => name in responses.schemas);
  if (clash.length) throw new Error(`Schema names used twice: ${clash.join(', ')}`);

  const paths: Record<string, Json> = {};
  for (const [operationId, operation] of Object.entries(OPERATIONS_BY_ID)) {
    const json = responses.byOperation[operationId];
    const content = {
      ...(json ? { 'application/json': { schema: json } } : {}),
      ...Object.fromEntries((operation.media ?? []).map((type) => [type, { schema: { type: 'string' } }])),
    };
    const codes = new Map<number, ApiErrorCode[]>();
    const possible: ApiErrorCode[] = [
      ...(operation.body || operation.query ? (['VALIDATION_ERROR'] as const) : []),
      ...(operation.public ? [] : (['UNAUTHENTICATED', 'RATE_LIMITED'] as const)),
      ...(operation.errors ?? []),
    ];
    for (const code of possible) codes.set(httpStatusForErrorCode(code), [...(codes.get(httpStatusForErrorCode(code)) ?? []), code]);

    (paths[operation.path] ??= {})[operation.method] = {
      operationId, tags: [operation.tag], summary: operation.summary,
      ...(operation.description ? { description: operation.description } : {}),
      ...(operation.public ? { security: [] } : {}),
      parameters: parameters(operation),
      ...(operation.body ? { requestBody: { required: true, content: { 'application/json': { schema: ref(operation.body[0]) } } } } : {}),
      responses: {
        [operation.status ?? 200]: { description: 'Success', ...(Object.keys(content).length ? { content } : {}) },
        ...Object.fromEntries(
          [...codes].map(([status, names]) => [
            status, { description: names.join(' or '), content: { 'application/json': { schema: responses.byOperation.error } } },
          ]),
        ),
      },
    };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Shade API', version: '1.0.0',
      description: 'Turn PDFs into Markdown, structured JSON and extracted values, each linked to its place on the page.',
    },
    servers: [{ url: '/' }],
    security: [{ apiKey: [] }],
    paths,
    components: {
      securitySchemes: { apiKey: { type: 'http', scheme: 'bearer', description: 'An API key from the Developers page.' } },
      schemas: { ...responses.schemas, ...requests },
    },
  };
}
