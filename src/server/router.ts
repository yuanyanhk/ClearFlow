import fs from 'node:fs/promises';
import type http from 'node:http';
import path from 'node:path';
import {
  ClearFlowError,
  isValidCategoryType,
  isValidTransactionType,
  statusForErrorCode,
} from '../core/index.ts';
import type {
  AiImportService,
  BackupService,
  CategoryType,
  ConfirmPendingItemInput,
  CreateAccountInput,
  CreateBackupInput,
  CreateCategoryInput,
  CreateTransactionInput,
  LedgerService,
  PendingItemStatus,
  RecognizeDocumentInput,
  RecognizeScreenshotInput,
  SaveAiPromptPresetInput,
  TransactionFilter,
  UpdateAccountInput,
  UpdateBackupSettingsInput,
  UpdateCategoryInput,
  UpdateLlmSettingsInput,
  UpdatePendingItemInput,
  UpdateTransactionInput,
} from '../core/index.ts';
import {
  exportLedgerToCsv,
  exportLedgerToXlsx,
  importSuishoujiXlsx,
} from '../infra/index.ts';
import type { SqliteUnitOfWork } from '../infra/index.ts';
import { handleMcpJsonRpcMessage } from '../mcp/index.ts';
import type { ClearFlowMcpAdapter } from '../mcp/index.ts';

const DEFAULT_JSON_BODY_LIMIT_BYTES = 14 * 1024 * 1024; // 14 MB (fits 10 MB base64 image)
const SUISHOUJI_BODY_LIMIT_BYTES = 15 * 1024 * 1024; // 15 MB

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

export interface RouterDeps {
  uow: SqliteUnitOfWork;
  ledgerService: LedgerService;
  aiImportService: AiImportService;
  backupService: BackupService;
  mcpAdapter: ClearFlowMcpAdapter;
  mcpToken?: string;
  staticDir: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sendHtml(res: http.ServerResponse, statusCode: number, html: string): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(html, 'utf8'));
  res.end(html);
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));
  res.end(body);
}

function sendNoContent(res: http.ServerResponse): void {
  res.statusCode = 204;
  res.end();
}

function sendError(res: http.ServerResponse, err: unknown): void {
  if (err instanceof ClearFlowError) {
    sendJson(res, statusForErrorCode(err.code), {
      error: {
        code: err.code,
        message: err.message,
      },
    });
    return;
  }

  const message = err instanceof Error ? err.message : 'Internal server error';
  sendJson(res, 500, {
    error: {
      code: 'INTERNAL_ERROR',
      message,
    },
  });
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ClearFlowError('VALIDATION_ERROR', 'Malformed URL path parameter');
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseConfirmItemInput(
  raw: Record<string, unknown>,
  labelPrefix = '',
): ConfirmPendingItemInput {
  const input: ConfirmPendingItemInput = {};
  if (raw.rememberRule !== undefined) {
    if (typeof raw.rememberRule !== 'boolean') {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `${labelPrefix}rememberRule must be a boolean`,
      );
    }
    input.rememberRule = raw.rememberRule;
  }
  if (raw.approveNewCategory !== undefined) {
    if (typeof raw.approveNewCategory !== 'boolean') {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `${labelPrefix}approveNewCategory must be a boolean`,
      );
    }
    input.approveNewCategory = raw.approveNewCategory;
  }
  return input;
}

