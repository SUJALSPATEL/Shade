import { config } from '../config/env.js';
import type { JobDispatcher } from './dispatcher.js';
import { InlineJobDispatcher } from './inline.js';
import { ModalJobDispatcher } from './modal.js';
import { RedisJobDispatcher } from './redis.js';

export function createDispatcher(): JobDispatcher {
  if (config.redis.driver === 'redis') return new RedisJobDispatcher();
  if (config.redis.driver === 'modal') return new ModalJobDispatcher();
  if (config.isProduction) {
    throw new Error('QUEUE_DRIVER=inline is for development. Select modal or redis in production.');
  }
  return new InlineJobDispatcher();
}

export type { JobDispatcher };
