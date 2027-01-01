# Deploy on Vercel, Railway, Modal and Neon

```
browser ──▶ Vercel (web) ──/api──▶ Railway (API) ──▶ Neon (PostgreSQL)
   │                                 │      ▲
   │ upload                 start job│      │reports, hourly maintenance
   ▼                                 ▼      │
Railway bucket ◀──── files ──────▶ Modal (worker)
```

Nothing runs all the time. The API sleeps when idle, and a worker exists only while it has a job. There is no Redis.

**What has been tested.** Everything here ran on one machine and in CI: the real API, the real worker and the real Modal client, against stand-ins for Modal and the bucket. None of it has run on Railway or Modal yet. Dashboard names come from the providers' documentation in January 2027 and may have moved.

Commands are for PowerShell, from the repository root.

## Before you start

1. Accounts on Railway, Modal and Vercel, each allowed to read the GitHub repository where they ask for it. The Neon database exists and has its tables.
2. Three secrets. Run this three times and keep the results in a password manager as `SHADE_SECRET`, `WORKER_SHARED_TOKEN` and `CLIENT_ADDRESS_SECRET`:

   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

3. A Modal token for Railway: Modal dashboard → Settings → API Tokens → New Token. Keep both halves.
4. Neon's **pooled** connection string (the host contains `-pooler`), ending in `sslmode=require`.

## Step 1: Railway (API and bucket)

**Create the service.** `.railway/railway.ts` describes it: the Dockerfile, the migration before each release, the health check, sleeping and the memory limit.

```powershell
npm install -g @railway/cli
railway login
railway init            # a new, empty project
railway config plan     # shows what would change; changes nothing
railway config apply
```

Read the plan before you apply it. It should only create `shade-api`. In a project that already has services, it would delete those missing from the file.

Without the CLI: New Project → Deploy from GitHub repo, then in the service's Settings enter the values from `.railway/railway.ts`. The Dockerfile path can also be given as the variable `RAILWAY_DOCKERFILE_PATH=apps/api/Dockerfile`. Leave the root directory at `/`.

The first deployment fails because the variables are missing. That is expected.

**Create the bucket.** Create → Bucket. Choose the region nearest to your users; it cannot be changed later. Then, in the bucket:

- Credentials: note whether it uses virtual-hosted or path-style URLs.
- Settings → Delete old files: prefix `raw/`, 2 days. Never add a rule for `artifacts/`, which holds the results.
- Settings → Browser access (CORS): do this in Step 3, when the web address is known.

**Get the address.** Service → Settings → Networking → Generate Domain. If it asks for a port, use the one in the deployment log.

**Set the variables.** Service → Variables → Raw Editor. Replace `Bucket` with your bucket's name if it differs.

```
DATABASE_URL=<Neon pooled connection string>
SHADE_SECRET=<secret 1>
WORKER_SHARED_TOKEN=<secret 2>
CLIENT_ADDRESS_SECRET=<secret 3>
API_PUBLIC_URL=https://<your service>.up.railway.app
API_CORS_ORIGINS=https://<your project>.vercel.app
TRUSTED_PROXY_HOPS=1
QUEUE_DRIVER=modal
MODAL_TOKEN_ID=<token id>
MODAL_TOKEN_SECRET=<token secret>
STORAGE_DRIVER=s3
S3_BUCKET=${{Bucket.BUCKET}}
S3_ENDPOINT=${{Bucket.ENDPOINT}}
S3_REGION=${{Bucket.REGION}}
S3_ACCESS_KEY_ID=${{Bucket.ACCESS_KEY_ID}}
S3_SECRET_ACCESS_KEY=${{Bucket.SECRET_ACCESS_KEY}}
S3_FORCE_PATH_STYLE=false
```

- `S3_FORCE_PATH_STYLE=true` only if the Credentials tab says path style.
- `API_CORS_ORIGINS` is a guess until Step 3. No slash at the end.
- Do not set `PORT` or `NODE_ENV`.
- Add `MODAL_ENVIRONMENT` only if you deploy to an environment other than Modal's default.

Deploy, then check:

```powershell
curl.exe https://<your service>.up.railway.app/api/health/live
curl.exe https://<your service>.up.railway.app/api/health
```

