# Architecture

```
browser ─┐
CLI, SDK ├─▶ API (Node) ──▶ PostgreSQL   accounts, documents, jobs, activity
MCP     ─┘     │  ▲   └───▶ file storage uploads and results (disk or S3)
               ▼  │              ▲
             Redis│reports       │
               ▼  │              │
             worker (Python) ────┘ ──▶ model provider (Extract, Classify)
```

- **Web app**: Next.js. Never processes documents. Calls the same API as everyone else.
- **API**: owns accounts, permissions, quotas, jobs and results. Uploads stream to storage and are never held in memory.
- **Worker**: owns processing. It has no database credentials; it gets one job at a time and reports back.
- **PostgreSQL** is the record of what exists and what state it is in. It never holds file contents.
- **Redis** only wakes workers and shares rate limits. If it loses everything, the API sends the jobs again.

The drawing shows the setup with a worker that runs all the time. In the [hosted setup](DEPLOY_MODAL_RAILWAY.md) the API starts one Modal function per job instead (`QUEUE_DRIVER=modal`). There is no Redis and no timer: Modal calls the API's maintenance endpoint when a retry is due, and every hour. The worker program, the job rules and the reports are the same.

## Life of a document

1. `POST /api/uploads/presign` reserves an upload and returns a signed URL, valid for 15 minutes.
2. The client sends the file there: to the API when storage is a local disk, or straight to the bucket.
3. `POST /api/documents` checks the stored file (size and signature, not the claimed type) and queues the first job.
4. A worker claims the job, parses the file, stores the results and reports them.
5. The API records the results and deletes the upload. Extract, Split and Classify use the stored parse, so the file is not needed again.

## Jobs

```
QUEUED ──claim──▶ PROCESSING ──▶ COMPLETED
  ▲                   │
  └── retry, backoff ─┴──▶ FAILED        cancel ▶ CANCELLED
```

- Every report names its attempt, and the API changes a job only if that attempt still owns it. A late or repeated report does nothing.
- A claimed job has a lease (60 s) that heartbeats renew. If a worker dies, the lease runs out and the job is retried.
- Failures that may pass are tried up to three times in all, with growing, jittered delays (about 5 s, then 20 s). Others, such as a damaged file, fail at once with a message for the reader.
- On SIGTERM a worker finishes what it can within 8 seconds and hands back the rest, which start again at once. This does not count as a failed attempt.
- Starting the same operation with the same input while it is active returns the existing job.
- Messages the worker cannot read go to `<queue>:rejected`.
- Any number of API instances can run the scheduler, because rows are locked while handled.

## The parsed document

The worker writes one `document.json`: an ordered list of blocks. Each has a stable id, type, page, box (0 to 1 from the top left), its heading, and its character range in the Markdown. Everything else is derived from it: Markdown in four profiles, sections, search, extraction evidence and the overlays in the web app. An id or box therefore means the same thing everywhere. Confidence is given only for OCR text, where the recogniser reports it, and is null elsewhere.

How the engine works, page by page:

1. Read characters, rules, images and form fields with pdfplumber. If a page has no usable text, render it and run OCR.
2. Set aside running headers, footers and page numbers by repetition across pages.
3. Find tables: from drawn lines, from the horizontal rules typeset papers use, or from alignment.
4. Order the rest by recursively splitting the page into columns.
5. Decide headings from the document's own type sizes and numbering, then build sections.

## Extraction

The model must quote the passage behind each value. The worker then checks that evidence against the exact parsed text sent to the model. Values can be `verified`, `inferred` or `unverified`; a value may be an interpretation, and verification correctness depends on the semantic grounding checks. A missing value stays null. The answer is also validated against the schema. Text from a document is passed as data, and instructions in it cannot change what is stored: only schema fields with evidence are kept.

## Contracts

`packages/shared` defines types and request validation once. The API validates with it, the web app and TypeScript SDK import its types, and `openapi.json` is generated from it. Tests fail when a route is undocumented or the file is stale. The worker mirrors the job messages in Python (`models.py`, `ir.py`) by hand. A missing or mistyped field is rejected on either side; an unknown one is ignored.

## Security

- Every query for a document, job or file includes its owner. Someone else's id answers 404, never 403.
- API keys and session tokens are stored as hashes. Keys cannot manage keys. Passwords use scrypt.
- Upload tickets can create one document. S3 presigned URLs may be replayed until expiry; the API binds the validated source digest to the document and the worker rejects later byte changes. The API key is never sent to a storage URL.
- Files from uploads are served with a policy that blocks scripts.
- The worker authenticates with a shared token. The API refuses to start in production with development secrets.
- Logs hold ids, sizes and timings, not document text, credentials or query strings.
