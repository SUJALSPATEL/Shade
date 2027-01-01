# Production readiness

**Verdict:** ready for a private staging deployment with Parse and Split. Not ready for the public until the items marked "blocks launch" are done.

## In place

| Area | State |
| --- | --- |
| Tenant isolation | Tested: 16 endpoints refuse another owner's ids |
| Input checks | Type, signature, size, pages. Archives are unpacked only by the command line, with limits |
| Secrets | Hashed at rest, kept out of logs, development values refused in production |
| Rate limits | Per account or address, stricter for sign-in, shared through Redis if there is one |
| Job safety | At-least-once delivery, single claim, leases, retries, timeouts, recovery |
| Retention | Uploads deleted after success; after 1 hour on failure, 24 hours if unused. Configurable |
| Logs | Structured, with request, job and document ids |
| Health checks | Liveness and dependencies |
| Dependencies | `npm audit` reports none. Python packages have not been audited |
| CI | Lint, types, tests, builds, benchmarks, containers with a smoke test |

## To do

| Item | Blocks launch |
| --- | --- |
| Deploy to staging and run the smoke test there | Yes |
| Password reset and email verification | Yes |
| Database backups, and one restore actually tried | Yes |
| Terms and a privacy statement that match the retention above | Yes |
| Live check of Extract and Classify with a real provider | Yes, if they are offered |
| Metrics and alerts (failure rate, oldest queued job) | Yes |
| Load test with several workers | Before significant traffic |
| Outside security review | Recommended |
| Sandbox for the parser: read-only file system, no network except the API, Redis, storage and model provider | Recommended |

## Costs to expect

With a worker that runs all the time, the smallest setup is one small API instance, one worker with 1 to 2 CPUs, PostgreSQL, Redis and a bucket, and the worker is the main cost. The [hosted setup](DEPLOY_MODAL_RAILWAY.md#costs-and-limits) pays per job instead. Extract and Classify add model tokens: the whole document is read for each request. Nothing in this repository starts a paid service by itself.
