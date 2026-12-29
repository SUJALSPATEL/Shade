# Google Cloud deployment preparation

This guide prepares an event-driven deployment. It does not create resources during development work. Review costs and quotas in the selected project before executing these commands. Cloud Run and Cloud Tasks can be near-zero at idle, but Artifact Registry, Cloud Storage, logs, network egress, Cloud Scheduler and Neon usage can still incur charges. Free tiers vary by account, region and date; do not treat this architecture as guaranteed free.

## Settings and names

The requested starting region is `us-east1`, API maximum instances are 2, the worker has 2 vCPU and 4 GiB, and Cloud Run Job platform retries are 0. Application retry policy stays in PostgreSQL and Cloud Tasks schedules prompt recovery. The hourly scheduler is only for reconciliation and cleanup.

Run these commands in PowerShell from the repository root. Replace the sample project and resource names before running them.

```powershell
$ProjectId = 'replace-with-project-id'
$Region = 'us-east1'
$Repository = 'shade'
$ApiService = 'shade-api'
$WorkerJob = 'shade-worker'
$ApiIdentity = "shade-api@$ProjectId.iam.gserviceaccount.com"
$WorkerIdentity = "shade-worker@$ProjectId.iam.gserviceaccount.com"
$Registry = "$Region-docker.pkg.dev/$ProjectId/$Repository"

gcloud auth login
gcloud config set project $ProjectId
gcloud config set run/region $Region
gcloud services enable run.googleapis.com artifactregistry.googleapis.com cloudtasks.googleapis.com cloudscheduler.googleapis.com secretmanager.googleapis.com storage.googleapis.com iam.googleapis.com
```

## Registry, identities and least-privilege permissions

```powershell
gcloud artifacts repositories create $Repository --repository-format=docker --location=$Region --description='SHADE application images'
gcloud iam service-accounts create shade-api --display-name='SHADE API dispatcher'
gcloud iam service-accounts create shade-worker --display-name='SHADE one-shot worker'

gcloud projects add-iam-policy-binding $ProjectId --member="serviceAccount:$ApiIdentity" --role='roles/artifactregistry.reader'
gcloud projects add-iam-policy-binding $ProjectId --member="serviceAccount:$WorkerIdentity" --role='roles/artifactregistry.reader'
```

Create a custom role containing only `run.jobs.get` and `run.jobs.run`, then bind it to the API identity at the worker Job. Grant both identities object permissions on only the SHADE bucket. Grant the API identity `roles/secretmanager.secretAccessor` only on the secrets it reads. Avoid user-managed key files; Cloud Run service identities supply tokens through the metadata server.

```powershell
@'
title: SHADE Worker Job Runner
description: Read and start the configured SHADE worker job
stage: GA
includedPermissions:
- run.jobs.get
- run.jobs.run
'@ | Set-Content -Encoding utf8 .shade-job-runner-role.yaml
gcloud iam roles create shadeJobRunner --project=$ProjectId --file=.shade-job-runner-role.yaml
Remove-Item -LiteralPath .shade-job-runner-role.yaml -Force
```

The API uses Cloud Run Jobs v2 `jobs:run` and Cloud Tasks v2. Never grant `Owner` or `Editor` to runtime identities.

## Images

```powershell
$ApiImage = "$Registry/api:revival"
$WorkerImage = "$Registry/worker:revival"
$WebImage = "$Registry/web:revival"
gcloud auth configure-docker "$Region-docker.pkg.dev"
docker build -f apps/api/Dockerfile -t $ApiImage .
docker build -f services/worker/Dockerfile -t $WorkerImage .
docker build -f apps/web/Dockerfile -t $WebImage .
docker push $ApiImage
docker push $WorkerImage
docker push $WebImage
```

Vercel hosts the web application; the web image is useful for local parity and should not be deployed to Cloud Run unless the hosting decision changes.

## Neon, secrets and GCS

Create a Neon PostgreSQL database and use its pooled connection string as `DATABASE_URL`. Use TLS and keep the value in Secret Manager. Configure a GCS bucket with uniform bucket-level access, public access prevention and a lifecycle rule that deletes only temporary upload objects after the chosen retention period. Do not apply lifecycle deletion to durable result artifacts. Keep the GCS interoperability HMAC credentials in Secret Manager if workload identity federation is not configured for the S3 adapter.

