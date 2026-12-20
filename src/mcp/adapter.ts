import type {
  McpLedgerAdapterPort,
  McpResourceContent,
  McpResourceDescriptor,
  McpToolCallContext,
  McpToolCallResult,
  McpToolDescriptor,
} from '../core/contracts/extensions.ts';
import {
  ClearFlowError,
  isValidCategoryType,
  isValidTransactionType,
  normalizeCurrency,
  normalizeDateTime,
  SystemClock,
  UuidGenerator,
} from '../core/index.ts';
import type {
  AccountKind,
  AiImportService,
  BackupService,
  CategoryType,
  Clock,
  CreateTransactionInput,
  IdGenerator,
  LedgerService,
  PendingImportItem,
  PendingItemStatus,
  StorageUnitOfWork,
  Transaction,
  TransactionType,
  TransferKind,
  UpdateAccountInput,
  UpdateCategoryInput,
  UpdatePendingItemInput,
  UpdateTransactionInput,
} from '../core/index.ts';
import { CLEARFLOW_MCP_RESOURCES, CLEARFLOW_MCP_TOOLS } from './tools.ts';

export interface ClearFlowMcpAdapterDeps {
  uow: StorageUnitOfWork;
  ledgerService: LedgerService;
  aiImportService: AiImportService;
  backupService?: BackupService;
  idGenerator?: IdGenerator;
  clock?: Clock;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asOptionalInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

function parseQueryInt(raw: string | null): number | undefined {
  if (!raw || !/^\d+$/.test(raw.trim())) {
    return undefined;
  }
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : undefined;
}

export class ClearFlowMcpAdapter implements McpLedgerAdapterPort {
  private readonly uow: StorageUnitOfWork;
  private readonly ledgerService: LedgerService;
  private readonly aiImportService: AiImportService;
  private readonly backupService?: BackupService;
  private readonly idGen: IdGenerator;
  private readonly clock: Clock;
  private readonly toolMap: ReadonlyMap<string, McpToolDescriptor>;

  constructor(deps: ClearFlowMcpAdapterDeps) {
    this.uow = deps.uow;
    this.ledgerService = deps.ledgerService;
    this.aiImportService = deps.aiImportService;
    this.backupService = deps.backupService;
    this.idGen = deps.idGenerator ?? new UuidGenerator();
    this.clock = deps.clock ?? new SystemClock();
    this.toolMap = new Map(CLEARFLOW_MCP_TOOLS.map((t) => [t.name, t]));
  }

  listResources(): readonly McpResourceDescriptor[] {
    return CLEARFLOW_MCP_RESOURCES;
  }

  listTools(): readonly McpToolDescriptor[] {
    return CLEARFLOW_MCP_TOOLS;
  }

  async readResource(uri: string): Promise<McpResourceContent> {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      throw new ClearFlowError('VALIDATION_ERROR', `Invalid MCP resource URI: "${uri}"`);
    }

    if (parsed.protocol !== 'clearflow:') {
      throw new ClearFlowError('NOT_FOUND', `Unsupported resource protocol: "${uri}"`);
    }

    const baseUri = `clearflow://${parsed.host}${parsed.pathname}`.replace(/\/+$/, '');
    const sp = parsed.searchParams;
    let payload: unknown;

