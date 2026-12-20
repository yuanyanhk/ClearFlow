import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AiImportService, BackupService, LedgerService } from '../core/index.ts';
import type { GoogleDriveTransport, LlmVisionTransport } from '../core/index.ts';
import {
  GoogleDriveHttpTransport,
  OpenAiVisionTransport,
  SqliteUnitOfWork,
} from '../infra/index.ts';
import { ClearFlowMcpAdapter } from '../mcp/index.ts';
import { createRequestHandler } from './router.ts';

export interface CreateAppOptions {
  dbPath?: string;
  backupDir?: string;
  host?: string;
  port?: number;
  staticDir?: string;
  llmTransport?: LlmVisionTransport;
  googleDriveTransport?: GoogleDriveTransport;
  mcpToken?: string;
  seedDefaultCategories?: boolean;
}

export interface ClearFlowApp {
  server: http.Server;
  ledgerService: LedgerService;
  aiImportService: AiImportService;
  backupService: BackupService;
  mcpAdapter: ClearFlowMcpAdapter;
  uow: SqliteUnitOfWork;
  port: number;
  baseUrl: string;
  start(): Promise<{ host: string; port: number; baseUrl: string }>;
  close(): Promise<void>;
}

function resolvePort(explicitPort?: number): number {
  if (explicitPort !== undefined) {
    return explicitPort;
  }
  const envPort = process.env.PORT;
  if (envPort !== undefined && envPort.trim() !== '') {
    const parsed = Number(envPort);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
      return parsed;
    }
  }
  return 3000;
}

function formatBaseUrl(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${formattedHost}:${port}`;
}

export function createApp(options?: CreateAppOptions): ClearFlowApp {
  const dbPath = options?.dbPath ?? process.env.CLEARFLOW_DB_PATH ?? './data/clearflow.db';
  const host = options?.host ?? process.env.HOST ?? '127.0.0.1';
  const configuredPort = resolvePort(options?.port);
  const staticDir = options?.staticDir ?? path.resolve('dist/web');

  const uow = new SqliteUnitOfWork(dbPath);
  const ledgerService = new LedgerService(uow);
  if (options?.seedDefaultCategories !== false) {
    ledgerService.ensureDefaultCategories();
  }

  const llmTransport = options?.llmTransport ?? new OpenAiVisionTransport();
  const aiImportService = new AiImportService(uow, llmTransport, {
    requireLlmConfig: !options?.llmTransport,
  });

  const isMemoryDb = dbPath === ':memory:' || dbPath.startsWith('file::memory:');
  const resolvedBackupDir =
    options?.backupDir ??
    process.env.CLEARFLOW_BACKUP_DIR ??
    (isMemoryDb
      ? path.join(os.tmpdir(), 'clearflow-memory-backups')
      : path.join(path.dirname(path.resolve(dbPath)), 'backups'));

  const googleDriveTransport = options?.googleDriveTransport ?? new GoogleDriveHttpTransport();
  const backupService = new BackupService(uow, {
    backupDir: resolvedBackupDir,
    googleDriveTransport,
  });
  const mcpAdapter = new ClearFlowMcpAdapter({
    uow,
    ledgerService,
    aiImportService,
    backupService,
  });
  const mcpToken = (options?.mcpToken ?? process.env.CLEARFLOW_MCP_TOKEN ?? '').trim() || undefined;

  const requestHandler = createRequestHandler({
    uow,
    ledgerService,
    aiImportService,
    backupService,
    mcpAdapter,
    mcpToken,
    staticDir,
  });
  const server = http.createServer(requestHandler);
  // Allow long-running multi-chunk AI document imports (individual LLM calls still honor timeoutMs)
  server.requestTimeout = 0;

  const app: ClearFlowApp = {
    server,
    ledgerService,
    aiImportService,
    backupService,
    mcpAdapter,
    uow,
    port: configuredPort,
    baseUrl: formatBaseUrl(host, configuredPort),

    start(): Promise<{ host: string; port: number; baseUrl: string }> {
      return new Promise((resolve, reject) => {
        if (server.listening) {
          resolve({ host, port: app.port, baseUrl: app.baseUrl });
          return;
        }

        const onError = (err: Error): void => {
          server.off('listening', onListening);
          reject(err);
        };

        const onListening = (): void => {
          server.off('error', onError);
          const address = server.address();
          const actualPort =
            address && typeof address === 'object' ? address.port : configuredPort;
          app.port = actualPort;
          app.baseUrl = formatBaseUrl(host, actualPort);
          resolve({ host, port: actualPort, baseUrl: app.baseUrl });
        };

        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(configuredPort, host);
      });
    },

    async close(): Promise<void> {
      try {
        if (server.listening) {
          await new Promise<void>((resolve, reject) => {
            server.close((err) => {
              if (err) {
                reject(err);
              } else {
                resolve();
              }
            });
          });
        }
      } finally {
        uow.close();
      }
    },
  };

  return app;
}
