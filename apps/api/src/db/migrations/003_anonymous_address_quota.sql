CREATE TABLE IF NOT EXISTS anonymous_usage_daily (
  client_key TEXT NOT NULL,
  usage_day DATE NOT NULL,
  jobs_used INTEGER NOT NULL DEFAULT 0 CHECK (jobs_used >= 0),
  PRIMARY KEY (client_key, usage_day)
);

CREATE INDEX IF NOT EXISTS anonymous_usage_daily_day_idx
  ON anonymous_usage_daily (usage_day);

INSERT INTO schema_migrations (version) VALUES ('003_anonymous_address_quota')
ON CONFLICT (version) DO NOTHING;
