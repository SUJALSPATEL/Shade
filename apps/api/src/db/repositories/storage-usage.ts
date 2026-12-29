import { query, type Queryable } from '../client.js';
import { errors } from '../../http/errors.js';

export async function reserveAccountStorage(userId: string, bytes: number, quotaBytes: number, db: Queryable): Promise<void> {
  await db.query('INSERT INTO account_storage_usage (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId]);
  const result = await db.query(
    `UPDATE account_storage_usage
        SET reserved_bytes = reserved_bytes + $2, updated_at = now()
      WHERE user_id = $1 AND used_bytes + reserved_bytes + $2 <= $3`,
    [userId, bytes, quotaBytes],
  );
  if (result.rowCount !== 1) throw errors.quotaExceeded('This account has reached its storage limit. Delete documents or try again later.');
}

export async function commitAccountStorageReservation(
  userId: string | null, reservedBytes: number, usedBytes: number, db: Queryable,
): Promise<void> {
  if (!userId) return;
  const result = await db.query(
    `UPDATE account_storage_usage
        SET reserved_bytes = reserved_bytes - $2, used_bytes = used_bytes + $3, updated_at = now()
      WHERE user_id = $1 AND reserved_bytes >= $2`,
    [userId, reservedBytes, usedBytes],
  );
  if (result.rowCount !== 1) throw new Error('Account storage reservation is missing or inconsistent');
}

export async function releaseAccountStorageReservation(userId: string | null, bytes: number, db: Queryable): Promise<void> {
  if (!userId) return;
  await db.query(
    'UPDATE account_storage_usage SET reserved_bytes = GREATEST(0, reserved_bytes - $2), updated_at = now() WHERE user_id = $1',
    [userId, bytes],
  );
}

export async function releaseAccountStorageUsage(userId: string | null, bytes: number, db: Queryable): Promise<void> {
  if (!userId) return;
  const result = await db.query(
    'UPDATE account_storage_usage SET used_bytes = used_bytes - $2, updated_at = now() WHERE user_id = $1 AND used_bytes >= $2',
    [userId, bytes],
  );
  if (result.rowCount !== 1) throw new Error('Account storage usage is missing or inconsistent');
}

export async function accountStorageUsage(userId: string): Promise<{ usedBytes: number; reservedBytes: number }> {
  const result = await query<{ used_bytes: string; reserved_bytes: string }>(
    'SELECT used_bytes, reserved_bytes FROM account_storage_usage WHERE user_id = $1', [userId],
  );
  return { usedBytes: Number(result.rows[0]?.used_bytes ?? 0), reservedBytes: Number(result.rows[0]?.reserved_bytes ?? 0) };
}
