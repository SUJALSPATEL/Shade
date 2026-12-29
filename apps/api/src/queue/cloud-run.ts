import type { JobEnvelope } from '@shade/shared';
import { config } from '../config/env.js';
import type { JobDispatcher } from './dispatcher.js';

const METADATA_TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

interface CloudRunDispatcherOptions {
  project: string;
  region: string;
  job: string;
  tasksLocation: string;
  tasksQueue: string;
  apiUrl: string;
  workerToken: string;
  fetcher: typeof fetch;
}

/** Starts one Cloud Run Job execution for each accepted database job envelope. */
export class CloudRunJobDispatcher implements JobDispatcher {
  readonly kind = 'cloud-run' as const;
  private token: { value: string; expiresAt: number } | null = null;
  private readonly options: CloudRunDispatcherOptions;

  constructor(options: Partial<CloudRunDispatcherOptions> = {}) {
    this.options = {
      project: config.redis.cloudRun.project,
      region: config.redis.cloudRun.region,
      job: config.redis.cloudRun.job,
      tasksLocation: config.redis.cloudRun.tasksLocation,
      tasksQueue: config.redis.cloudRun.tasksQueue,
      apiUrl: config.api.publicUrl,
      workerToken: config.worker.sharedToken,
      fetcher: fetch,
      ...options,
    };
  }

  /** Persist a delayed maintenance request so ordinary retries need no idle API timer. */
  async scheduleRetryRecovery(delaySeconds: number): Promise<void> {
    const token = await this.accessToken();
    const { project, tasksLocation, tasksQueue } = this.options;
    const endpoint = `https://cloudtasks.googleapis.com/v2/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(tasksLocation)}/queues/${encodeURIComponent(tasksQueue)}/tasks`;
    const due = new Date(Date.now() + delaySeconds * 1000);
    const body = Buffer.from('{}').toString('base64');
    const response = await this.options.fetcher(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        task: {
          scheduleTime: due.toISOString(),
          httpRequest: {
            httpMethod: 'POST',
            url: `${this.options.apiUrl}/api/internal/maintenance/tick`,
            headers: { 'content-type': 'application/json', 'x-worker-token': this.options.workerToken },
            body,
          },
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Cloud Tasks retry scheduling failed with HTTP ${response.status}`);
  }

  async send(envelopes: JobEnvelope[]): Promise<void> {
    const token = await this.accessToken();
    const { project, region, job } = this.options;
    const endpoint = `https://run.googleapis.com/v2/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(region)}/jobs/${encodeURIComponent(job)}:run`;
    for (const envelope of envelopes) {
      const response = await this.options.fetcher(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ overrides: { containerOverrides: [{ args: ['--job-id', envelope.jobId] }] } }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Cloud Run Job dispatch failed with HTTP ${response.status}`);
    }
  }

  depth(): Promise<number> { return Promise.resolve(0); }
  healthy(): Promise<boolean> { return Promise.resolve(true); }
  async close(): Promise<void> {}

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const response = await this.options.fetcher(METADATA_TOKEN_URL, {
      headers: { 'metadata-flavor': 'Google' }, signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Could not obtain the Cloud Run service identity token (HTTP ${response.status})`);
    const body = await response.json() as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== 'string' || typeof body.expires_in !== 'number') {
      throw new Error('The Cloud Run service identity returned a malformed token response');
    }
    this.token = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return body.access_token;
  }
}
