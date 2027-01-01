import { Worker } from 'node:worker_threads';
import type { JobEnvelope } from '@shade/shared';
import { config } from '../config/env.js';
import type { JobDispatcher } from './dispatcher.js';
import type { ModalCall, ModalResult, ModalSettings } from './modal-thread.js';

/** Function names in services/worker/modal_app.py. */
const RUN_JOB = 'run_job';
const RECOVER_AFTER = 'recover_after';

/** Covers loading the SDK, signing in, the look-up and the calls, with the SDK's own retries. */
const DISPATCH_TIMEOUT_MS = 20_000;

export type ModalFailure = 'not_deployed' | 'unauthorized' | 'unavailable' | 'failed';

export class ModalDispatchError extends Error {
  constructor(readonly reason: ModalFailure, message: string) {
    super(message);
    this.name = 'ModalDispatchError';
  }
}

/** gRPC status codes, as the SDK reports them. */
const DEADLINE_EXCEEDED = 4;
const PERMISSION_DENIED = 7;
const UNAVAILABLE = 14;
const UNAUTHENTICATED = 16;

function toDispatchError(call: ModalCall, { name, message, code }: { name: string; message: string; code: number | null }): ModalDispatchError {
  const reason: ModalFailure =
    name === 'NotFoundError' ? 'not_deployed'
    : code === UNAUTHENTICATED || code === PERMISSION_DENIED ? 'unauthorized'
    : code === DEADLINE_EXCEEDED || code === UNAVAILABLE ? 'unavailable'
    : 'failed';
  return new ModalDispatchError(reason, `Modal did not accept ${call.functionName}: ${message}`);
}

/**
 * Runs one batch of calls in a thread of its own and then ends the thread.
 *
 * `ModalClient.close()` (0.12) leaves its connection open, and the connection
 * pings Modal every 30 seconds for as long as the process lives. A host that
 * puts an idle service to sleep, as Railway does, would never see it idle.
 * Ending the thread closes the connection whatever state the call is in, and
 * gives back the memory the SDK takes.
 */
export async function runModalThread(
  settings: ModalSettings, calls: ModalCall[], timeoutMs: number = DISPATCH_TIMEOUT_MS,
): Promise<ModalResult[]> {
  const thread = new Worker(new URL('./modal-thread.ts', import.meta.url), { workerData: { modal: { settings, calls } } });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<ModalResult[]>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new ModalDispatchError('unavailable', `Modal did not answer within ${timeoutMs / 1000} seconds.`)), timeoutMs,
      );
      thread.once('message', resolve);
      thread.once('error', (error) => reject(new ModalDispatchError('failed', `The Modal client failed: ${error.message}`)));
      thread.once('exit', (code) => reject(new ModalDispatchError('failed', `The Modal client ended early with code ${code}.`)));
    });
  } finally {
    clearTimeout(timer);
    await thread.terminate();
  }
}

type Run = (calls: ModalCall[]) => Promise<ModalResult[]>;
type Log = (level: 'info' | 'error', fields: Record<string, unknown>, message: string) => void;

const logJson: Log = (level, fields, message) =>
  console[level](JSON.stringify({ level: level === 'info' ? 30 : 50, time: Date.now(), ...fields, msg: message }));

/**
 * Starts one Modal function call per job and returns as soon as Modal has taken
 * it. Holds no connection between calls and runs no timer.
 */
export class ModalJobDispatcher implements JobDispatcher {
  readonly kind = 'modal' as const;
  private waiting: Array<{ call: ModalCall; resolve(result: ModalResult): void; reject(error: unknown): void }> = [];
  private running: Promise<void> | null = null;

  constructor(
    private readonly run: Run = (calls) => runModalThread(config.modal, calls),
    private readonly log: Log = logJson,
  ) {}

  async send(envelopes: JobEnvelope[]): Promise<void> {
    await this.spawn(envelopes.map(({ jobId, attempt }) => ({
      call: { functionName: RUN_JOB, args: [jobId] }, about: { jobId, attempt },
    })));
  }

  async scheduleRetryRecovery(delaySeconds: number): Promise<void> {
    const seconds = Math.max(0, Math.ceil(delaySeconds));
    await this.spawn([{ call: { functionName: RECOVER_AFTER, args: [seconds] }, about: { delaySeconds: seconds } }]);
  }

  /** Rejects if any call was refused. Sending an accepted job again is harmless: the lease lets one worker run it. */
  private async spawn(requests: Array<{ call: ModalCall; about: Record<string, unknown> }>): Promise<void> {
    const outcomes = await Promise.allSettled(requests.map(async ({ call, about }) => {
      try {
        const result = await this.enqueue(call);
        if ('error' in result) throw toDispatchError(call, result.error);
        this.log('info', { ...about, modalFunction: call.functionName, functionCallId: result.functionCallId }, 'Modal call started');
      } catch (error) {
        const { reason, message } = error as Partial<ModalDispatchError>;
        this.log('error', { ...about, modalFunction: call.functionName, reason: reason ?? 'failed', error: message }, 'Modal call not started');
        throw error;
      }
    }));
    const refused = outcomes.find((outcome) => outcome.status === 'rejected');
    if (refused) throw refused.reason;
  }

  /** Calls that arrive while a batch is running share the next one, so there is never more than one thread. */
  private enqueue(call: ModalCall): Promise<ModalResult> {
    return new Promise((resolve, reject) => {
      this.waiting.push({ call, resolve, reject });
      this.running ??= this.drain().finally(() => (this.running = null));
    });
  }

  private async drain(): Promise<void> {
    await Promise.resolve(); // lets the calls of one send() gather first
    while (this.waiting.length > 0) {
      const batch = this.waiting;
      this.waiting = [];
      try {
        const results = await this.run(batch.map(({ call }) => call));
        batch.forEach(({ resolve, reject }, index) => {
          const result = results[index];
          if (result) resolve(result);
          else reject(new ModalDispatchError('failed', 'Modal gave no answer for this call.'));
        });
      } catch (error) {
        for (const { reject } of batch) reject(error);
      }
    }
  }

  /** Modal keeps its own queue; what it holds is not ours to count. */
  async depth(): Promise<number> {
    return this.waiting.length;
  }

  /** Settings are checked at startup. Asking Modal here would keep an idle service awake. */
  async healthy(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    await this.running;
  }
}
