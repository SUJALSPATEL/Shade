# Deployment

**The intended setup is Vercel, Railway, Modal and Neon: follow [DEPLOY_MODAL_RAILWAY.md](DEPLOY_MODAL_RAILWAY.md).** This page is for running the containers somewhere else, with Redis and a worker that runs all the time.

Nothing is deployed yet except the database tables on Neon. The images are built, started together and tested in CI on every push. The platform notes below come from the providers' documentation.

## What to run

| Part | Image | Notes |
| --- | --- | --- |
| Web | `apps/web/Dockerfile` | Port 3000. Stateless. |
| API | `apps/api/Dockerfile` | Port 4000. Stateless; run two or more. |
| Worker | `services/worker/Dockerfile` | No port. CPU-bound; about 500 MB for each concurrent job with OCR. |
| Migration | the API image | `node --import tsx src/db/migrate.ts`, before each release. Safe to run twice. |
| PostgreSQL | managed | Tested on 16. The migrations have also been applied on Neon. |
| Redis | managed | For `QUEUE_DRIVER=redis`. Tested on 7. Workers block on it, so per-request pricing gets expensive. |
| File storage | any S3-compatible bucket | Needed as soon as the API and worker are on different machines. |

**API**: any container platform that keeps at least one instance running, for the scheduler. If it scales to zero, set `SCHEDULER_INTERVAL_SECONDS=0` and call `POST /api/internal/maintenance/tick` with the `x-worker-token` header every minute from a cron job.

**Worker**: needs CPU all the time, not only during requests. Any platform that keeps a container running fits. Give it at least 15 seconds between SIGTERM and SIGKILL.

**Web**: a container, or Vercel. It never handles files. `API_PROXY_TARGET` and `NEXT_PUBLIC_API_BASE_URL` are fixed when it is built.

## Settings that must change

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` (already set in the images). Makes cookies `Secure` and refuses development secrets. |
| `SHADE_SECRET` | 32 random bytes. Changing it later signs everyone out and ends all API keys. |
| `WORKER_SHARED_TOKEN` | Another random value, the same on the API and the worker. |
| `DATABASE_URL`, `REDIS_URL` | With TLS (`sslmode=require`, `rediss://`). |
| `API_PUBLIC_URL`, `API_CORS_ORIGINS` | The public addresses of the API and the web app. |
| `API_INTERNAL_URL` | Where the worker reaches the API, if that is not the public address. |
| `TRUSTED_PROXY_HOPS` | The number of proxies in front of the API, usually 1. Too high lets clients fake their address. |
| `STORAGE_DRIVER=s3`, `S3_*` | Leave the keys empty to use the platform's own identity. |
| `LLM_PROVIDER`, `LLM_API_KEY` | Only for Extract and Classify. |

`.env.example` describes the rest.

## The bucket

- Allow `PUT` from the web app's origin in its CORS rules, with the `content-type` header. Browsers upload straight to it.
- Keep it private. Everything is read through the API.
- Add a lifecycle rule that deletes `raw/` after two days, as a second line behind Shade's own clean-up.

## Database

Migrations only add. `002_job_lifecycle.sql` changes the job tables, so back up first if you have data from before it, and deploy the API and worker together: they share a message format.

## Checks

- `GET /api/health/live`: the process answers. Use it to restart containers.
- `GET /api/health`: 503 when the database, Redis or storage is down. Use it to route traffic and for alerts.
- `python -m shade_worker --check`: the worker's configuration, Redis and storage.
- `npm run smoke -- https://staging.example.com`: a full round trip. It leaves a test account behind, so use it on staging.
