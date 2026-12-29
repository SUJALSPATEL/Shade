import type { JobEnvelope } from '@shade/shared';

/**
 * Delivers envelopes to workers. Delivery is allowed to fail or repeat: the job
 * row decides what runs, and the scheduler sends again what was not picked up.
 */
export interface JobDispatcher {
  readonly kind: 'redis' | 'inline' | 'cloud-run';
  /** Rejects if the envelopes were not accepted. */
  send(envelopes: JobEnvelope[]): Promise<void>;
  /** Envelopes accepted but not yet taken by a worker. */
  depth(): Promise<number>;
  healthy(): Promise<boolean>;
  close(): Promise<void>;
}