    switch (baseUri) {
      case 'clearflow://ledger/summary': {
        payload = this.ledgerService.getSummary({
          startDate: sp.get('startDate')?.trim() || undefined,
          endDate: sp.get('endDate')?.trim() || undefined,
          currency: sp.get('currency')?.trim() || undefined,
          accountId: sp.get('accountId')?.trim() || undefined,
        });
        break;
      }

      case 'clearflow://accounts': {
        const includeArchived = sp.get('includeArchived') === 'true';
        payload = this.ledgerService.listAccounts({ includeArchived });
        break;
      }

      case 'clearflow://categories': {
        const rawType = sp.get('type')?.trim();
        let type: CategoryType | undefined;
        if (rawType) {
          if (!isValidCategoryType(rawType)) {
            throw new ClearFlowError('VALIDATION_ERROR', `Invalid category type: "${rawType}"`);
          }
          type = rawType;
        }
        const includeArchived = sp.get('includeArchived') === 'true';
        payload = this.ledgerService.listCategories({ type, includeArchived });
        break;
      }

      case 'clearflow://transactions': {
        const rawType = sp.get('type')?.trim();
        let type: TransactionType | undefined;
        if (rawType) {
          if (!isValidTransactionType(rawType)) {
            throw new ClearFlowError('VALIDATION_ERROR', `Invalid transaction type: "${rawType}"`);
          }
          type = rawType;
        }
        payload = this.ledgerService.listTransactions({
          startDate: sp.get('startDate')?.trim() || undefined,
          endDate: sp.get('endDate')?.trim() || undefined,
          type,
          accountId: sp.get('accountId')?.trim() || undefined,
          categoryId: sp.get('categoryId')?.trim() || undefined,
          currency: sp.get('currency')?.trim() || undefined,
          search: sp.get('search')?.trim() || undefined,
          limit: Math.min(200, parseQueryInt(sp.get('limit')) ?? 100),
          offset: parseQueryInt(sp.get('offset')) ?? 0,
        });
        break;
      }

      case 'clearflow://pending-imports': {
        payload = this.aiImportService.listPendingImports({ status: 'pending' });
        break;
      }

      default:
        throw new ClearFlowError('NOT_FOUND', `Unknown MCP resource URI: "${uri}"`);
    }

    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify(payload, null, 2),
    };
  }

  async callTool<T = unknown>(
    name: string,
    rawArgs: Record<string, unknown>,
    context?: McpToolCallContext,
  ): Promise<McpToolCallResult<T>> {
    const descriptor = this.toolMap.get(name);
    if (!descriptor) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `Unknown MCP tool: "${name}"`,
        },
      };
    }

    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

    try {
      if (descriptor.requiresUserConfirmation) {
        const confirmed = args.userConfirmed === true || context?.userConfirmed === true;
        if (!confirmed) {
          return {
            ok: false,
            error: {
              code: 'CONFIRMATION_REQUIRED',
              message: `Tool "${name}" is a guarded mutation and requires userConfirmed: true after explicit user approval.`,
            },
          };
        }
      }

      let idempotencyKey: string | undefined;
      if (descriptor.supportsIdempotencyKey) {
        const rawKey =
          typeof args.idempotencyKey === 'string'
            ? args.idempotencyKey.trim()
            : typeof context?.idempotencyKey === 'string'
              ? context.idempotencyKey.trim()
              : '';
        if (rawKey.length < 8 || rawKey.length > 128) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: `Tool "${name}" requires an idempotencyKey string (8 to 128 characters).`,
            },
          };
        }
        idempotencyKey = rawKey;

        const existing = this.uow.mcpIdempotency.get(idempotencyKey);
        if (existing) {
          if (existing.toolName !== name) {
            return {
              ok: false,
              error: {
                code: 'CONFLICT',
                message: `idempotencyKey "${idempotencyKey}" was already used for tool "${existing.toolName}".`,
              },
            };
          }
          const cachedData = JSON.parse(existing.responseJson) as T;
          return { ok: true, data: cachedData };
        }
      }

      const data = await this.executeTool(name, args);

      if (idempotencyKey) {
        this.uow.mcpIdempotency.save({
          key: idempotencyKey,
          toolName: name,
          responseJson: JSON.stringify(data),
          createdAt: this.clock.nowIso(),
        });
      }

      return { ok: true, data: data as T };
    } catch (err) {
      if (err instanceof ClearFlowError) {
        return {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
          },
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message,
        },
      };
    }
  }

  private async executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'get_ledger_summary':
        return this.ledgerService.getSummary({
          startDate: asOptionalString(args.startDate),
          endDate: asOptionalString(args.endDate),
          currency: asOptionalString(args.currency),
          accountId: asOptionalString(args.accountId),
        });

      case 'list_accounts':
        return this.ledgerService.listAccounts({
          includeArchived: asOptionalBoolean(args.includeArchived) ?? false,
        });

      case 'list_categories': {
        const rawType = asOptionalString(args.type);
        if (rawType && !isValidCategoryType(rawType)) {
          throw new ClearFlowError('VALIDATION_ERROR', `Invalid category type: "${rawType}"`);
        }
        return this.ledgerService.listCategories({
          type: rawType as CategoryType | undefined,
          includeArchived: asOptionalBoolean(args.includeArchived) ?? false,
        });
      }

      case 'list_transactions': {
        const rawType = asOptionalString(args.type);
        if (rawType && !isValidTransactionType(rawType)) {
          throw new ClearFlowError('VALIDATION_ERROR', `Invalid transaction type: "${rawType}"`);
        }
        const limit = Math.min(200, Math.max(1, asOptionalInt(args.limit) ?? 50));
        const offset = Math.max(0, asOptionalInt(args.offset) ?? 0);
        return this.ledgerService.listTransactions({
          startDate: asOptionalString(args.startDate),
          endDate: asOptionalString(args.endDate),
          type: rawType as TransactionType | undefined,
          accountId: asOptionalString(args.accountId),
          categoryId: asOptionalString(args.categoryId),
          currency: asOptionalString(args.currency),
          search: asOptionalString(args.search),
          limit,
          offset,
        });
      }

      case 'list_pending_imports': {
        const rawStatus = asOptionalString(args.status) ?? 'pending';
        if (
          rawStatus !== 'pending' &&
          rawStatus !== 'confirmed' &&
          rawStatus !== 'rejected' &&
          rawStatus !== 'all'
        ) {
          throw new ClearFlowError('VALIDATION_ERROR', `Invalid pending status: "${rawStatus}"`);
        }
        return this.aiImportService.listPendingImports({
          status: rawStatus as PendingItemStatus | 'all',
          batchId: asOptionalString(args.batchId),
        });
      }

      case 'list_backups': {
        if (!this.backupService) {
          throw new ClearFlowError('INTERNAL_ERROR', 'Backup service is not configured');
        }
        return this.backupService.listBackups();
      }

      case 'create_transaction':
        return this.ledgerService.createTransaction({
          type: args.type as TransactionType,
          transferKind: (args.transferKind as TransferKind | null | undefined) ?? null,
          occurredAt: args.occurredAt as string,
          amountCents: args.amountCents as number,
          currency: args.currency as string | undefined,
          sourceAccountId: args.sourceAccountId as string,
          targetAccountId: (args.targetAccountId as string | null | undefined) ?? null,
          categoryId: (args.categoryId as string | null | undefined) ?? null,
          merchant: typeof args.merchant === 'string' ? args.merchant : '',
          note: typeof args.note === 'string' ? args.note : '',
          member: typeof args.member === 'string' ? args.member : '',
          source: 'manual',
        });

      case 'update_transaction': {
        const txId = asOptionalString(args.transactionId);
        if (!txId) {
          throw new ClearFlowError('VALIDATION_ERROR', 'transactionId is required');
        }
        const patch: UpdateTransactionInput = {};
        if (args.type !== undefined) patch.type = args.type as TransactionType;
        if (args.transferKind !== undefined) {
          patch.transferKind = args.transferKind as TransferKind | null;
        }
        if (args.occurredAt !== undefined) patch.occurredAt = args.occurredAt as string;
        if (args.amountCents !== undefined) patch.amountCents = args.amountCents as number;
        if (args.currency !== undefined) patch.currency = args.currency as string;
        if (args.sourceAccountId !== undefined) {
          patch.sourceAccountId = args.sourceAccountId as string;
        }
        if (args.targetAccountId !== undefined) {
          patch.targetAccountId = args.targetAccountId as string | null;
        }
        if (args.categoryId !== undefined) patch.categoryId = args.categoryId as string | null;
        if (args.merchant !== undefined) patch.merchant = args.merchant as string;
        if (args.note !== undefined) patch.note = args.note as string;
        if (args.member !== undefined) patch.member = args.member as string;
        return this.ledgerService.updateTransaction(txId, patch);
      }

      case 'delete_transaction': {
        const txId = asOptionalString(args.transactionId);
        if (!txId) {
          throw new ClearFlowError('VALIDATION_ERROR', 'transactionId is required');
        }
        this.ledgerService.deleteTransaction(txId);
        return { deleted: true, transactionId: txId };
      }

      case 'create_account':
        return this.ledgerService.createAccount({
          name: args.name as string,
          kind: args.kind as AccountKind,
          currency: asOptionalString(args.currency) ?? 'CNY',
          initialBalanceCents: asOptionalInt(args.initialBalanceCents) ?? 0,
        });

      case 'update_account': {
        const accountId = asOptionalString(args.accountId);
        if (!accountId) {
          throw new ClearFlowError('VALIDATION_ERROR', 'accountId is required');
        }
        const patch: UpdateAccountInput = {};
        if (args.name !== undefined) patch.name = args.name as string;
        if (args.kind !== undefined) patch.kind = args.kind as AccountKind;
        if (args.initialBalanceCents !== undefined) {
          patch.initialBalanceCents = args.initialBalanceCents as number;
        }
        if (args.archived !== undefined) patch.archived = args.archived as boolean;
        return this.ledgerService.updateAccount(accountId, patch);
      }

      case 'create_category':
        return this.ledgerService.createCategory({
          name: args.name as string,
          type: args.type as CategoryType,
          parentId: (args.parentId as string | null | undefined) ?? null,
          source: 'user_custom',
        });

      case 'update_category': {
        const categoryId = asOptionalString(args.categoryId);
        if (!categoryId) {
          throw new ClearFlowError('VALIDATION_ERROR', 'categoryId is required');
        }
        const patch: UpdateCategoryInput = {};
        if (args.name !== undefined) patch.name = args.name as string;
        if (args.parentId !== undefined) patch.parentId = args.parentId as string | null;
        if (args.archived !== undefined) patch.archived = args.archived as boolean;
        return this.ledgerService.updateCategory(categoryId, patch);
      }

      case 'import_transactions_batch':
        return this.importTransactionsBatch(args);

      case 'import_document_with_ai':
        return this.aiImportService.recognizeDocument({
          content: args.content as string,
          fileName: asOptionalString(args.fileName),
          defaultAccountId:
            args.defaultAccountId === null ? null : asOptionalString(args.defaultAccountId),
          customPrompt: asOptionalString(args.customPrompt),
          savePromptToHistory: asOptionalBoolean(args.savePromptToHistory),
          promptPresetName: asOptionalString(args.promptPresetName),
        });

      case 'update_pending_import': {
        const pendingItemId = asOptionalString(args.pendingItemId);
        if (!pendingItemId) {
          throw new ClearFlowError('VALIDATION_ERROR', 'pendingItemId is required');
        }
        const patch: UpdatePendingItemInput = {};
        if (args.type !== undefined) patch.type = args.type as 'expense' | 'income' | 'transfer';
        if (args.transferKind !== undefined) {
          patch.transferKind = args.transferKind as TransferKind | null;
        }
        if (args.occurredAt !== undefined) patch.occurredAt = args.occurredAt as string;
        if (args.amountCents !== undefined) patch.amountCents = args.amountCents as number;
        if (args.currency !== undefined) patch.currency = args.currency as string;
        if (args.sourceAccountId !== undefined) {
          patch.sourceAccountId = args.sourceAccountId as string | null;
        }
        if (args.targetAccountId !== undefined) {
          patch.targetAccountId = args.targetAccountId as string | null;
        }
        if (args.categoryId !== undefined) patch.categoryId = args.categoryId as string | null;
        if (args.merchant !== undefined) patch.merchant = args.merchant as string;
        if (args.note !== undefined) patch.note = args.note as string;
        return this.aiImportService.updatePendingItem(pendingItemId, patch);
      }

      case 'confirm_pending_import': {
        const pendingItemId = asOptionalString(args.pendingItemId);
        if (!pendingItemId) {
          throw new ClearFlowError('VALIDATION_ERROR', 'pendingItemId is required');
        }
        return this.aiImportService.confirmPendingItem(pendingItemId, {
          approveNewCategory: asOptionalBoolean(args.approveNewCategory) ?? true,
          rememberRule: asOptionalBoolean(args.rememberRule) ?? false,
        });
      }

      case 'reject_pending_import': {
        const pendingItemId = asOptionalString(args.pendingItemId);
        if (!pendingItemId) {
          throw new ClearFlowError('VALIDATION_ERROR', 'pendingItemId is required');
        }
        this.aiImportService.rejectPendingItem(pendingItemId);
        return { rejected: true, pendingItemId };
      }

      case 'create_backup_snapshot': {
        if (!this.backupService) {
          throw new ClearFlowError('INTERNAL_ERROR', 'Backup service is not configured');
        }
        return this.backupService.createSnapshotBackup({
          uploadToGoogleDrive: asOptionalBoolean(args.uploadToGoogleDrive),
        });
      }

      default:
        throw new ClearFlowError('NOT_FOUND', `Unknown MCP tool: "${name}"`);
    }
  }

  private importTransactionsBatch(args: Record<string, unknown>): unknown {
    if (!Array.isArray(args.items) || args.items.length === 0) {
      throw new ClearFlowError('VALIDATION_ERROR', 'items must be a non-empty array');
    }
    if (args.items.length > 500) {
      throw new ClearFlowError('VALIDATION_ERROR', 'items supports at most 500 records per call');
    }

    const mode = args.mode === 'posted' ? 'posted' : 'pending';
    const sourceLabel = asOptionalString(args.sourceLabel) ?? 'mcp-batch-import';
    const skipDuplicates = asOptionalBoolean(args.skipDuplicates) ?? true;
    const now = this.clock.nowIso();

    if (mode === 'posted') {
      return this.uow.runInTransaction((stores) => {
        const created: Transaction[] = [];
        let skippedCount = 0;

        for (const raw of args.items as Array<Record<string, unknown>>) {
          if (!raw || typeof raw !== 'object') {
            throw new ClearFlowError('VALIDATION_ERROR', 'Each batch item must be an object');
          }
          const externalHash = asOptionalString(raw.externalHash) ?? null;
          if (skipDuplicates && externalHash && stores.transactions.hasExternalHash(externalHash)) {
            skippedCount += 1;
            continue;
          }

          const input: CreateTransactionInput = {
            type: raw.type as TransactionType,
            transferKind: (raw.transferKind as TransferKind | null | undefined) ?? null,
            occurredAt: raw.occurredAt as string,
            amountCents: raw.amountCents as number,
            currency: asOptionalString(raw.currency),
            sourceAccountId: raw.sourceAccountId as string,
            targetAccountId: (raw.targetAccountId as string | null | undefined) ?? null,
            categoryId: (raw.categoryId as string | null | undefined) ?? null,
            merchant: typeof raw.merchant === 'string' ? raw.merchant : '',
            note: typeof raw.note === 'string' ? raw.note : '',
            member: typeof raw.member === 'string' ? raw.member : '',
            source: 'manual',
            externalHash,
          };

          created.push(this.ledgerService.createTransactionInStores(stores, input));
        }

        return {
          mode: 'posted',
          importedCount: created.length,
          skippedCount,
          transactions: created,
        };
      });
    }

    // mode === 'pending': stage items in PendingImportBatch for review in ClearFlow UI
    return this.uow.runInTransaction((stores) => {
      const batch = stores.pendingImports.createBatch({
        id: this.idGen.nextId(),
        sourceLabel,
        modelUsed: 'mcp-agent',
        createdAt: now,
      });

      const staged: PendingImportItem[] = (args.items as Array<Record<string, unknown>>).map(
        (raw, index) => {
          if (!raw || typeof raw !== 'object') {
            throw new ClearFlowError('VALIDATION_ERROR', `Item ${index} must be an object`);
          }
          const type = raw.type;
          if (type !== 'expense' && type !== 'income' && type !== 'transfer') {
            throw new ClearFlowError(
              'VALIDATION_ERROR',
              `Pending import item ${index} only supports expense, income, or transfer (got "${String(type)}"); use mode="posted" for adjustments`,
            );
          }
          const amountCents = raw.amountCents;
          if (typeof amountCents !== 'number' || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
            throw new ClearFlowError(
              'VALIDATION_ERROR',
              `Item ${index} amountCents must be a positive safe integer`,
            );
          }
          const occurredAt = normalizeDateTime(raw.occurredAt as string);
          const sourceAccountId = asOptionalString(raw.sourceAccountId) ?? null;
          if (sourceAccountId && !stores.accounts.getById(sourceAccountId)) {
            throw new ClearFlowError(
              'VALIDATION_ERROR',
              `Item ${index} sourceAccountId not found: "${sourceAccountId}"`,
            );
          }
          const sourceAcc = sourceAccountId ? stores.accounts.getById(sourceAccountId) : null;
          const targetAccountId =
            type === 'transfer' ? (asOptionalString(raw.targetAccountId) ?? null) : null;
          if (targetAccountId && !stores.accounts.getById(targetAccountId)) {
            throw new ClearFlowError(
              'VALIDATION_ERROR',
              `Item ${index} targetAccountId not found: "${targetAccountId}"`,
            );
          }
          const targetAcc = targetAccountId ? stores.accounts.getById(targetAccountId) : null;
          const categoryId = type === 'transfer' ? null : (asOptionalString(raw.categoryId) ?? null);
          if (categoryId) {
            const cat = stores.categories.getById(categoryId);
            if (!cat || cat.type !== type) {
              throw new ClearFlowError(
                'VALIDATION_ERROR',
                `Item ${index} categoryId "${categoryId}" is invalid for type "${type}"`,
              );
            }
          }
          const currency = normalizeCurrency(
            asOptionalString(raw.currency),
            sourceAcc?.currency ?? 'CNY',
          );
          const transferKind: TransferKind | null =
            type === 'transfer'
              ? ((raw.transferKind as TransferKind | null | undefined) ??
                (targetAcc?.accountGroup === 'liability' ? 'repayment' : 'standard'))
              : null;

          return {
            id: this.idGen.nextId(),
            batchId: batch.id,
            status: 'pending',
            occurredAt,
            type,
            transferKind,
            amountCents,
            currency,
            sourceAccountId,
            targetAccountId,
            accountHint: sourceAcc?.name ?? '',
            targetAccountHint: targetAcc?.name ?? '',
            categoryId,
            originalSuggestedCategoryId: categoryId,
            categoryResolution: categoryId ? 'existing_category' : 'unassigned',
            suggestedNewCategory: null,
            matchedRuleId: null,
            merchant: typeof raw.merchant === 'string' ? raw.merchant.trim() : '',
            note: typeof raw.note === 'string' ? raw.note.trim() : '',
            rawText: '',
            confidence: 1,
            confirmedTransactionId: null,
            createdAt: now,
            updatedAt: now,
          };
        },
      );

      const createdItems = stores.pendingImports.createItems(staged);
      return {
        mode: 'pending',
        batch,
        importedCount: createdItems.length,
        items: createdItems,
      };
    });
  }
}
