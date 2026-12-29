# Runtime inventory for Google Cloud Run

This inventory describes the current checkout and the production replacement target. It does not remove the local Compose worker or its Redis queue.

| Location | Current behavior | Required locally | Production need | Proposed production behavior |
| --- | --- | --- | --- | --- |
| `apps/api/src/queue/redis.ts`, `apps/api/src/queue/cloud-run.ts` | API supports Redis dispatch and Cloud Run Jobs v2 dispatch. Cloud Run uses the metadata service identity token; no Redis client is constructed in Cloud Run mode. | Redis: yes, for Compose. | Cloud Run Job dispatcher only. | `QUEUE_DRIVER=cloud-run` starts one job execution with the durable database job ID; Redis remains available for local Compose. |
| `apps/api/src/server.ts` | Redis may back distributed API rate-limit state when injected. | Optional; local memory fallback is sufficient. | Rate limits should work without Redis. | Use the configured API rate-limit store or a database-backed/shared alternative; do not make Redis a Cloud Run prerequisite. |
| `services/worker/shade_worker/queue.py` | Continuous workers block on Redis for up to `WORKER_POLL_TIMEOUT_SECONDS` and process delivered envelopes. | Yes, for local development and Compose. | No permanent polling process. | Cloud Run Job one-shot mode accepts one job ID and exits after processing. |
| `services/worker/shade_worker/runtime.py` | A job gets a callback heartbeat while processing so its database lease remains valid. | Yes. | Yes, only while a one-shot job is active. | Keep callbacks during work; stop all heartbeats when the job exits. |
| `apps/api/src/services/scheduler.ts` | A recursive `setTimeout` runs maintenance at the configured interval (5 seconds by default); housekeeping is throttled to once a minute. | Yes, for local lease recovery, redispatch and cleanup. | Disabled when `QUEUE_DRIVER=cloud-run`; idle API makes no database polling loop. | Authenticated worker-token maintenance endpoint is invoked hourly by Cloud Scheduler; errors return 503 for scheduler/task retry. |
| `apps/api/src/services/jobs.ts`, `apps/api/src/routes/internal.ts` | Retryable failures are requeued with capped exponential delay. | Yes. | Yes, with no idle API timer. | Cloud Tasks schedules maintenance at the maximum bounded retry due time. That maintenance dispatches due Cloud Run Jobs; hourly reconciliation is fallback for lost work/leases. |
| `apps/api/src/services/jobs.ts` | Expired worker leases are queried and requeued/failed by maintenance. | Yes. | Yes, for crash recovery. | Run lease recovery through the authenticated maintenance endpoint; no perpetual Neon polling. |
| `apps/api/src/services/sources.ts` | Source PDFs are removed after configured retention and after successful processing; failed deletes restore their due state for retry. | Yes. | Yes. | Keep in maintenance reconciliation and document source retention separately from durable result artifacts. |
| `apps/api/src/services/scheduler.ts` | Expired unused upload objects are deleted; failed deletions keep their ticket and quota reservation for the next pass. Expired used ticket rows are removed without deleting their document source. | Yes. | Yes. | Include in hourly authenticated maintenance. |
| `apps/api/src/auth/sessions.ts` / scheduler | Expired sessions are purged; documents owned by expired anonymous sessions are deleted first. | Yes. | Yes. | Include in authenticated maintenance and retain retryable cleanup state on failure. |
| `services/worker/shade_worker/processors/parse.py` | Parsing writes page images, figures, Markdown and JSON artifacts to storage. | Yes. | Yes; these are durable user-facing results. | Retain result artifacts until document deletion. Do not treat them as temporary files. |
| `services/worker/shade_worker/runtime.py` and `storage.py` | No explicit worker-owned temporary job directory exists in the current implementation; uploaded bytes and outputs use the configured storage adapter. | No separate temporary-volume cleanup is currently needed. | No idle temporary-file cleaner is currently needed. | Keep this behavior, and ensure any temporary paths added for one-shot conversion are removed on success, failure and termination. |

## Cleanup and retention distinctions

- Original PDFs are stored under `raw/`; the API deletes them after the configured source-retention window, normally after processing.
- Upload objects that never became documents are removed after ticket expiry plus a one-hour grace period. A failed object deletion keeps the ticket so a later maintenance pass retries and releases the reserved quota only after deletion succeeds.
- Parsed Markdown, JSON, page images and extracted figures are registered as document artifacts. They remain available for rendering and are deleted with the document.
- The current worker has no explicit temporary job directory. If a converter introduces temporary paths, they must be deleted on success, failure and termination.
- OCR page images and extracted figures are stored as page/asset artifacts when produced. They are not automatically deleted after processing because the viewer and results refer to them.
- `WORKER_PAGE_PREVIEWS=false` disables creation/retention of page preview images at parse time; it does not delete already registered page-image artifacts. Durable images and figures are removed when their document is deleted.

## Production migration constraints

1. Keep Redis dispatcher and continuous consumer in Docker Compose.
2. Add Cloud Run Job one-shot processing by job ID and a Cloud Run dispatcher.
3. Keep worker callbacks and database leases during active processing.
4. Move lease recovery and housekeeping to an authenticated internal endpoint.
5. Dispatch normal retryable work promptly; the hourly Cloud Scheduler call is reconciliation only.
6. Remove production idle polling before enabling Cloud Run scale-to-zero.