The second must report `database` and `storage` as `ok`. `queue: ok` only means the Modal settings are present.

**Check the bucket.** This writes four small files and deletes them.

```powershell
$env:S3_ENDPOINT = "https://t3.storageapi.dev"     # from the Credentials tab
$env:S3_BUCKET = "<bucket name>"
$env:S3_REGION = "auto"
$env:S3_ACCESS_KEY_ID = "<key id>"
$env:S3_SECRET_ACCESS_KEY = "<secret key>"
$env:S3_FORCE_PATH_STYLE = "false"
$env:S3_TEST_CONFIRM = "I_UNDERSTAND_THIS_WRITES_TO_THE_CONFIGURED_BUCKET"
npx tsx scripts/test-s3-compatible-bucket.mts
```

## Step 2: Modal (worker)

**Sign in**, with the worker's virtual environment active:

```powershell
services\worker\.venv\Scripts\Activate.ps1
pip install -r services/worker/requirements-dev.txt
$env:PYTHONUTF8 = "1"
modal token new
```

**Create the Secret** `shade-worker`. Put this in a file outside the repository, for example with `notepad "$env:TEMP\shade-worker.json"`:

```json
{
  "API_PUBLIC_URL": "https://<your service>.up.railway.app",
  "WORKER_SHARED_TOKEN": "<the same as on Railway>",
  "S3_ENDPOINT": "<from the bucket's Credentials tab>",
  "S3_BUCKET": "<bucket name>",
  "S3_REGION": "auto",
  "S3_ACCESS_KEY_ID": "<key id>",
  "S3_SECRET_ACCESS_KEY": "<secret key>",
  "S3_FORCE_PATH_STYLE": "false"
}
```

`S3_FORCE_PATH_STYLE` has to match Railway. Use the bucket's normal credentials. The read-only ones do not work, because the worker stores results. The Modal token does not belong here.

```powershell
modal secret create shade-worker --from-json "$env:TEMP\shade-worker.json"
Remove-Item "$env:TEMP\shade-worker.json"
```

**Deploy.** The first build takes several minutes, because it installs the OCR models.

```powershell
modal deploy services/worker/modal_app.py
```

**Check** that the worker reaches the API with the right token:

```powershell
modal run services/worker/modal_app.py::hourly_maintenance
```

It ends without an error when it works. `HTTP 401` means the two `WORKER_SHARED_TOKEN` values differ.

## Step 3: Vercel (web)

1. Add New → Project → import the repository. **Root Directory: `apps/web`**, with files outside the root directory included. Framework: Next.js. Node.js 22 or later.
2. Environment variables, for Production:

   ```
   API_PROXY_TARGET=https://<your service>.up.railway.app
   CLIENT_ADDRESS_SECRET=<the same as on Railway>
   ```

   Leave `NEXT_PUBLIC_API_BASE_URL` unset. The browser then calls `/api` on the web address and the sign-in cookie stays first-party. `API_PROXY_TARGET` is fixed at build time, so redeploy after changing it.
3. Deploy and note the exact production address.
4. Railway → `API_CORS_ORIGINS`: that address, such as `https://shade.vercel.app`. Redeploy the API.
5. Bucket → Settings → Browser access (CORS): replace the default rule with origin: that address; method: `PUT`; allowed header: `content-type`.
6. Run the bucket check from Step 1 again with `$env:S3_TEST_ORIGIN = "https://shade.vercel.app"`. It now also checks the browser rules.

Preview deployments have other addresses. They cannot sign in or upload unless you add those addresses in both places.

If the bucket's CORS rules cannot be made to work, set `S3_DIRECT_UPLOADS=false` on Railway. Uploads then go through the API. They are signed and checked in the same way, and cost Railway traffic.

## Step 4: Verification

1. Open the web address, create an account, upload a PDF and wait for the result. The first request after a quiet period is slow, and the first job also waits for a Modal container.
2. `modal app logs shade-worker` shows `job.started` and `job.finished` with the job's id.
3. Railway's log shows `Modal call started` with the same job id and a `functionCallId`.
4. In the bucket, the file under `raw/` is gone and there are files under `artifacts/`.
5. Upload a file that is not a PDF. It is refused.
6. Leave the app alone for 15 minutes. Railway shows the service as sleeping. Open the app again and it wakes up.

