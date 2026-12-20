import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { AiImportService, BackupService, LedgerService } from '../core/index.ts';
import {
  GoogleDriveHttpTransport,
  OpenAiVisionTransport,
  SqliteUnitOfWork,
} from '../infra/index.ts';
import { ClearFlowMcpAdapter } from './adapter.ts';
import { handleMcpJsonRpcMessage } from './protocol.ts';

function resolveDefaultDbPath(): string {
  const fromEnv = process.env.CLEARFLOW_DB_PATH?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  return path.resolve(import.meta.dirname, '../../data/clearflow.db');
}

function resolveDefaultBackupDir(dbPath: string): string {
  const fromEnv = process.env.CLEARFLOW_BACKUP_DIR?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const isMemory = dbPath === ':memory:' || dbPath.startsWith('file::memory:');
  return isMemory
    ? path.join(os.tmpdir(), 'clearflow-memory-backups')
    : path.join(path.dirname(path.resolve(dbPath)), 'backups');
}

async function main(): Promise<void> {
  const dbPath = resolveDefaultDbPath();
  const backupDir = resolveDefaultBackupDir(dbPath);

  const uow = new SqliteUnitOfWork(dbPath);
  const ledgerService = new LedgerService(uow);
  ledgerService.ensureDefaultCategories();

  const aiImportService = new AiImportService(uow, new OpenAiVisionTransport(), {
    requireLlmConfig: true,
  });
  const backupService = new BackupService(uow, {
    backupDir,
    googleDriveTransport: new GoogleDriveHttpTransport(),
  });
  const adapter = new ClearFlowMcpAdapter({
    uow,
    ledgerService,
    aiImportService,
    backupService,
  });

  process.stderr.write(`[clearflow-mcp] Ready on stdio (db: ${dbPath})\n`);

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  // Process messages sequentially so mutations execute in strict arrival order
  let queue: Promise<void> = Promise.resolve();

  const writeResponse = (payload: unknown): void => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    queue = queue.then(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        writeResponse({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON' },
        });
        return;
      }

      if (Array.isArray(parsed)) {
        const responses = [];
        for (const item of parsed) {
          const res = await handleMcpJsonRpcMessage(adapter, item);
          if (res !== null) {
            responses.push(res);
          }
        }
        if (responses.length > 0) {
          writeResponse(responses);
        }
        return;
      }

      const res = await handleMcpJsonRpcMessage(adapter, parsed);
      if (res !== null) {
        writeResponse(res);
      }
    });
  });

  const shutdown = (): void => {
    rl.close();
    void queue.finally(() => {
      uow.close();
      process.exit(0);
    });
  };

  rl.on('close', () => {
    void queue.finally(() => {
      uow.close();
    });
  });

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(
    `[clearflow-mcp] Fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
