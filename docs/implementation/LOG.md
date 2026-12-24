# Implementation log

Short notes for whoever continues. Newest last.

| Milestone | What changed | Commits |
| --- | --- | --- |
| 0 Audit | Findings in [PROJECT_STATE](../PROJECT_STATE.md#what-the-audit-found) | |
| 1 Repairs | Storage code back under version control; sign-up claims anonymous work | `2548b19`, `5c482d8` |
| 3, 4, 5 Engine | Block model, parser, OCR, Markdown profiles, benchmark corpus | `63408ba` |
| 2, 6, 7 Runtime | Leases, extraction with evidence, providers, Split, sections, Classify | `72a1738`, `746db37`, `dbfb89f` |
| 8 Web | Workspace on real results | `33e6011` to `ca1434d` |
| 9 Developers | OpenAPI, SDKs, command line, MCP | `87fd009` to `47d181c` |
| 10 Hardening | Table fix, Split benchmark, linters, containers, CI, docs | `711cf72` onwards |

## Good to know

- The API runs from TypeScript source through `tsx`, also in its container. There is no build step for it.
- After changing a route or shared type, run `npm run openapi`. A test fails if you forget.
- `packages/shared` and the worker's `models.py` and `ir.py` describe the same messages. Change both in one commit.
- Bump `ENGINE_VERSION` when parse output changes, and add a before and after row to the benchmarks.
- On Windows, a second Redis inside WSL can take over `localhost:6379`. If jobs stay queued, check which server answers.
- Engine and OCR tests need the packages in `requirements-dev.txt`; API tests need `TEST_DATABASE_URL`.