```powershell
$Bucket = "$ProjectId-shade-temp"
gcloud storage buckets create "gs://$Bucket" --project=$ProjectId --location=$Region --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets add-iam-policy-binding "gs://$Bucket" --member="serviceAccount:$ApiIdentity" --role='roles/storage.objectAdmin'
gcloud storage buckets add-iam-policy-binding "gs://$Bucket" --member="serviceAccount:$WorkerIdentity" --role='roles/storage.objectUser'
@'
{
  "rule": [
    {
      "action": { "type": "Delete" },
      "condition": { "age": 30, "matchesPrefix": ["raw/"] }
    }
  ]
}
'@ | Set-Content -Encoding utf8 .shade-gcs-lifecycle.json
gcloud storage buckets update "gs://$Bucket" --lifecycle-file=.shade-gcs-lifecycle.json
Remove-Item -LiteralPath .shade-gcs-lifecycle.json -Force
```

The 30-day `raw/` lifecycle rule is an orphan cleanup backstop. API retention normally deletes original PDFs earlier; the lifecycle rule never applies to durable `artifacts/` objects.

```powershell
gcloud secrets create shade-database-url --replication-policy=automatic
gcloud secrets create shade-session-secret --replication-policy=automatic
gcloud secrets create shade-worker-token --replication-policy=automatic
gcloud secrets create shade-client-address-secret --replication-policy=automatic
gcloud secrets create shade-gcs-access-key --replication-policy=automatic
gcloud secrets create shade-gcs-secret-key --replication-policy=automatic
# Read values without echo, upload a temporary file, then remove it.
function Add-ShadeSecretVersion($SecretName) {
  $SecureValue = Read-Host "Enter value for $SecretName" -AsSecureString
  $Ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureValue)
  $PlainValue = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($Ptr)
  $SecretFile = Join-Path $env:TEMP ("shade-secret-" + [guid]::NewGuid().ToString('N'))
  try {
    [IO.File]::WriteAllText($SecretFile, $PlainValue, [Text.UTF8Encoding]::new($false))
    gcloud secrets versions add $SecretName --data-file=$SecretFile
    if ($LASTEXITCODE -ne 0) { throw "Secret upload failed for $SecretName" }
  } finally {
    Remove-Item -LiteralPath $SecretFile -Force -ErrorAction SilentlyContinue
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Ptr)
    $PlainValue = $null
  }
}
Add-ShadeSecretVersion 'shade-database-url'
Add-ShadeSecretVersion 'shade-session-secret'
Add-ShadeSecretVersion 'shade-worker-token'
Add-ShadeSecretVersion 'shade-client-address-secret'
Add-ShadeSecretVersion 'shade-gcs-access-key'
Add-ShadeSecretVersion 'shade-gcs-secret-key'

foreach ($SecretName in @('shade-database-url','shade-session-secret','shade-worker-token','shade-client-address-secret','shade-gcs-access-key','shade-gcs-secret-key')) {
  gcloud secrets add-iam-policy-binding $SecretName --member="serviceAccount:$ApiIdentity" --role='roles/secretmanager.secretAccessor'
}
foreach ($SecretName in @('shade-worker-token','shade-gcs-access-key','shade-gcs-secret-key')) {
  gcloud secrets add-iam-policy-binding $SecretName --member="serviceAccount:$WorkerIdentity" --role='roles/secretmanager.secretAccessor'
}
```

Grant the API identity access to the database URL, session secret, worker token, client-address secret, GCS interoperability credentials and any configured provider secret. Grant the worker identity access only to the worker token, GCS interoperability credentials and provider secret it needs. The worker does not connect directly to Neon. Model keys are optional; do not configure them unless the model feature is intentionally enabled.

Create the bucket and lifecycle policy through the organization’s approved infrastructure workflow. For a deliberate connectivity test, use `scripts/test-gcs.mts` only after configuring `S3_BUCKET`, endpoint/credentials and `GCS_INTEGRATION_CONFIRM=I_UNDERSTAND_THIS_WRITES_TO_THE_CONFIGURED_BUCKET`. That command performs a real upload, read and delete.

## Cloud Tasks and worker Job

