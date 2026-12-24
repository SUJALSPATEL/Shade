import type { Redis } from 'ioredis';
import type { JobDispatcher } from '../queue/dispatcher.js';

/** What routes need from outside. Passed in, so tests can supply their own. */
export interface AppDeps {
  dispatcher: JobDispatcher;
  /** Shares rate limits between API instances. */
  redis?: Redis;
}
