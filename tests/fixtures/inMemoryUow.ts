import fs from 'node:fs';
import path from 'node:path';
import type {
  Account,
  AccountRepo,
  AiPromptPreset,
  AiPromptPresetRepo,
  BackupRecord,
  BackupRecordRepo,
  BackupSettings,
  BackupSettingsRepo,
  Category,
  CategoryCorrectionRule,
  CategoryRepo,
  CategoryType,
  Clock,
  CorrectionMatchType,
  CorrectionRuleRepo,
  CurrencyCode,
  IdGenerator,
  LedgerStores,
  LlmSettings,
  LlmSettingsRepo,
  LlmVisionRequest,
  LlmVisionTransport,
  McpIdempotencyRecord,
  McpIdempotencyRepo,
  PendingImportBatch,
  PendingImportItem,
  PendingImportRepo,
  PendingItemStatus,
  StorageUnitOfWork,
  Transaction,
  TransactionFilter,
  TransactionPage,
  TransactionRepo,
} from '../../src/core/index.ts';

export class SequentialIdGenerator implements IdGenerator {
  private counter = 0;
  private readonly prefix: string;

  constructor(prefix = 'id') {
    this.prefix = prefix;
  }

  nextId(): string {
    this.counter += 1;
    return `${this.prefix}-${this.counter}`;
  }
}

export class FixedClock implements Clock {
  private currentIso: string;

  constructor(initialIso = '2026-02-01T10:00:00') {
    this.currentIso = initialIso;
  }

  setNow(iso: string): void {
    this.currentIso = iso;
  }

  nowIso(): string {
    return this.currentIso;
  }
}

interface SnapshotState {
  accounts: Map<string, Account>;
  categories: Map<string, Category>;
  transactions: Map<string, Transaction>;
  batches: Map<string, PendingImportBatch>;
  items: Map<string, PendingImportItem>;
  rules: Map<string, CategoryCorrectionRule>;
  llmSettings: LlmSettings | null;
  promptPresets: Map<string, AiPromptPreset>;
  backupSettings: BackupSettings | null;
  backupRecords: Map<string, BackupRecord>;
  mcpIdempotency: Map<string, McpIdempotencyRecord>;
}

function cloneMap<V>(source: Map<string, V>): Map<string, V> {
  const copy = new Map<string, V>();
  for (const [k, v] of source.entries()) {
    copy.set(k, structuredClone(v));
  }
  return copy;
}

export class InMemoryStorageUnitOfWork implements StorageUnitOfWork {
  private state: SnapshotState = {
    accounts: new Map(),
    categories: new Map(),
    transactions: new Map(),
    batches: new Map(),
    items: new Map(),
    rules: new Map(),
    llmSettings: null,
    promptPresets: new Map(),
    backupSettings: null,
    backupRecords: new Map(),
    mcpIdempotency: new Map(),
  };

  readonly accounts: AccountRepo;
  readonly categories: CategoryRepo;
  readonly transactions: TransactionRepo;
  readonly pendingImports: PendingImportRepo;
  readonly correctionRules: CorrectionRuleRepo;
  readonly llmSettings: LlmSettingsRepo;
  readonly aiPromptPresets: AiPromptPresetRepo;
  readonly backupSettings: BackupSettingsRepo;
  readonly backupRecords: BackupRecordRepo;
  readonly mcpIdempotency: McpIdempotencyRepo;

