import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildOpenApi } from '../src/openapi/build.js';

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const saved = JSON.parse(readFileSync(file('../openapi.json'), 'utf8'));

/** Not callable with an API key, or not part of the API: see `operations.ts`. */
const UNDOCUMENTED = [/^\S+ \/api\/auth\//, /^\S+ \/api\/keys/, /^PUT \/api\/uploads\/direct\//, /^GET \/api\/health\/live$/, /^GET \/api\/openapi\.json$/];

test('openapi.json is up to date', () => {
  const built = buildOpenApi({ responsesFile: file('../src/openapi/responses.ts'), tsconfig: file('../tsconfig.json') });
  assert.deepEqual(saved, JSON.parse(JSON.stringify(built)), 'Run "npm run openapi -w @shade/api".');
});

test('every public route is documented, and nothing else', () => {
  const routes = readdirSync(file('../src/routes'))
    .filter((name) => name !== 'internal.ts')
    .flatMap((name) => [...readFileSync(file(`../src/routes/${name}`), 'utf8').matchAll(/app\.(get|post|put|patch|delete)(?:<.*>)?\(\s*'([^']+)'/g)])
    .map(([, method, path]) => `${method!.toUpperCase()} ${path!.replace(/:(\w+)/g, '{$1}')}`)
    .filter((route) => !UNDOCUMENTED.some((pattern) => pattern.test(route)));
  const documented = Object.entries(saved.paths as Record<string, object>).flatMap(([path, methods]) =>
    Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
  );
  assert.deepEqual(documented.sort(), routes.sort());
});

test('every reference resolves', () => {
  const names = new Set(Object.keys(saved.components.schemas));
  const refs = [...JSON.stringify(saved).matchAll(/"\$ref":"([^"]+)"/g)].map(([, ref]) => ref!);
  assert.ok(refs.length > 50);
  for (const ref of refs) assert.ok(names.has(ref.replace('#/components/schemas/', '')), ref);
});
