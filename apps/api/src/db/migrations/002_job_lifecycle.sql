-- Durable job lifecycle, temporary sources, parse pointer, API keys.
--
-- PostgreSQL is the record of every job; Redis only delivers. The lease and
-- dispatch columns are what make lost deliveries and dead workers recoverable.

ALTER TABLE processing_jobs
  ADD COLUMN IF NOT EXISTS max_attempts     SMALLINT NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
  ADD COLUMN IF NOT EXISTS worker_id        TEXT,
  -- PROCESSING jobs whose lease has passed belong to a dead worker.
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
  -- QUEUED jobs wait until this time; retries back off by moving it forward.
  ADD COLUMN IF NOT EXISTS next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Null until the current attempt has been handed to the queue.
  ADD COLUMN IF NOT EXISTS dispatched_at    TIMESTAMPTZ;

ALTER TABLE processing_jobs DROP CONSTRAINT IF EXISTS processing_jobs_operation_valid;
ALTER TABLE processing_jobs ADD CONSTRAINT processing_jobs_operation_valid
  CHECK (operation IN ('PARSE', 'EXTRACT', 'SPLIT', 'CLASSIFY'));

CREATE INDEX IF NOT EXISTS processing_jobs_due_idx
  ON processing_jobs (next_attempt_at) WHERE status = 'QUEUED';
CREATE INDEX IF NOT EXISTS processing_jobs_lease_idx
  ON processing_jobs (lease_expires_at) WHERE status = 'PROCESSING';

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS title             TEXT,
  -- The job whose artifacts are the current parse of this document.
  ADD COLUMN IF NOT EXISTS parse_job_id      TEXT REFERENCES processing_jobs(id) ON DELETE SET NULL,
  -- When the uploaded file may be deleted, and when it was.
  ADD COLUMN IF NOT EXISTS source_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS source_deleted_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS documents_source_expiry_idx
  ON documents (source_expires_at) WHERE source_deleted_at IS NULL;

ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_type_valid;
ALTER TABLE artifacts ADD CONSTRAINT artifacts_type_valid
  CHECK (type IN ('MARKDOWN', 'JSON', 'ASSET', 'PAGE_IMAGE'));

ALTER TABLE activities DROP CONSTRAINT IF EXISTS activities_type_valid;
ALTER TABLE activities ADD CONSTRAINT activities_type_valid CHECK (
  type IN (
    'PROJECT_CREATED', 'DOCUMENT_UPLOADED', 'DOCUMENT_PARSED', 'DOCUMENT_EXTRACTED',
    'DOCUMENT_SPLIT', 'DOCUMENT_CLASSIFIED', 'JOB_STARTED', 'JOB_FAILED', 'JOB_CANCELLED'
  )
);

-- One document per upload. Not a foreign key: the ticket must stay spent after
-- its document is deleted.
ALTER TABLE upload_tickets ADD COLUMN IF NOT EXISTS document_id TEXT;

CREATE TABLE IF NOT EXISTS api_keys (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  expires_at   TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS api_keys_user_idx ON api_keys (user_id, created_at DESC);

-- Results from before this migration came from a fixture engine and are not
-- parses of the uploaded file. Nothing is deleted; those documents simply count
-- as uploaded again, so Parse can be run on them.
UPDATE processing_jobs SET status = 'CANCELLED', completed_at = now()
 WHERE status IN ('QUEUED', 'PROCESSING');
UPDATE documents SET status = 'UPLOADED' WHERE status IN ('READY', 'QUEUED', 'PROCESSING');

INSERT INTO schema_migrations (version) VALUES ('002_job_lifecycle')
ON CONFLICT (version) DO NOTHING;
