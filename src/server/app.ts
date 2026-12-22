import http from 'node:http';
import path from 'node:path';
import { AiImportService, BackupService, LedgerService } from '../core/index.ts';
import type { GoogleDriveTransport, LlmVisionTransport } from '../core/index.ts';
import {
  GoogleDriveHttpTransport,
  OpenAiVisionTransport,
  resolveClearFlowBackupDir,
  resolveClearFlowDbPath,
  SqliteUnitOfWork,
} from '../infra/index.ts';
import { ClearFlowMcpAdapter } from '../mcp/index.ts';
import { createRequestHandler } from './router.ts';

export interface CreateAppOptions {
  dbPath?: string;
  backupDir?: string;
  host?: string;
  hosts?: string[];
  port?: number;
  staticDir?: string;
  llmTransport?: LlmVisionTransport;
  googleDriveTransport?: GoogleDriveTransport;
  mcpToken?: string;
  seedDefaultCategories?: boolean;
}

export interface ClearFlowApp {
  server: http.Server;
  servers: http.Server[];
  ledgerService: LedgerService;
  aiImportService: AiImportService;
  backupService: BackupService;
  mcpAdapter: ClearFlowMcpAdapter;
  uow: SqliteUnitOfWork;
  port: number;
  baseUrl: string;
  listenUrls: string[];
  start(): Promise<{ host: string; port: number; baseUrl: string; listenUrls: string[] }>;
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

function resolveHosts(options?: CreateAppOptions): string[] {
  const rawList =
    options?.hosts && options.hosts.length > 0
      ? options.hosts
      : (options?.host ?? process.env.HOST ?? '127.0.0.1').split(',');
  const seen = new Set<string>();
  const hosts: string[] = [];
  for (const item of rawList) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      hosts.push(trimmed);
    }
  }
  return hosts.length > 0 ? hosts : ['127.0.0.1'];
}

function listenSingleServer(
  srv: http.Server,
  port: number,
  host: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    if (srv.listening) {
      const addr = srv.address();
      resolve(addr && typeof addr === 'object' ? addr.port : port);
      return;
    }

    const onError = (err: Error): void => {
      srv.off('listening', onListening);
      reject(err);
    };

    const onListening = (): void => {
      srv.off('error', onError);
      const address = srv.address();
      const actualPort = address && typeof address === 'object' ? address.port : port;
      resolve(actualPort);
    };

    srv.once('error', onError);
    srv.once('listening', onListening);
    srv.listen(port, host);
  });
}

function closeSingleServer(srv: http.Server): Promise<void> {
  if (!srv.listening) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    srv.close((err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

export function createApp(options?: CreateAppOptions): ClearFlowApp {
  const dbPath = resolveClearFlowDbPath({ dbPath: options?.dbPath });
  const hosts = resolveHosts(options);
  const primaryHost = hosts[0];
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

  const resolvedBackupDir = resolveClearFlowBackupDir({
    dbPath,
    backupDir: options?.backupDir,
  });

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
  const servers = hosts.map(() => {
    const srv = http.createServer(requestHandler);
    // Allow long-running multi-chunk AI document imports (individual LLM calls still honor timeoutMs)
    srv.requestTimeout = 0;
    return srv;
  });
  const server = servers[0];

  const app: ClearFlowApp = {
    server,
    servers,
    ledgerService,
    aiImportService,
    backupService,
    mcpAdapter,
    uow,
    port: configuredPort,
    baseUrl: formatBaseUrl(primaryHost, configuredPort),
    listenUrls: hosts.map((h) => formatBaseUrl(h, configuredPort)),

    async start(): Promise<{ host: string; port: number; baseUrl: string; listenUrls: string[] }> {
      const actualPort = await listenSingleServer(servers[0], configuredPort, primaryHost);
      try {
        for (let i = 1; i < servers.length; i += 1) {
          await listenSingleServer(servers[i], actualPort, hosts[i]);
        }
      } catch (err) {
        await Promise.allSettled(servers.map((srv) => closeSingleServer(srv)));
        throw err;
      }

      app.port = actualPort;
      app.baseUrl = formatBaseUrl(primaryHost, actualPort);
      app.listenUrls = hosts.map((h) => formatBaseUrl(h, actualPort));
      return {
        host: primaryHost,
        port: actualPort,
        baseUrl: app.baseUrl,
        listenUrls: app.listenUrls,
      };
    },

    async close(): Promise<void> {
      try {
        const results = await Promise.allSettled(servers.map((srv) => closeSingleServer(srv)));
        const firstErr = results.find((r) => r.status === 'rejected');
        if (firstErr && firstErr.status === 'rejected') {
          throw firstErr.reason;
        }
      } finally {
        uow.close();
      }
    },
  };

  return app;
}
