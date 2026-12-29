CREATE TABLE IF NOT EXISTS account_storage_usage (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  used_bytes BIGINT NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  reserved_bytes BIGINT NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO account_storage_usage (user_id, used_bytes, reserved_bytes)
SELECT u.id,
       COALESCE(d.used_bytes, 0),
       COALESCE(t.reserved_bytes, 0)
  FROM users u
  LEFT JOIN (
    SELECT owner_user_id AS user_id, sum(size_bytes) AS used_bytes
      FROM documents WHERE owner_user_id IS NOT NULL GROUP BY owner_user_id
  ) d ON d.user_id = u.id
  LEFT JOIN (
    SELECT owner_user_id AS user_id, sum(declared_bytes) AS reserved_bytes
      FROM upload_tickets
     WHERE owner_user_id IS NOT NULL AND document_id IS NULL AND expires_at > now()
     GROUP BY owner_user_id
  ) t ON t.user_id = u.id
ON CONFLICT (user_id) DO NOTHING;