```powershell
gcloud tasks queues create shade-retries --location=$Region --max-attempts=5 --max-backoff=3600s --min-backoff=1s
gcloud tasks queues add-iam-policy-binding shade-retries --location=$Region --member="serviceAccount:$ApiIdentity" --role='roles/cloudtasks.enqueuer'
gcloud run jobs create $WorkerJob --image=$WorkerImage --region=$Region --service-account=$WorkerIdentity --cpu=2 --memory=4Gi --max-retries=0 --task-timeout=20m --set-env-vars="NODE_ENV=production,API_INTERNAL_URL=https://replace-with-api-url,STORAGE_DRIVER=s3,S3_BUCKET=replace-with-bucket,S3_REGION=auto,S3_ENDPOINT=https://storage.googleapis.com,S3_FORCE_PATH_STYLE=true" --set-secrets="WORKER_SHARED_TOKEN=shade-worker-token:latest,S3_ACCESS_KEY_ID=shade-gcs-access-key:latest,S3_SECRET_ACCESS_KEY=shade-gcs-secret-key:latest"
gcloud run jobs add-iam-policy-binding $WorkerJob --region=$Region --member="serviceAccount:$ApiIdentity" --role="projects/$ProjectId/roles/shadeJobRunner"
gcloud run jobs create shade-migrate --image=$ApiImage --region=$Region --service-account=$ApiIdentity --cpu=1 --memory=512Mi --max-retries=0 --command=node --args="--import,tsx,src/db/migrate.ts" --set-secrets="DATABASE_URL=shade-database-url:latest"
```

The image entrypoint is `python -m shade_worker`; Cloud Run supplies `--job-id JOB_ID` as container arguments. The worker gets a fresh job envelope from the API, claims its database lease, processes one job, reports completion/failure and exits. Platform retries remain zero so duplicate executions cannot bypass the application lease.

## API service

```powershell
gcloud run deploy $ApiService --image=$ApiImage --region=$Region --service-account=$ApiIdentity --allow-unauthenticated --max=2 --min=0 --port=8080 --set-env-vars="NODE_ENV=production,QUEUE_DRIVER=cloud-run,GCP_RUN_PROJECT=$ProjectId,GCP_RUN_REGION=$Region,GCP_RUN_JOB=$WorkerJob,GCP_TASKS_LOCATION=$Region,GCP_TASKS_QUEUE=shade-retries,API_PUBLIC_URL=https://replace-with-api-url,STORAGE_DRIVER=s3,S3_BUCKET=replace-with-bucket,S3_REGION=auto,S3_ENDPOINT=https://storage.googleapis.com,S3_FORCE_PATH_STYLE=true,SCHEDULER_INTERVAL_SECONDS=0" --set-secrets="DATABASE_URL=shade-database-url:latest,SHADE_SECRET=shade-session-secret:latest,WORKER_SHARED_TOKEN=shade-worker-token:latest,CLIENT_ADDRESS_SECRET=shade-client-address-secret:latest,S3_ACCESS_KEY_ID=shade-gcs-access-key:latest,S3_SECRET_ACCESS_KEY=shade-gcs-secret-key:latest"
```

The service binds to `0.0.0.0:$PORT`, has a maximum of two instances, and has no Redis dependency or idle database poll. Keep min instances at zero. Configure Vercel with the API URL and the shared client-address signing secret through protected environment variables.

After reviewing a Neon backup and the migration diff, run the one-shot migration job explicitly before sending traffic:

```powershell
gcloud run jobs execute shade-migrate --region=$Region --wait
```

## Hourly reconciliation

The API’s internal maintenance route requires `X-Worker-Token`. Cloud Tasks uses it for prompt retry reconciliation. Cloud Scheduler also calls it hourly to recover expired leases, lost deliveries and cleanup work.

```powershell
$SchedulerToken = (gcloud secrets versions access latest --secret=shade-worker-token | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or !$SchedulerToken) { throw 'Could not read the scheduler token from Secret Manager.' }
gcloud scheduler jobs create http shade-maintenance --location=$Region --schedule='0 * * * *' --time-zone='Etc/UTC' --uri='https://replace-with-api-url/api/internal/maintenance/tick' --http-method=POST --update-headers="X-Worker-Token=$SchedulerToken,Content-Type=application/json" --message-body='{}'
Remove-Variable SchedulerToken
```

The token is read from Secret Manager into the PowerShell process rather than written into command history. Cloud Scheduler stores the header in its job configuration, so restrict IAM access to view or edit that job. The route authenticates the shared worker token; do not expose other internal routes publicly.

## Smoke test and rollback

Deploy a revision to a non-production environment first. Run migrations only against the intended Neon database after a backup and schema review. Then use the repository smoke test against the deployed API and Vercel URL:

