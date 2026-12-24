import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { JobEnvelope } from '@shade/shared';
import { config, repoRoot } from '../config/env.js';
import type { JobDispatcher } from './dispatcher.js';

/**
 * Development without Redis: runs the real worker once per job. Slower to start
 * than a running worker, but the same engine and the same results.
 */
export class InlineJobDispatcher implements JobDispatcher {
  readonly kind = 'inline' as const;
  private readonly waiting: JobEnvelope[] = [];
  private child: ChildProcess | null = null;
  private closed = false;
  private readonly workerRoot = resolve(repoRoot, 'services/worker');

  async send(envelopes: JobEnvelope[]): Promise<void> {
    this.waiting.push(...envelopes);
    this.next();
  }

  private next(): void {
    if (this.child || this.closed) return;
    const envelope = this.waiting.shift();
    if (!envelope) return;
    const child = spawn(this.python(), ['-m', 'shade_worker', '--stdin'], {
      cwd: this.workerRoot,
      stdio: ['pipe', 'inherit', 'inherit'],
      env: {
        ...process.env,
        API_INTERNAL_URL: `http://127.0.0.1:${config.api.port}`,
        WORKER_SHARED_TOKEN: config.worker.sharedToken,
        STORAGE_LOCAL_ROOT: config.storage.localRoot,
      },
    });
    this.child = child;
    let finished = false;
    const done = (reason: string | null): void => {
      if (finished) return;
      finished = true;
      if (reason) console.error(`[queue:inline] ${envelope.jobId}: ${reason}`);
      this.child = null;
      this.next();
    };
    child.on('error', (error) => done(`could not start the worker (${error.message}). Run "npm run worker:install".`));
    child.on('exit', (code) => done(code === 0 ? null : `the worker exited with code ${code}`));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(JSON.stringify(envelope));
  }

  private python(): string {
    if (config.worker.python) return config.worker.python;
    const venv = ['.venv/Scripts/python.exe', '.venv/bin/python'].map((path) => resolve(this.workerRoot, path));
    return venv.find((path) => existsSync(path)) ?? (process.platform === 'win32' ? 'python' : 'python3');
  }

  async depth(): Promise<number> {
    return this.waiting.length + (this.child ? 1 : 0);
  }

  async healthy(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.child?.kill();
  }
}
