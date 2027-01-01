import type { FastifyBaseLogger } from 'fastify';
import { purgeExpiredSessions } from '../auth/sessions.js';
import { config } from '../config/env.js';
import { findDocumentsOfExpiredSessions } from '../db/repositories/documents.js';
import { deleteTicket, listExpiredTickets } from '../db/repositories/tickets.js';
import { releaseAccountStorageReservation } from '../db/repositories/storage-usage.js';
import { withTransaction } from '../db/client.js';
import type { JobDispatcher } from '../queue/dispatcher.js';
import { getStorage } from '../storage/index.js';
import { dispatchDue, recoverExpiredLeases, scheduleNextRetry } from './jobs.js';
import { deleteDocument, sweepSources } from './sources.js';

export interface TickReport {
  recovered: number;
  dispatched: number;
  failedSteps: string[];
  sourcesDeleted?: number;
  uploadsDeleted?: number;
  sessionsDeleted?: number;
}

const HOUSEKEEPING_INTERVAL_MS = 60_000;

/**
 * Keeps the system moving without anyone asking: retries that have come due,
 * jobs whose worker died, deliveries Redis lost, and files past their retention.
 *
 * Rows are locked while handled, so any number of API instances can run this.
 * Where the API scales to zero, call POST /api/internal/maintenance/tick from a
 * cron job instead and set SCHEDULER_INTERVAL_SECONDS=0.
 */
export async function runMaintenance(
  dispatcher: JobDispatcher,
  log: FastifyBaseLogger,
  options: { housekeeping: boolean },
): Promise<TickReport> {
  const failedSteps: string[] = [];
  // One failing step must not stop the others.
  const step = async (name: string, run: () => Promise<number>): Promise<number> => {
    try {
      return await run();
    } catch (error) {
      failedSteps.push(name);
      log.error({ err: error, step: name }, 'Maintenance step failed');
      return 0;
    }
  };
  const report: TickReport = {
    recovered: await step('recover', recoverExpiredLeases),
    dispatched: await step('dispatch', () => dispatchDue(dispatcher)),
    failedSteps,
  };
  await step('schedule', () => scheduleNextRetry(dispatcher));
  if (options.housekeeping) {
    report.sourcesDeleted = await step('sources', () => sweepSources());
    report.uploadsDeleted = await step('uploads', async () => {
      let removed = 0;
      for (const ticket of await listExpiredTickets(200)) {
        if (!ticket.document_id) {
          try {
            await getStorage().delete(ticket.storage_key);
          } catch {
            continue; // Keep the ticket and reservation so the next sweep retries.
          }
        }
        await withTransaction(async (tx) => {
          const deleted = await deleteTicket(ticket.id, tx);
          if (deleted && !deleted.document_id) {
            await releaseAccountStorageReservation(deleted.owner_user_id, Number(deleted.declared_bytes), tx);
          }
          if (deleted) removed += 1;
        });
      }
      return removed;
    });
    report.sessionsDeleted = await step('sessions', async () => {
      for (const { id, sessionId } of await findDocumentsOfExpiredSessions(50)) {
        await deleteDocument(id, { userId: null, sessionId });
      }
      return purgeExpiredSessions();
    });
  }
  if (Object.values(report).some((count) => count > 0)) log.info({ ...report }, 'Maintenance');
  return report;
}

export function startScheduler(dispatcher: JobDispatcher, log: FastifyBaseLogger): { stop(): Promise<void> } {
  const interval = config.jobs.schedulerIntervalMs;
  if (interval === 0) return { stop: async () => undefined };
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();
  let lastHousekeeping = 0;

  const tick = (): void => {
    const housekeeping = Date.now() - lastHousekeeping >= HOUSEKEEPING_INTERVAL_MS;
    if (housekeeping) lastHousekeeping = Date.now();
    running = runMaintenance(dispatcher, log, { housekeeping }).finally(() => {
      if (!stopped) timer = setTimeout(tick, interval);
    });
  };
  timer = setTimeout(tick, interval);
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