```powershell
$env:SHADE_API_URL = 'https://replace-with-api-url'
$env:SHADE_WEB_URL = 'https://replace-with-vercel-url'
npm run smoke
```

Check Cloud Run logs for one-shot start/exit, callback completion, Cloud Tasks retry recovery and maintenance results. Confirm scale-to-zero by observing idle instances and Neon connection counts. To roll back, deploy the previous known-good API and worker image digests, restore the previous Vercel deployment, and only roll back the database if the migration has an explicitly reviewed backward-compatible procedure. Do not delete the newer revision or artifacts until the rollback is verified.

Before production traffic, staging must verify actual Cloud Run Job IAM invocation, the `--job-id` override, worker-to-API callback authentication, Cloud Tasks retry delivery after a deliberately induced dispatch failure, duplicate task/job delivery and lease exclusivity, hourly lease recovery, and Neon idle connection behavior. Run `scripts/test-gcs.mts` against the staging bucket only as a deliberate staging action; it is not a unit test and was not run during this code task. Verify page preview behavior with `WORKER_PAGE_PREVIEWS=true` and `false` and confirm durable figure/JSON/Markdown artifacts remain readable. Mocked adapter tests prove request construction only; they do not prove Google IAM, Cloud Tasks, Cloud Run or GCS interoperability.

## Important cost limits

Cloud Run and Cloud Run Jobs can scale to zero, and Cloud Tasks/Cloud Scheduler do not require a permanently running worker. Neon, storage capacity/operations, image retention, network egress, logs, secret access and scheduled requests may still incur cost. GCS free usage and Google Cloud free-tier availability depend on region and account. Set billing alerts and storage lifecycle rules; verify current pricing and quotas in the project before deployment.

Model extraction remains disabled in the UI unless a provider key, explicit input/output USD-per-million-token prices, and positive global/account daily USD limits are configured. Set `MODEL_MAX_TOKENS_PER_JOB` identically on API and worker; set API pricing and caps through deployment environment configuration (they are operational policy values, not guessed defaults). The API reserves the maximum job cost in PostgreSQL under global and account advisory locks before dispatch, whether or not it can see a provider key itself. A retry after the model stage began charges the earlier attempt in full and must reserve again, so it fails if the daily limit has no room. Worker token estimates include output allowance (`MODEL_MAX_OUTPUT_TOKENS_PER_REQUEST`, which also covers the model's thinking), bounded provider retries and one refusal fallback. A document over the per-job estimate keeps its Parse result and makes no model call. Completion reconciles against provider-reported usage; when usage is missing or the job ends without a trustworthy report, the full reservation remains charged. Reservations survive document/job deletion so deletion cannot reset daily spend. Configure pricing for the exact provider/model and review pricing changes before applying them.

The local evaluation command and corpus/report instructions are in [`EXTRACT_EVALUATION.md`](EXTRACT_EVALUATION.md). It is an intentional live-provider call and must be run only by an operator who supplies an approved corpus, provider configuration, and a strict token budget.

Before enabling a provider, supply deliberate values for these settings. The placeholders below intentionally do not prescribe a price or spending allowance:

```powershell
$ModelInputUsdPerMillion = 'operator-supplied-input-price'
$ModelOutputUsdPerMillion = 'operator-supplied-output-price'
$ModelGlobalDailyUsd = 'operator-approved-global-daily-limit'
$ModelAccountDailyUsd = 'operator-approved-account-daily-limit'
$ModelTokenCap = '100000'
gcloud run services update $ApiService --region=$Region --update-env-vars="MODEL_MAX_TOKENS_PER_JOB=$ModelTokenCap,MODEL_INPUT_USD_PER_MILLION_TOKENS=$ModelInputUsdPerMillion,MODEL_OUTPUT_USD_PER_MILLION_TOKENS=$ModelOutputUsdPerMillion,MODEL_GLOBAL_DAILY_LIMIT_USD=$ModelGlobalDailyUsd,MODEL_ACCOUNT_DAILY_LIMIT_USD=$ModelAccountDailyUsd"
gcloud run jobs update $WorkerJob --region=$Region --update-env-vars="MODEL_MAX_TOKENS_PER_JOB=$ModelTokenCap"
```

Only set `LLM_PROVIDER`/`LLM_MODEL` and attach the provider key from Secret Manager after selecting the exact model prices and caps. Keep the API and worker token cap equal. Provider keys belong in Secret Manager, not in `--set-env-vars`.
