import { config } from '../config/env.js';
import type { JobDispatcher } from './dispatcher.js';
import { InlineJobDispatcher } from './inline.js';
import { RedisJobDispatcher } from './redis.js';
import { CloudRunJobDispatcher } from './cloud-run.js';

export function createDispatcher(): JobDispatcher {
  if (config.redis.driver === 'redis') return new RedisJobDispatcher();
  if (config.redis.driver === 'cloud-run') {
    if (!config.redis.cloudRun.project || !config.redis.cloudRun.job) {
      throw new Error('GCP_RUN_PROJECT and GCP_RUN_JOB are required when QUEUE_DRIVER=cloud-run.');
    }
    return new CloudRunJobDispatcher();
  }
  if (config.isProduction) {
    throw new Error('QUEUE_DRIVER=inline is for development. Select cloud-run or redis in production.');
  }
  return new InlineJobDispatcher();
}

export type { JobDispatcher };
