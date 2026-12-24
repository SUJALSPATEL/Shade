import { config } from '../config/env.js';
import type { JobDispatcher } from './dispatcher.js';
import { InlineJobDispatcher } from './inline.js';
import { RedisJobDispatcher } from './redis.js';

export function createDispatcher(): JobDispatcher {
  if (config.redis.driver === 'redis') return new RedisJobDispatcher();
  if (config.isProduction) {
    throw new Error('QUEUE_DRIVER=inline is for development. Set QUEUE_DRIVER=redis and run the worker service.');
  }
  return new InlineJobDispatcher();
}

export type { JobDispatcher };