async function readJsonBody<T = Record<string, unknown>>(
  req: http.IncomingMessage,
  maxBytes: number,
  allowEmpty = false,
): Promise<T> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.resume();
      throw new ClearFlowError(
        'PAYLOAD_TOO_LARGE',
        `Request payload exceeds maximum allowed size of ${maxBytes} bytes`,
      );
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = false;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      exceeded = true;
      // Drain remaining stream bytes before replying 413 so HTTP clients receive a clean response
      continue;
    }
    chunks.push(buf);
  }

  if (exceeded) {
    throw new ClearFlowError(
      'PAYLOAD_TOO_LARGE',
      `Request payload exceeds maximum allowed size of ${maxBytes} bytes`,
    );
  }

  const rawText = Buffer.concat(chunks).toString('utf8').trim();
  if (!rawText) {
    if (allowEmpty) {
      return {} as T;
    }
    throw new ClearFlowError('VALIDATION_ERROR', 'Request body must be a JSON object');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ClearFlowError('VALIDATION_ERROR', 'Invalid JSON request body');
  }

  if (!isPlainObject(parsed)) {
    throw new ClearFlowError('VALIDATION_ERROR', 'Request body must be a JSON object');
  }

  return parsed as T;
}

function parseNonNegativeIntParam(raw: string | null, name: string): number | undefined {
  if (raw === null || raw.trim() === '') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new ClearFlowError('VALIDATION_ERROR', `${name} must be a non-negative integer`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    throw new ClearFlowError('VALIDATION_ERROR', `${name} must be a safe integer`);
  }
  return value;
}

function parseTransactionFilter(
  searchParams: URLSearchParams,
  options: { includePagination: boolean },
): TransactionFilter {
  const filter: TransactionFilter = {};

  const startDate = searchParams.get('startDate')?.trim();
  if (startDate) {
    filter.startDate = startDate;
  }

  const endDate = searchParams.get('endDate')?.trim();
  if (endDate) {
    filter.endDate = endDate;
  }

  const rawType = searchParams.get('type')?.trim();
  if (rawType) {
    if (!isValidTransactionType(rawType)) {
      throw new ClearFlowError('VALIDATION_ERROR', `Invalid transaction type: "${rawType}"`);
    }
    filter.type = rawType;
  }

  const accountId = searchParams.get('accountId')?.trim();
  if (accountId) {
    filter.accountId = accountId;
  }

  const categoryId = searchParams.get('categoryId')?.trim();
  if (categoryId) {
    filter.categoryId = categoryId;
  }

  const currency = searchParams.get('currency')?.trim();
  if (currency) {
    filter.currency = currency;
  }

  const search = searchParams.get('search')?.trim();
  if (search) {
    filter.search = search;
  }

  if (options.includePagination) {
    const limit = parseNonNegativeIntParam(searchParams.get('limit'), 'limit');
    if (limit !== undefined) {
      filter.limit = limit;
    }
    const offset = parseNonNegativeIntParam(searchParams.get('offset'), 'offset');
    if (offset !== undefined) {
      filter.offset = offset;
    }
  }

  return filter;
}

function decodeBase64Payload(raw: unknown): Buffer {
  if (typeof raw !== 'string') {
    throw new ClearFlowError('VALIDATION_ERROR', 'contentBase64 must be a base64 string');
  }
  const clean = raw.trim().replace(/\s+/g, '');
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw new ClearFlowError('VALIDATION_ERROR', 'Invalid base64 payload in contentBase64');
  }
  const buf = Buffer.from(clean, 'base64');
  if (buf.length === 0) {
    throw new ClearFlowError('VALIDATION_ERROR', 'Decoded file payload is empty');
  }
  return buf;
}

function isPathInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function tryReadStaticFile(filePath: string): Promise<Buffer | null> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      return null;
    }
    return await fs.readFile(filePath);
  } catch {
    return null;
  }
}

async function serveStaticSpa(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  staticDir: string,
  pathname: string,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    sendJson(res, 404, {
      error: {
        code: 'NOT_FOUND',
        message: `Route not found: ${method} ${pathname}`,
      },
    });
    return;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Bad Request');
    return;
  }

  const resolvedStaticDir = path.resolve(staticDir);
  const relPath = decodedPath.replace(/^\/+/, '');
  let targetPath =
    relPath === ''
      ? path.join(resolvedStaticDir, 'index.html')
      : path.resolve(resolvedStaticDir, relPath);

  if (!isPathInsideDir(resolvedStaticDir, targetPath)) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Forbidden');
    return;
  }

  let content = await tryReadStaticFile(targetPath);
  if (!content) {
    // SPA fallback to index.html for non-/api routes
    targetPath = path.join(resolvedStaticDir, 'index.html');
    content = await tryReadStaticFile(targetPath);
  }

  if (!content) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not Found');
    return;
  }

  const ext = path.extname(targetPath).toLowerCase();
  const mimeType = MIME_TYPES[ext] ?? 'application/octet-stream';
  res.statusCode = 200;
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Content-Length', content.length);
  if (method === 'HEAD') {
    res.end();
    return;
  }
  res.end(content);
}

