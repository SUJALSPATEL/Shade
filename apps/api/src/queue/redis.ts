import type { JobEnvelope } from '@shade/shared';
import { Redis } from 'ioredis';
import { config } from '../config/env.js';
import type { JobDispatcher } from './dispatcher.js';

export function createRedis(): Redis {
  const redis = new Redis(config.redis.url, {
    // Fail fast instead of queueing: a request must not hang because Redis is
    // down, and an undelivered job is sent again by the scheduler.
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 5_000,
    commandTimeout: 5_000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 5_000),
  });
  let reported = false;
  redis.on('error', (error: Error) => {
    if (!reported) console.error('[redis] connection error', error.message);
    reported = true;
  });
  redis.on('ready', () => (reported = false));
  return redis;
}

/** A Redis list used as a FIFO queue: LPUSH here, BRPOP in the worker. */
export class RedisJobDispatcher implements JobDispatcher {
  readonly kind = 'redis' as const;

  constructor(
    readonly redis: Redis = createRedis(),
    private readonly queueName: string = config.redis.queueName,
  ) {}

  async send(envelopes: JobEnvelope[]): Promise<void> {
    await this.redis.lpush(this.queueName, ...envelopes.map((envelope) => JSON.stringify(envelope)));
  }

  depth(): Promise<number> {
    return this.redis.llen(this.queueName);
  }

  async healthy(): Promise<boolean> {
    return this.redis.ping().then((reply) => reply === 'PONG', () => false);
  }

  async close(): Promise<void> {
    this.redis.disconnect();
  }
}