  constructor() {
    this.accounts = {
      list: (options?: { includeArchived?: boolean }): Account[] => {
        const includeArchived = options?.includeArchived ?? false;
        return [...this.state.accounts.values()]
          .filter((a) => includeArchived || !a.archived)
          .map((a) => structuredClone(a));
      },
      getById: (id: string): Account | null => {
        const found = this.state.accounts.get(id);
        return found ? structuredClone(found) : null;
      },
      findByName: (name: string): Account | null => {
        const norm = name.trim().toLowerCase();
        for (const acc of this.state.accounts.values()) {
          if (acc.name.trim().toLowerCase() === norm) {
            return structuredClone(acc);
          }
        }
        return null;
      },
      create: (account: Account): Account => {
        const copy = structuredClone(account);
        this.state.accounts.set(copy.id, copy);
        return structuredClone(copy);
      },
      update: (id: string, patch: Partial<Omit<Account, 'id' | 'createdAt'>>): Account | null => {
        const existing = this.state.accounts.get(id);
        if (!existing) {
          return null;
        }
        const next: Account = { ...existing, ...patch };
        this.state.accounts.set(id, next);
        return structuredClone(next);
      },
    };

    this.categories = {
      list: (options?: { type?: CategoryType; includeArchived?: boolean }): Category[] => {
        const includeArchived = options?.includeArchived ?? false;
        return [...this.state.categories.values()]
          .filter((c) => {
            if (!includeArchived && c.archived) {
              return false;
            }
            if (options?.type && c.type !== options.type) {
              return false;
            }
            return true;
          })
          .map((c) => structuredClone(c));
      },
      getById: (id: string): Category | null => {
        const found = this.state.categories.get(id);
        return found ? structuredClone(found) : null;
      },
      findByParentAndName: (
        parentId: string | null,
        name: string,
        type: CategoryType,
      ): Category | null => {
        const norm = name.trim().toLowerCase();
        for (const cat of this.state.categories.values()) {
          if (
            cat.parentId === parentId &&
            cat.type === type &&
            cat.name.trim().toLowerCase() === norm
          ) {
            return structuredClone(cat);
          }
        }
        return null;
      },
      create: (category: Category): Category => {
        const copy = structuredClone(category);
        this.state.categories.set(copy.id, copy);
        return structuredClone(copy);
      },
      update: (id: string, patch: Partial<Omit<Category, 'id' | 'createdAt'>>): Category | null => {
        const existing = this.state.categories.get(id);
        if (!existing) {
          return null;
        }
        const next: Category = { ...existing, ...patch };
        this.state.categories.set(id, next);
        return structuredClone(next);
      },
    };

    this.transactions = {
      list: (filter?: TransactionFilter): TransactionPage => {
        let rows = [...this.state.transactions.values()];
        if (filter?.startDate) {
          rows = rows.filter((t) => t.occurredAt >= filter.startDate!);
        }
        if (filter?.endDate) {
          rows = rows.filter((t) => t.occurredAt <= filter.endDate!);
        }
        if (filter?.type) {
          rows = rows.filter((t) => t.type === filter.type);
        }
        if (filter?.accountId) {
          rows = rows.filter(
            (t) => t.sourceAccountId === filter.accountId || t.targetAccountId === filter.accountId,
          );
        }
        if (filter?.categoryId) {
          const childIds = new Set<string>(
            [...this.state.categories.values()]
              .filter((c) => c.parentId === filter.categoryId)
              .map((c) => c.id),
          );
          rows = rows.filter(
            (t) =>
              t.categoryId !== null &&
              (t.categoryId === filter.categoryId || childIds.has(t.categoryId)),
          );
        }
        if (filter?.currency) {
          rows = rows.filter((t) => t.currency === filter.currency);
        }
        if (filter?.search) {
          const q = filter.search.toLowerCase();
          rows = rows.filter(
            (t) => t.merchant.toLowerCase().includes(q) || t.note.toLowerCase().includes(q),
          );
        }

        rows.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
        const totalCount = rows.length;
        const offset = filter?.offset ?? 0;
        const limit = filter?.limit ?? rows.length;
        const items = rows.slice(offset, offset + limit).map((t) => structuredClone(t));
        return { items, totalCount };
      },
      listAllPosted: (filter?: {
        startDate?: string;
        endDate?: string;
        currency?: CurrencyCode;
        accountId?: string;
      }): Transaction[] => {
        return [...this.state.transactions.values()]
          .filter((t) => {
            if (t.status !== 'posted') {
              return false;
            }
            if (filter?.startDate && t.occurredAt < filter.startDate) {
              return false;
            }
            if (filter?.endDate && t.occurredAt > filter.endDate) {
              return false;
            }
            if (filter?.currency && t.currency !== filter.currency) {
              return false;
            }
            if (
              filter?.accountId &&
              t.sourceAccountId !== filter.accountId &&
              t.targetAccountId !== filter.accountId
            ) {
              return false;
            }
            return true;
          })
          .map((t) => structuredClone(t));
      },
      getById: (id: string): Transaction | null => {
        const found = this.state.transactions.get(id);
        return found ? structuredClone(found) : null;
      },
      create: (tx: Transaction): Transaction => {
        const copy = structuredClone(tx);
        this.state.transactions.set(copy.id, copy);
        return structuredClone(copy);
      },
      update: (
        id: string,
        patch: Partial<Omit<Transaction, 'id' | 'createdAt'>>,
      ): Transaction | null => {
        const existing = this.state.transactions.get(id);
        if (!existing) {
          return null;
        }
        const next: Transaction = { ...existing, ...patch };
        this.state.transactions.set(id, next);
        return structuredClone(next);
      },
      delete: (id: string): boolean => {
        return this.state.transactions.delete(id);
      },
      hasExternalHash: (externalHash: string): boolean => {
        for (const tx of this.state.transactions.values()) {
          if (tx.externalHash === externalHash) {
            return true;
          }
        }
        return false;
      },
    };

    this.pendingImports = {
      createBatch: (batch: PendingImportBatch): PendingImportBatch => {
        const copy = structuredClone(batch);
        this.state.batches.set(copy.id, copy);
        return structuredClone(copy);
      },
      getBatchById: (id: string): PendingImportBatch | null => {
        const found = this.state.batches.get(id);
        return found ? structuredClone(found) : null;
      },
      listBatches: (): PendingImportBatch[] => {
        return [...this.state.batches.values()].map((b) => structuredClone(b));
      },
      createItems: (items: PendingImportItem[]): PendingImportItem[] => {
        return items.map((item) => {
          const copy = structuredClone(item);
          this.state.items.set(copy.id, copy);
          return structuredClone(copy);
        });
      },
      listItems: (options?: {
        status?: PendingItemStatus | 'all';
        batchId?: string;
      }): PendingImportItem[] => {
        const status = options?.status ?? 'pending';
        return [...this.state.items.values()]
          .filter((item) => {
            if (status !== 'all' && item.status !== status) {
              return false;
            }
            if (options?.batchId && item.batchId !== options.batchId) {
              return false;
            }
            return true;
          })
          .map((i) => structuredClone(i));
      },
      getItemById: (id: string): PendingImportItem | null => {
        const found = this.state.items.get(id);
        return found ? structuredClone(found) : null;
      },
      updateItem: (
        id: string,
        patch: Partial<Omit<PendingImportItem, 'id' | 'batchId' | 'createdAt'>>,
      ): PendingImportItem | null => {
        const existing = this.state.items.get(id);
        if (!existing) {
          return null;
        }
        const next: PendingImportItem = { ...existing, ...patch };
        this.state.items.set(id, next);
        return structuredClone(next);
      },
      deleteItem: (id: string): boolean => {
        return this.state.items.delete(id);
      },
    };

    this.correctionRules = {
      list: (): CategoryCorrectionRule[] => {
        return [...this.state.rules.values()].map((r) => structuredClone(r));
      },
      getById: (id: string): CategoryCorrectionRule | null => {
        const found = this.state.rules.get(id);
        return found ? structuredClone(found) : null;
      },
      findByKey: (
        matchType: CorrectionMatchType,
        pattern: string,
        txType: CategoryType,
      ): CategoryCorrectionRule | null => {
        const norm = pattern.trim().toLowerCase();
        for (const rule of this.state.rules.values()) {
          if (
            rule.matchType === matchType &&
            rule.txType === txType &&
            rule.pattern.trim().toLowerCase() === norm
          ) {
            return structuredClone(rule);
          }
        }
        return null;
      },
      create: (rule: CategoryCorrectionRule): CategoryCorrectionRule => {
        const copy = structuredClone(rule);
        this.state.rules.set(copy.id, copy);
        return structuredClone(copy);
      },
      update: (
        id: string,
        patch: Partial<Omit<CategoryCorrectionRule, 'id' | 'createdAt'>>,
      ): CategoryCorrectionRule | null => {
        const existing = this.state.rules.get(id);
        if (!existing) {
          return null;
        }
        const next: CategoryCorrectionRule = { ...existing, ...patch };
        this.state.rules.set(id, next);
        return structuredClone(next);
      },
      delete: (id: string): boolean => {
        return this.state.rules.delete(id);
      },
    };

    this.llmSettings = {
      get: (): LlmSettings | null => {
        return this.state.llmSettings ? structuredClone(this.state.llmSettings) : null;
      },
      save: (settings: LlmSettings): LlmSettings => {
        this.state.llmSettings = structuredClone(settings);
        return structuredClone(this.state.llmSettings);
      },
    };

    this.aiPromptPresets = {
      list: (): AiPromptPreset[] => {
        return [...this.state.promptPresets.values()]
          .sort((a, b) => {
            const aKey = a.lastUsedAt ?? a.updatedAt;
            const bKey = b.lastUsedAt ?? b.updatedAt;
            if (bKey !== aKey) return bKey.localeCompare(aKey);
            if (b.useCount !== a.useCount) return b.useCount - a.useCount;
            return b.createdAt.localeCompare(a.createdAt);
          })
          .map((p) => structuredClone(p));
      },
      getById: (id: string): AiPromptPreset | null => {
        const found = this.state.promptPresets.get(id);
        return found ? structuredClone(found) : null;
      },
      findByContent: (content: string): AiPromptPreset | null => {
        const norm = content.trim();
        for (const preset of this.state.promptPresets.values()) {
          if (preset.content.trim() === norm) {
            return structuredClone(preset);
          }
        }
        return null;
      },
      create: (preset: AiPromptPreset): AiPromptPreset => {
        const copy = structuredClone(preset);
        this.state.promptPresets.set(copy.id, copy);
        return structuredClone(copy);
      },
      update: (
        id: string,
        patch: Partial<Omit<AiPromptPreset, 'id' | 'createdAt'>>,
      ): AiPromptPreset | null => {
        const existing = this.state.promptPresets.get(id);
        if (!existing) {
          return null;
        }
        const next: AiPromptPreset = { ...existing, ...patch };
        this.state.promptPresets.set(id, next);
        return structuredClone(next);
      },
      delete: (id: string): boolean => {
        return this.state.promptPresets.delete(id);
      },
    };

    this.backupSettings = {
      get: (): BackupSettings | null => {
        return this.state.backupSettings ? structuredClone(this.state.backupSettings) : null;
      },
      save: (settings: BackupSettings): BackupSettings => {
        this.state.backupSettings = structuredClone(settings);
        return structuredClone(this.state.backupSettings);
      },
    };

    this.backupRecords = {
      list: (): BackupRecord[] => {
        return [...this.state.backupRecords.values()]
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .map((r) => structuredClone(r));
      },
      getById: (id: string): BackupRecord | null => {
        const found = this.state.backupRecords.get(id);
        return found ? structuredClone(found) : null;
      },
      create: (record: BackupRecord): BackupRecord => {
        const copy = structuredClone(record);
        this.state.backupRecords.set(copy.id, copy);
        return structuredClone(copy);
      },
      update: (
        id: string,
        patch: Partial<Omit<BackupRecord, 'id' | 'createdAt'>>,
      ): BackupRecord | null => {
        const existing = this.state.backupRecords.get(id);
        if (!existing) return null;
        const next: BackupRecord = { ...existing, ...patch };
        this.state.backupRecords.set(id, next);
        return structuredClone(next);
      },
      delete: (id: string): boolean => {
        return this.state.backupRecords.delete(id);
      },
    };

    this.mcpIdempotency = {
      get: (key: string): McpIdempotencyRecord | null => {
        const found = this.state.mcpIdempotency.get(key);
        return found ? structuredClone(found) : null;
      },
      save: (record: McpIdempotencyRecord): McpIdempotencyRecord => {
        const copy = structuredClone(record);
        this.state.mcpIdempotency.set(copy.key, copy);
        return structuredClone(copy);
      },
    };
  }