`npm run smoke -- https://shade.vercel.app` runs the same round trip from the command line. It leaves a test account in the database.

## Step 5: Redeployment

| Change | What to do |
| --- | --- |
| API, shared code, migration | Push to `main`. Railway builds, migrates, checks health, then switches. If the migration fails, the running version stays. |
| Web | Push to `main`. Vercel builds it. |
| Worker | `modal deploy services/worker/modal_app.py`. **A push does not do this.** |
| The messages between API and worker | Deploy the worker at the same time as the API. |
| Modal Secret | `modal secret create shade-worker --from-json <file> --force`, then deploy the worker again. |
| `.railway/railway.ts` | `railway config plan`, read it, `railway config apply`. A push does not apply it. |
| `WORKER_SHARED_TOKEN` | Change it on Railway and in the Modal Secret together. Jobs fail in between. |
| `SHADE_SECRET` | Signs everyone out and ends all API keys. |

To go back: redeploy an earlier version from Railway's deployment list. For the worker, check out the earlier commit and deploy it. Migrations only add, so older code keeps working with a newer database.

## When files are deleted

| Files | Deleted |
| --- | --- |
| An upload whose job succeeded | At once |
| An upload whose job failed or was cancelled | 1 hour later, by the next maintenance run |
| An upload that no job was started on | 24 hours later, by the next maintenance run |
| An upload that no document was created from | When its link has expired, by the next maintenance run |
| Anything left under `raw/` | After 2 days, by the bucket's own rule |
| Results under `artifacts/` | With the document; a visitor's without an account, with their session |

The maintenance run is hourly, so files can outlive these times by up to an hour. If a document is deleted while its job runs, the worker can still store result files that nothing refers to. Nothing removes those.

## How jobs recover

PostgreSQL decides who runs a job. Modal only starts workers, so a repeated or lost call does no harm.

| What happens | What brings the job back |
| --- | --- |
| The job fails in a way that may pass | `recover_after`, when the retry is due |
| The worker crashes | The failed call starts `recover_after` for 90 seconds later, when the job's lease has run out |
| Modal stops the container | The worker hands the job back |
| Modal does not accept the call | `recover_after` a minute later, if Modal takes that one |
| Anything else | `hourly_maintenance`, so up to an hour later |

A failed job is visible as a failed call in Modal's dashboard only when the worker itself broke. A damaged PDF is a normal result and shows in Shade.

## Costs and limits

- **Jobs.** 1 CPU and 4 GiB cost about $0.0013 a minute at Modal's list prices of January 2027. At most 3 run at once; the rest wait at Modal.
- **Waiting.** `recover_after` sleeps inside a container, and Modal bills that like work. It uses the smallest size and waits at most 15 minutes, which costs about $0.002.
- **The hourly run wakes Railway and Neon**, each for some minutes, even if nobody uses Shade. That is the price of recovering jobs and deleting files on time.
- **Starting a job takes a second or two**, because the API connects to Modal each time. Keeping the connection would keep the API awake. If Modal does not answer, the request waits up to 20 seconds and the job stays queued.
- **Rate limits count in the API's memory**, because there is no Redis. They reset when the API sleeps or restarts. Run one instance only.
- **Memory.** CI sends 50 MB uploads to the API image limited to 512 MB, one and then three at once.
- **Extract and Classify** are off until you set the `LLM_` and `MODEL_` settings of `.env.example`, with the same values on Railway and in the Modal Secret.

## When something fails

| Symptom | Look at |
| --- | --- |
| The API stops at once with `Invalid environment configuration` | The message names the variable. |
| Jobs stay queued, Railway logs `not_deployed` | The worker is not deployed, or to another Modal environment. |
| … `unauthorized` | `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`. |
| … `unavailable` | Modal's status page. Jobs are sent again within the hour. |
| Uploads fail in the browser with a CORS error | Step 3, items 4 to 6. |
| Uploads fail with `SignatureDoesNotMatch` or an unknown host | `S3_FORCE_PATH_STYLE`. |
| Modal shows `does not set: …` | That setting is missing from the Secret. |
| The API never sleeps | Another program calls it, or the web app is open in a browser. |
| `502` on the first request after a quiet period | The API was waking up. Try again. |
