import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildOpenApi } from '../src/openapi/build.js';

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const document = buildOpenApi({ responsesFile: file('../src/openapi/responses.ts'), tsconfig: file('../tsconfig.json') });
writeFileSync(file('../openapi.json'), `${JSON.stringify(document, null, 2)}\n`);
console.log(`openapi.json: ${Object.keys(document.paths as object).length} paths`);