  createSnapshotFile(targetFilePath: string): void {
    const resolved = path.resolve(targetFilePath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(
      resolved,
      JSON.stringify({
        accounts: [...this.state.accounts.values()],
        transactions: [...this.state.transactions.values()],
      }),
      'utf8',
    );
  }

  runInTransaction<T>(fn: (stores: LedgerStores) => T): T {
    const snapshot: SnapshotState = {
      accounts: cloneMap(this.state.accounts),
      categories: cloneMap(this.state.categories),
      transactions: cloneMap(this.state.transactions),
      batches: cloneMap(this.state.batches),
      items: cloneMap(this.state.items),
      rules: cloneMap(this.state.rules),
      llmSettings: structuredClone(this.state.llmSettings),
      promptPresets: cloneMap(this.state.promptPresets),
      backupSettings: structuredClone(this.state.backupSettings),
      backupRecords: cloneMap(this.state.backupRecords),
      mcpIdempotency: cloneMap(this.state.mcpIdempotency),
    };

    try {
      return fn(this);
    } catch (err) {
      this.state = snapshot;
      throw err;
    }
  }
}

export class MockLlmVisionTransport implements LlmVisionTransport {
  readonly calls: LlmVisionRequest[] = [];
  private handler: (req: LlmVisionRequest) => Promise<string> | string;

  constructor(handler?: (req: LlmVisionRequest) => Promise<string> | string) {
    this.handler = handler ?? (() => JSON.stringify({ items: [] }));
  }

  setHandler(handler: (req: LlmVisionRequest) => Promise<string> | string): void {
    this.handler = handler;
  }

  async recognizeBill(req: LlmVisionRequest): Promise<string> {
    this.calls.push(req);
    return await this.handler(req);
  }
}
