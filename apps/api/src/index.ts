import { config } from './config/env.js';
import { closePool } from './db/client.js';
import { createDispatcher } from './queue/index.js';
import { RedisJobDispatcher } from './queue/redis.js';
import { buildServer } from './server.js';
import { startScheduler } from './services/scheduler.js';

async function main(): Promise<void> {
  const dispatcher = createDispatcher();
  const app = await buildServer({
    dispatcher,
    ...(dispatcher instanceof RedisJobDispatcher ? { redis: dispatcher.redis } : {}),
  });
  const scheduler = startScheduler(dispatcher, app.log);

  let stopping = false;
  /** Stops taking work, lets requests and the current tick finish, then closes connections. */
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'Shutting down');
    for (const close of [() => app.close(), () => scheduler.stop(), () => dispatcher.close(), closePool]) {
      await close().catch((error: unknown) => app.log.error({ err: error }, 'Error while shutting down'));
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => app.log.error({ err: reason }, 'Unhandled promise rejection'));

  // Both address families. Listening on IPv4 alone makes every "localhost" call
  // wait two seconds on Windows, where the name resolves to ::1 first.
  await app.listen({ port: config.api.port, host: '::' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EAFNOSUPPORT' && error.code !== 'EADDRNOTAVAIL') throw error;
    return app.listen({ port: config.api.port, host: '0.0.0.0' });
  });
  if (dispatcher.kind === 'inline') {
    app.log.warn('QUEUE_DRIVER=inline: this process starts the Python worker once per job. For development only.');
  }
}

main().catch((error: unknown) => {
  console.error('Failed to start:', error instanceof Error ? error.message : error);
  process.exit(1);
});
