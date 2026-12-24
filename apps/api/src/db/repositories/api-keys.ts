import { newId } from '@shade/shared';
import type { ApiKey, Principal } from '@shade/shared';
import { generateApiKey, hashSessionToken } from '../../auth/tokens.js';
import { query } from '../client.js';

interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  created_at: Date;
  last_used_at: Date | null;
  expires_at: Date | null;
}

const toApiKey = (row: ApiKeyRow): ApiKey => ({
  id: row.id,
  name: row.name,
  prefix: row.prefix,
  createdAt: row.created_at.toISOString(),
  lastUsedAt: row.last_used_at?.toISOString() ?? null,
  expiresAt: row.expires_at?.toISOString() ?? null,
});

export async function createApiKey(input: { userId: string; name: string; expiresInDays: number | null }): Promise<{ apiKey: ApiKey; secret: string }> {
  const secret = generateApiKey();
  const result = await query<ApiKeyRow>(
    `INSERT INTO api_keys (id, user_id, name, prefix, key_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6)) RETURNING *`,
    [newId('apiKey'), input.userId, input.name, secret.slice(0, 12), hashSessionToken(secret), input.expiresInDays],
  );
  const row = result.rows[0];
  if (!row) throw new Error('API key insert returned no row');
  return { apiKey: toApiKey(row), secret };
}

export async function listApiKeys(userId: string): Promise<ApiKey[]> {
  const result = await query<ApiKeyRow>(
    'SELECT * FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC',
    [userId],
  );
  return result.rows.map(toApiKey);
}

export async function revokeApiKey(id: string, userId: string): Promise<boolean> {
  const result = await query(
    'UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
    [id, userId],
  );
  return result.rowCount === 1;
}

export async function principalForApiKey(secret: string): Promise<Principal | null> {
  const result = await query<{ id: string; user_id: string; email: string; name: string }>(
    `SELECT k.id, k.user_id, u.email, u.name FROM api_keys k JOIN users u ON u.id = k.user_id
      WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())`,
    [hashSessionToken(secret)],
  );
  const row = result.rows[0];
  if (!row) return null;
  void query(
    `UPDATE api_keys SET last_used_at = now()
      WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [row.id],
  ).catch(() => undefined);
  return { kind: 'USER', userId: row.user_id, sessionId: null, email: row.email, name: row.name, jobsRemaining: null };
}
