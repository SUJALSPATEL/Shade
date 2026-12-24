# @shade/sdk

TypeScript client for the Shade API. Works in Node 20+ and has no dependencies.

```ts
import { Shade } from '@shade/sdk';

const shade = new Shade({ apiKey: process.env.SHADE_API_KEY, baseUrl: 'https://shade.example.com' });

const { documentId, result } = await shade.parse('report.pdf');
console.log(result.document.pageCount, await shade.documents.markdown(documentId, 'agent'));

const { matches } = await shade.search(documentId, 'termination and notice period');

const invoice = await shade.extract(
  { documentId },
  { jsonSchema: { type: 'object', properties: { total: { type: 'number' } } } },
);
invoice.result.data;   // { total: 1280.5 }, or null when the document does not confirm it
invoice.result.fields; // status, page, box and quoted passage for each value
```

- `parse`, `extract` and `classify` upload if needed, wait for the job and return its result. Pass `{ documentId }` to reuse a document.
- `apiKey` and `baseUrl` default to `SHADE_API_KEY` and `SHADE_BASE_URL`.
- `ShadeError` means the API refused the request, `JobFailedError` that the job failed (`error.job.error.code` says why), and `WaitTimeoutError` that it is still running.
- Rate limits and dropped connections are retried when repeating the request is safe.

The package is not on npm yet. Inside this repository, run `npm run build:packages`; elsewhere, install the file `npm pack -w @shade/sdk` makes.
