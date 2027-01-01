# Shade

Shade turns PDFs into Markdown, structured JSON and extracted values, and links every piece to its place on the page. It has a web app, an HTTP API, TypeScript and Python SDKs, a command line and an MCP server for agents.

| Operation | What it does | Needs a language model |
| --- | --- | --- |
| Parse | Headings, paragraphs, lists, tables, figures, form fields and footnotes in reading order, each with a page and box. OCR for scanned pages. | No |
| Extract | Fills a schema you give. Each value is checked against a passage quoted from the document. | Yes |
| Split | Finds the passages that match a description. | No |
| Classify | Picks one of your classes, with the passage that supports it. | Yes |

Input is PDF, up to 50 MB and 1,000 pages by default. Password-protected files, Office documents and images are not supported yet. [docs/PROJECT_STATE.md](docs/PROJECT_STATE.md) lists what works and what does not.

## Try it with Docker

```sh
docker compose --profile app up -d --build
```

Open http://localhost:3000. The first build takes a few minutes. To check the installation: `npm install && npm run smoke`.

## Develop

Needs Node 22 or later, Python 3.12 and Docker.

```sh
cp .env.example .env
npm install
docker compose up -d                 # PostgreSQL and Redis
npm run db:migrate

cd services/worker
python -m venv .venv
. .venv/bin/activate                 # Windows: .venv\Scripts\activate
pip install -r requirements-dev.txt
cd ../..
```

Then run the two halves in separate terminals:

```sh
npm run dev                          # web on :3000, API on :4000
npm run dev:worker                   # with the virtual environment active
```

`npm run db:seed` adds a demo account. Without Redis, set `QUEUE_DRIVER=inline` and the API starts the worker once per job.

### Turn on Extract and Classify

Set a provider, its input and output prices, and both daily spending limits in `.env` (the `LLM_` and `MODEL_` settings), then restart the API and the worker. Until then both operations are refused with a message that says so. A free local model still needs a nominal price above zero.

```sh
# with LLM_PROVIDER=anthropic in .env
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

Deployed workers take a key, in `LLM_API_KEY`. The default model is `claude-opus-5-6`, which requires 30-day data retention; under zero data retention set `LLM_MODEL=claude-opus-5-5`. Requests are billed by Anthropic. `LLM_PROVIDER=openai-compatible` works with any server that has that API, including local ones.

## Use it from code

Create a key on the Developers page, then:

```sh
npm run build:packages
export SHADE_BASE_URL=http://localhost:4000 SHADE_API_KEY=shade_...
npx shade parse documents.zip --output ./context
```

- [Command line and MCP server](packages/cli/README.md)
- [TypeScript SDK](packages/sdk/README.md)
- [Python SDK](sdks/python/README.md)
- OpenAPI: `GET /api/openapi.json`, or [apps/api/openapi.json](apps/api/openapi.json)

None of these packages is published yet. The npm package named `shade` is unrelated.

## Checks

```sh
npm run lint && npm run typecheck
TEST_DATABASE_URL=postgres://shade:shade@localhost:5432/shade_test npm test
npm run worker:test                  # in the virtual environment
npm run bench:parse                  # accuracy of the parse engine
npm run bench:split                  # accuracy of Split
npm run test:modal                   # the hosted setup, with stand-ins for Modal and the bucket
```

The API tests and `test:modal` need a disposable database: create `shade_test`, then run `npm run db:migrate` with `DATABASE_URL` pointing at it.

## Layout

```
apps/web            Next.js app
apps/api            Fastify API: accounts, uploads, jobs, results
services/worker     Python worker: parsing, OCR, extraction
packages/shared     Types and validation shared by the web app, API and SDK
packages/sdk        TypeScript SDK
packages/cli        shade command and MCP server
sdks/python         Python SDK
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md) and [decisions](docs/decisions)
- [Deploy on Vercel, Railway, Modal and Neon](docs/DEPLOY_MODAL_RAILWAY.md), or [elsewhere](docs/DEPLOYMENT.md)
- [Production readiness](docs/PRODUCTION_READINESS.md)
- [Quality benchmarks](docs/QUALITY_BENCHMARKS.md)
- [Comparison with LandingAI ADE](docs/FEATURE_PARITY.md) and [roadmap](docs/ENGINEERING_ROADMAP.md)
