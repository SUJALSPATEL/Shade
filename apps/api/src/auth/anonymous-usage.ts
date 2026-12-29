import { createHmac } from 'node:crypto';
import { config } from '../config/env.js';
import type { Queryable } from '../db/client.js';
import { anonymousAddressKey } from './client-address.js';

/** Atomic per-address daily usage. Raw client addresses are never stored. */
export async function consumeAnonymousAddressQuota(address: string, limit: number, db: Queryable): Promise<boolean> {
  if (limit <= 0) return false;
  const clientKey = createHmac('sha256', config.auth.secret).update(anonymousAddressKey(address)).digest('hex');
  const result = await db.query(
    `INSERT INTO anonymous_usage_daily (client_key, usage_day, jobs_used)
     VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 1)
     ON CONFLICT (client_key, usage_day) DO UPDATE
       SET jobs_used = anonymous_usage_daily.jobs_used + 1
       WHERE anonymous_usage_daily.jobs_used < $2
     RETURNING client_key`,
    [clientKey, limit],
  );
  return result.rowCount === 1;
}
