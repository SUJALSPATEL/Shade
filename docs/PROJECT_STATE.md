# Project state

As of 25 December 2026, branch `feat/shade-production-revival`.

## Works

Checked end to end against a real database, queue, worker and browser.

- Accounts, sessions, API keys, projects, history. A first document without an account, which moves into it on sign-up.
- Upload to local disk or S3-compatible storage, validation, deletion after processing.
- Jobs: retries, leases, cancel, manual retry, recovery after a crash or lost queue, clean shutdown.
- Parse for digital, scanned and mixed PDFs. Markdown in four profiles, JSON, blocks, sections, page images, figures.
- Split search.
- Web app: workspace, schema and class editors, documents, developer and settings pages, desktop and phone.
- OpenAPI, TypeScript and Python SDKs, command line with ZIP input, MCP server.
- Containers, started and tested together in CI.

## Works, but not proven

- **Extract and Classify.** Complete, with evidence checks, but only ever run against stand-in models. No provider key was available.
- **Anthropic refusal fallback.** Requests ask Anthropic to fall back to another model when a safety classifier declines (`fallbacks: "default"`). Untested live.
- **S3.** Tested against a local S3-compatible server, not against a hosted bucket.
- **Modal, Railway and Vercel.** The [hosted setup](DEPLOY_MODAL_RAILWAY.md) is tested with stand-ins for Modal and the bucket. It has not been deployed.

## Known defects and limits

- Split does not find synonyms or paraphrases ([figures](QUALITY_BENCHMARKS.md#split)).
- Labels inside vector figures, and bold names standing alone, can become headings. Formulas become flat text.
- OCR takes seconds per page. Handwriting is not supported, and other scripts are untested.
- If a document is deleted while its job runs, the worker can still write files that nothing refers to until its next report. A bucket lifecycle rule covers uploads only, not these.
- API keys have no scopes: each can do anything its account can do with documents.

## Missing

Password-protected PDFs, images, Office files, separating a file into documents, email verification and password reset, teams, billing, webhooks, metrics.

## What the audit found

The repository began as a polished interface over a mock engine. These were the main defects, all fixed:

| Area | Defect |
| --- | --- |
| Repository | `.gitignore` excluded the storage code, so a fresh clone could not run |
| Accounts | Signing up or in after an anonymous upload failed with a server error |
| Jobs | No retries or recovery; a crashed worker left jobs running for ever; newest job first |
| Processing | Every operation returned fixture data |
| Storage | S3 was a stub; the API and worker resolved local paths differently and could not see each other's files |
| Results | A missing result could be answered with a different file of the same document |
| Uploads | Held in memory whole; one ticket could create many documents |
| Security | No rate limits; any client could set its own address; the worker token travelled through Redis |
| Web | Marketing promised confidence scores and formats that did not exist; uploads to S3 went to the wrong host |
| Quality | No API tests, CI, containers or documentation; 9 vulnerable dependencies |