export function createRequestHandler(deps: RouterDeps): http.RequestListener {
  const { uow, ledgerService, aiImportService, backupService, mcpAdapter, mcpToken, staticDir } =
    deps;

  return async (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendJson(res, 400, {
        error: { code: 'VALIDATION_ERROR', message: 'Invalid request URL' },
      });
      return;
    }

    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    // Streamable HTTP MCP endpoint (/mcp)
    if (pathname === '/mcp') {
      if (mcpToken) {
        const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
        if (authHeader !== `Bearer ${mcpToken}`) {
          sendJson(res, 401, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32001, message: 'Unauthorized: invalid or missing Bearer token' },
          });
          return;
        }
      }

      if (method === 'GET') {
        sendJson(res, 200, {
          name: 'clearflow-mcp',
          version: '1.0.0',
          transport: 'streamable-http',
          endpoint: '/mcp',
          resourcesCount: mcpAdapter.listResources().length,
          toolsCount: mcpAdapter.listTools().length,
        });
        return;
      }

      if (method !== 'POST') {
        res.statusCode = 405;
        res.setHeader('Allow', 'GET, POST');
        res.end();
        return;
      }

      try {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > DEFAULT_JSON_BODY_LIMIT_BYTES) {
            sendJson(res, 413, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32600, message: 'MCP payload too large' },
            });
            return;
          }
          chunks.push(buf);
        }
        const rawText = Buffer.concat(chunks).toString('utf8').trim();
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON' },
          });
          return;
        }

        if (Array.isArray(parsed)) {
          const responses = [];
          for (const item of parsed) {
            const rpcRes = await handleMcpJsonRpcMessage(mcpAdapter, item);
            if (rpcRes !== null) {
              responses.push(rpcRes);
            }
          }
          if (responses.length === 0) {
            res.statusCode = 202;
            res.end();
            return;
          }
          sendJson(res, 200, responses);
          return;
        }

        const rpcRes = await handleMcpJsonRpcMessage(mcpAdapter, parsed);
        if (rpcRes === null) {
          res.statusCode = 202;
          res.end();
          return;
        }
        sendJson(res, 200, rpcRes);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 500, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message },
        });
      }
      return;
    }

    if (!pathname.startsWith('/api/') && pathname !== '/api') {
      try {
        await serveStaticSpa(req, res, staticDir, pathname);
      } catch (err) {
        sendError(res, err);
      }
      return;
    }

    try {
      // Health
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, dbPath: uow.dbPath });
        return;
      }

      // Accounts
      if (method === 'GET' && pathname === '/api/accounts') {
        const includeArchived = url.searchParams.get('includeArchived') === 'true';
        sendJson(res, 200, ledgerService.listAccounts({ includeArchived }));
        return;
      }

      if (method === 'POST' && pathname === '/api/accounts') {
        const body = await readJsonBody<CreateAccountInput>(req, DEFAULT_JSON_BODY_LIMIT_BYTES);
        const created = ledgerService.createAccount(body);
        sendJson(res, 201, created);
        return;
      }

      const accountPatchMatch = /^\/api\/accounts\/([^/]+)$/.exec(pathname);
      if (method === 'PATCH' && accountPatchMatch?.[1]) {
        const id = decodePathParam(accountPatchMatch[1]);
        const body = await readJsonBody<UpdateAccountInput>(req, DEFAULT_JSON_BODY_LIMIT_BYTES);
        const updated = ledgerService.updateAccount(id, body);
        sendJson(res, 200, updated);
        return;
      }

      // Categories
      if (method === 'GET' && pathname === '/api/categories') {
        const rawType = url.searchParams.get('type')?.trim();
        let type: CategoryType | undefined;
        if (rawType) {
          if (!isValidCategoryType(rawType)) {
            throw new ClearFlowError('VALIDATION_ERROR', `Invalid category type: "${rawType}"`);
          }
          type = rawType;
        }
        const includeArchived = url.searchParams.get('includeArchived') === 'true';
        sendJson(res, 200, ledgerService.listCategories({ type, includeArchived }));
        return;
      }

      if (method === 'POST' && pathname === '/api/categories') {
        const body = await readJsonBody<CreateCategoryInput>(req, DEFAULT_JSON_BODY_LIMIT_BYTES);
        const created = ledgerService.createCategory(body);
        sendJson(res, 201, created);
        return;
      }

      const categoryPatchMatch = /^\/api\/categories\/([^/]+)$/.exec(pathname);
      if (method === 'PATCH' && categoryPatchMatch?.[1]) {
        const id = decodePathParam(categoryPatchMatch[1]);
        const body = await readJsonBody<UpdateCategoryInput>(req, DEFAULT_JSON_BODY_LIMIT_BYTES);
        const updated = ledgerService.updateCategory(id, body);
        sendJson(res, 200, updated);
        return;
      }

      // Transactions
      if (method === 'GET' && pathname === '/api/transactions') {
        const filter = parseTransactionFilter(url.searchParams, { includePagination: true });
        sendJson(res, 200, ledgerService.listTransactions(filter));
        return;
      }

      if (method === 'POST' && pathname === '/api/transactions') {
        const body = await readJsonBody<CreateTransactionInput>(req, DEFAULT_JSON_BODY_LIMIT_BYTES);
        const created = ledgerService.createTransaction(body);
        sendJson(res, 201, created);
        return;
      }

      const txItemMatch = /^\/api\/transactions\/([^/]+)$/.exec(pathname);
      if (txItemMatch?.[1]) {
        const id = decodePathParam(txItemMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody<UpdateTransactionInput>(
            req,
            DEFAULT_JSON_BODY_LIMIT_BYTES,
          );
          const updated = ledgerService.updateTransaction(id, body);
          sendJson(res, 200, updated);
          return;
        }
        if (method === 'DELETE') {
          ledgerService.deleteTransaction(id);
          sendNoContent(res);
          return;
        }
      }

      // Summary
      if (method === 'GET' && pathname === '/api/summary') {
        const startDate = url.searchParams.get('startDate')?.trim() || undefined;
        const endDate = url.searchParams.get('endDate')?.trim() || undefined;
        const currency = url.searchParams.get('currency')?.trim() || undefined;
        const accountId = url.searchParams.get('accountId')?.trim() || undefined;
        sendJson(
          res,
          200,
          ledgerService.getSummary({ startDate, endDate, currency, accountId }),
        );
        return;
      }

      // Suishouji Import
      if (method === 'POST' && pathname === '/api/imports/suishouji') {
        const body = await readJsonBody<{
          fileName?: unknown;
          contentBase64?: unknown;
          skipDuplicates?: unknown;
        }>(req, SUISHOUJI_BODY_LIMIT_BYTES);

        const buffer = decodeBase64Payload(body.contentBase64);
        const skipDuplicates =
          typeof body.skipDuplicates === 'boolean' ? body.skipDuplicates : undefined;
        const summary = await importSuishoujiXlsx(uow, buffer, { skipDuplicates });
        sendJson(res, 200, summary);
        return;
      }

      // AI Screenshot Import
      if (method === 'POST' && pathname === '/api/imports/screenshot') {
        const body = await readJsonBody<RecognizeScreenshotInput>(
          req,
          DEFAULT_JSON_BODY_LIMIT_BYTES,
        );
        const result = await aiImportService.recognizeScreenshot({
          imageBase64DataUrl: body.imageBase64DataUrl,
          fileName: body.fileName,
          defaultAccountId: body.defaultAccountId,
          customPrompt: body.customPrompt,
          savePromptToHistory: body.savePromptToHistory,
          promptPresetName: body.promptPresetName,
        });
        sendJson(res, 201, result);
        return;
      }

      // AI CSV / Text Document Import
      if (method === 'POST' && pathname === '/api/imports/document') {
        const body = await readJsonBody<RecognizeDocumentInput>(
          req,
          DEFAULT_JSON_BODY_LIMIT_BYTES,
        );
        const result = await aiImportService.recognizeDocument({
          content: body.content,
          fileName: body.fileName,
          defaultAccountId: body.defaultAccountId,
          customPrompt: body.customPrompt,
          savePromptToHistory: body.savePromptToHistory,
          promptPresetName: body.promptPresetName,
        });
        sendJson(res, 201, result);
        return;
      }

      // AI Custom Prompt Presets / History
      if (method === 'GET' && pathname === '/api/imports/prompts') {
        sendJson(res, 200, aiImportService.listPromptPresets());
        return;
      }

      if (method === 'POST' && pathname === '/api/imports/prompts') {
        const body = await readJsonBody<SaveAiPromptPresetInput>(
          req,
          DEFAULT_JSON_BODY_LIMIT_BYTES,
        );
        sendJson(res, 201, aiImportService.savePromptPreset(body));
        return;
      }

      const promptDeleteMatch = /^\/api\/imports\/prompts\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && promptDeleteMatch?.[1]) {
        const id = decodePathParam(promptDeleteMatch[1]);
        aiImportService.deletePromptPreset(id);
        sendNoContent(res);
        return;
      }

      // Pending Imports Queue
      if (method === 'GET' && pathname === '/api/imports/pending') {
        const rawStatus = url.searchParams.get('status')?.trim();
        let status: PendingItemStatus | 'all' | undefined;
        if (rawStatus) {
          if (
            rawStatus !== 'pending' &&
            rawStatus !== 'confirmed' &&
            rawStatus !== 'rejected' &&
            rawStatus !== 'all'
          ) {
            throw new ClearFlowError('VALIDATION_ERROR', `Invalid pending status: "${rawStatus}"`);
          }
          status = rawStatus;
        }
        const batchId = url.searchParams.get('batchId')?.trim() || undefined;
        sendJson(res, 200, aiImportService.listPendingImports({ status, batchId }));
        return;
      }

      const pendingConfirmMatch = /^\/api\/imports\/pending\/([^/]+)\/confirm$/.exec(pathname);
      if (method === 'POST' && pendingConfirmMatch?.[1]) {
        const id = decodePathParam(pendingConfirmMatch[1]);
        const body = await readJsonBody<ConfirmPendingItemInput>(
          req,
          DEFAULT_JSON_BODY_LIMIT_BYTES,
          true,
        );
        const result = aiImportService.confirmPendingItem(id, body);
        sendJson(res, 200, result);
        return;
      }

      const batchConfirmMatch = /^\/api\/imports\/batches\/([^/]+)\/confirm$/.exec(pathname);
      if (method === 'POST' && batchConfirmMatch?.[1]) {
        const batchId = decodePathParam(batchConfirmMatch[1]);
        const body = await readJsonBody<{
          rememberRule?: unknown;
          approveNewCategory?: unknown;
          itemOptions?: unknown;
        }>(req, DEFAULT_JSON_BODY_LIMIT_BYTES, true);
        const batchInput = parseConfirmItemInput(body);
        let itemOptions: Record<string, ConfirmPendingItemInput> | undefined;
        if (body.itemOptions !== undefined) {
          if (!isPlainObject(body.itemOptions)) {
            throw new ClearFlowError('VALIDATION_ERROR', 'itemOptions must be a plain object');
          }
          itemOptions = {};
          for (const [itemId, rawOpt] of Object.entries(body.itemOptions)) {
            if (!isPlainObject(rawOpt)) {
              throw new ClearFlowError(
                'VALIDATION_ERROR',
                `itemOptions["${itemId}"] must be a plain object`,
              );
            }
            itemOptions[itemId] = parseConfirmItemInput(rawOpt, `itemOptions["${itemId}"].`);
          }
        }
        const result = aiImportService.confirmPendingBatch(batchId, batchInput, itemOptions);
        sendJson(res, 200, result);
        return;
      }

      const pendingItemMatch = /^\/api\/imports\/pending\/([^/]+)$/.exec(pathname);
      if (pendingItemMatch?.[1]) {
        const id = decodePathParam(pendingItemMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody<UpdatePendingItemInput>(
            req,
            DEFAULT_JSON_BODY_LIMIT_BYTES,
          );
          const updated = aiImportService.updatePendingItem(id, body);
          sendJson(res, 200, updated);
          return;
        }
        if (method === 'DELETE') {
          aiImportService.rejectPendingItem(id);
          sendNoContent(res);
          return;
        }
      }

      // Correction Rules
      if (method === 'GET' && pathname === '/api/rules') {
        sendJson(res, 200, aiImportService.listCorrectionRules());
        return;
      }

      const ruleDeleteMatch = /^\/api\/rules\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && ruleDeleteMatch?.[1]) {
        const id = decodePathParam(ruleDeleteMatch[1]);
        aiImportService.deleteCorrectionRule(id);
        sendNoContent(res);
        return;
      }

      // LLM Settings
      if (method === 'GET' && pathname === '/api/settings/llm') {
        sendJson(res, 200, aiImportService.getLlmSettings());
        return;
      }

      if (method === 'PUT' && pathname === '/api/settings/llm') {
        const body = await readJsonBody<UpdateLlmSettingsInput>(req, DEFAULT_JSON_BODY_LIMIT_BYTES);
        sendJson(res, 200, aiImportService.updateLlmSettings(body));
        return;
      }

      if (method === 'POST' && pathname === '/api/settings/llm/test') {
        const result = await aiImportService.testLlmConnection();
        sendJson(res, 200, result);
        return;
      }

      // Backup Settings & Snapshots & Google Drive OAuth
      if (method === 'GET' && pathname === '/api/settings/backup') {
        sendJson(res, 200, backupService.getBackupSettings());
        return;
      }

      if (method === 'PUT' && pathname === '/api/settings/backup') {
        const body = await readJsonBody<UpdateBackupSettingsInput>(
          req,
          DEFAULT_JSON_BODY_LIMIT_BYTES,
        );
        sendJson(res, 200, backupService.updateBackupSettings(body));
        return;
      }

      if (method === 'GET' && pathname === '/api/backups') {
        sendJson(res, 200, backupService.listBackups());
        return;
      }

      if (method === 'POST' && pathname === '/api/backups/snapshot') {
        const body = await readJsonBody<CreateBackupInput>(
          req,
          DEFAULT_JSON_BODY_LIMIT_BYTES,
          true,
        );
        const result = await backupService.createSnapshotBackup(body);
        sendJson(res, 201, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/backups/gdrive/oauth/start') {
        const hostHeader = req.headers.host || '127.0.0.1:3000';
        const redirectUri = `http://${hostHeader}/api/backups/gdrive/oauth/callback`;
        const { authUrl } = backupService.startGoogleDriveOAuth(redirectUri);
        sendJson(res, 200, { authUrl, redirectUri });
        return;
      }

      if (method === 'GET' && pathname === '/api/backups/gdrive/oauth/callback') {
        const oauthError = url.searchParams.get('error')?.trim();
        if (oauthError) {
          sendHtml(
            res,
            400,
            `<!doctype html><meta charset="utf-8"><title>Google Drive 授权取消</title><body style="font-family:sans-serif;padding:32px;max-width:520px;margin:0 auto;"><h2>Google Drive 授权未完成</h2><p>错误信息：${escapeHtml(oauthError)}</p><p><a href="/">返回 ClearFlow</a></p></body>`,
          );
          return;
        }
        const code = url.searchParams.get('code')?.trim() ?? '';
        const state = url.searchParams.get('state')?.trim() ?? '';
        const hostHeader = req.headers.host || '127.0.0.1:3000';
        const redirectUri = `http://${hostHeader}/api/backups/gdrive/oauth/callback`;
        try {
          await backupService.completeGoogleDriveOAuth({ code, state, redirectUri });
          sendHtml(
            res,
            200,
            `<!doctype html><meta charset="utf-8"><title>Google Drive 授权成功</title><body style="font-family:sans-serif;padding:32px;max-width:520px;margin:0 auto;"><h2>Google Drive 授权成功</h2><p>已成功连接 Google Drive，您现在可以关闭此页面并返回 ClearFlow 进行一键云端备份。</p><p><a href="/">返回 ClearFlow</a></p><script>if(window.opener){window.opener.postMessage({type:'clearflow-gdrive-oauth-done'},window.location.origin);}</script></body>`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : '授权回调处理失败';
          sendHtml(
            res,
            400,
            `<!doctype html><meta charset="utf-8"><title>Google Drive 授权失败</title><body style="font-family:sans-serif;padding:32px;max-width:520px;margin:0 auto;"><h2>Google Drive 授权失败</h2><p>${escapeHtml(msg)}</p><p><a href="/">返回 ClearFlow</a></p></body>`,
          );
        }
        return;
      }

      const backupDownloadMatch = /^\/api\/backups\/([^/]+)\/download$/.exec(pathname);
      if (method === 'GET' && backupDownloadMatch?.[1]) {
        const id = decodePathParam(backupDownloadMatch[1]);
        const { fileName, content } = backupService.readBackupFile(id);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/vnd.sqlite3');
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        res.setHeader('Content-Length', content.length);
        res.end(content);
        return;
      }

      const backupUploadMatch = /^\/api\/backups\/([^/]+)\/upload-gdrive$/.exec(pathname);
      if (method === 'POST' && backupUploadMatch?.[1]) {
        const id = decodePathParam(backupUploadMatch[1]);
        const updated = await backupService.uploadBackupToGoogleDrive(id);
        sendJson(res, 200, updated);
        return;
      }

      const backupDeleteMatch = /^\/api\/backups\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && backupDeleteMatch?.[1]) {
        const id = decodePathParam(backupDeleteMatch[1]);
        backupService.deleteBackup(id);
        sendNoContent(res);
        return;
      }

      // Export
      if (method === 'GET' && pathname === '/api/export/xlsx') {
        const filter = parseTransactionFilter(url.searchParams, { includePagination: false });
        const buffer = await exportLedgerToXlsx(uow, filter);
        res.statusCode = 200;
        res.setHeader(
          'Content-Type',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        );
        res.setHeader('Content-Disposition', 'attachment; filename="clearflow-ledger.xlsx"');
        res.setHeader('Content-Length', buffer.length);
        res.end(buffer);
        return;
      }

      if (method === 'GET' && pathname === '/api/export/csv') {
        const filter = parseTransactionFilter(url.searchParams, { includePagination: false });
        const csv = exportLedgerToCsv(uow, filter);
        const buffer = Buffer.from(csv, 'utf8');
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="clearflow-ledger.csv"');
        res.setHeader('Content-Length', buffer.length);
        res.end(buffer);
        return;
      }

      // Unknown /api/* route
      sendJson(res, 404, {
        error: {
          code: 'NOT_FOUND',
          message: `API route not found: ${method} ${pathname}`,
        },
      });
    } catch (err) {
      sendError(res, err);
    }
  };
}
