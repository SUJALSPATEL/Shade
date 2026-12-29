-- A reservation remains charged until it is reconciled. RESERVED rows count
-- their full maximum; SETTLED rows count the actual charge (or the full
-- reservation when the provider did not return trustworthy usage).
CREATE TABLE IF NOT EXISTS model_budget_reservations (
  -- Intentionally no cascading FKs: deleting a document/job must not erase
  -- already incurred daily spend or create a quota reset.
  job_id TEXT NOT NULL,
  -- A retry that may already have paid a provider needs a reservation of its own.
  attempt INTEGER NOT NULL DEFAULT 1,
  user_id TEXT NOT NULL,
  usage_day DATE NOT NULL,
  amount_micros BIGINT NOT NULL CHECK (amount_micros >= 0),
  input_rate_micros_per_million BIGINT NOT NULL CHECK (input_rate_micros_per_million >= 0),
  output_rate_micros_per_million BIGINT NOT NULL CHECK (output_rate_micros_per_million >= 0),
  state TEXT NOT NULL CHECK (state IN ('RESERVED', 'SETTLED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at TIMESTAMPTZ,
  PRIMARY KEY (job_id, attempt)
);

CREATE INDEX IF NOT EXISTS model_budget_reservations_day_user_idx
  ON model_budget_reservations (usage_day, user_id);

INSERT INTO schema_migrations (version) VALUES ('006_model_budget')
ON CONFLICT (version) DO NOTHING;
