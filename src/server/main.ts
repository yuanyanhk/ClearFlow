import { createApp } from './app.ts';

async function main(): Promise<void> {
  const app = createApp({
    host: process.env.HOST?.trim() || '0.0.0.0',
  });
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      console.error(`Failed to shut down cleanly on ${signal}:`, err);
      process.exit(1);
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  await app.start();
  console.log(`ClearFlow running at ${app.listenUrls.join(', ')} (db: ${app.uow.dbPath})`);
}

main().catch((err) => {
  console.error('Failed to start ClearFlow server:', err);
  process.exit(1);
});
