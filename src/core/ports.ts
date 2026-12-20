import type {
  Account,
  AiPromptPreset,
  BackupRecord,
  BackupSettings,
  Category,
  CategoryCorrectionRule,
  CategoryType,
  CorrectionMatchType,
  CurrencyCode,
  LlmSettings,
  PendingImportBatch,
  PendingImportItem,
  PendingItemStatus,
  Transaction,
  TransactionFilter,
  TransactionPage,
} from './types.ts';

export interface IdGenerator {
  nextId(): string;
}

export interface Clock {
  nowIso(): string;
}

export class UuidGenerator implements IdGenerator {
  nextId(): string {
    return globalThis.crypto.randomUUID();
  }
}

export class SystemClock implements Clock {
  nowIso(): string {
    const now = new Date();
    const y = String(now.getFullYear()).padStart(4, '0');
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    return `${y}-${m}-${d}T${hh}:${mm}:${ss}`;
  }
}

export interface AccountRepo {
  list(options?: { includeArchived?: boolean }): Account[];
  getById(id: string): Account | null;
  findByName(name: string): Account | null;
  create(account: Account): Account;
  update(id: string, patch: Partial<Omit<Account, 'id' | 'createdAt'>>): Account | null;
}

export interface CategoryRepo {
  list(options?: { type?: CategoryType; includeArchived?: boolean }): Category[];
  getById(id: string): Category | null;
  findByParentAndName(parentId: string | null, name: string, type: CategoryType): Category | null;
  create(category: Category): Category;
  update(id: string, patch: Partial<Omit<Category, 'id' | 'createdAt'>>): Category | null;
}

export interface TransactionRepo {
  list(filter?: TransactionFilter): TransactionPage;
  listAllPosted(filter?: {
    startDate?: string;
    endDate?: string;
    currency?: CurrencyCode;
    accountId?: string;
  }): Transaction[];
  getById(id: string): Transaction | null;
  create(tx: Transaction): Transaction;
  update(id: string, patch: Partial<Omit<Transaction, 'id' | 'createdAt'>>): Transaction | null;
  delete(id: string): boolean;
  hasExternalHash(externalHash: string): boolean;
}

export interface PendingImportRepo {
  createBatch(batch: PendingImportBatch): PendingImportBatch;
  getBatchById(id: string): PendingImportBatch | null;
  listBatches(): PendingImportBatch[];
  createItems(items: PendingImportItem[]): PendingImportItem[];
  listItems(options?: { status?: PendingItemStatus | 'all'; batchId?: string }): PendingImportItem[];
  getItemById(id: string): PendingImportItem | null;
  updateItem(
    id: string,
    patch: Partial<Omit<PendingImportItem, 'id' | 'batchId' | 'createdAt'>>,
  ): PendingImportItem | null;
  deleteItem(id: string): boolean;
}

export interface CorrectionRuleRepo {
  list(): CategoryCorrectionRule[];
  getById(id: string): CategoryCorrectionRule | null;
  findByKey(
    matchType: CorrectionMatchType,
    pattern: string,
    txType: CategoryType,
  ): CategoryCorrectionRule | null;
  create(rule: CategoryCorrectionRule): CategoryCorrectionRule;
  update(
    id: string,
    patch: Partial<Omit<CategoryCorrectionRule, 'id' | 'createdAt'>>,
  ): CategoryCorrectionRule | null;
  delete(id: string): boolean;
}

export interface LlmSettingsRepo {
  get(): LlmSettings | null;
  save(settings: LlmSettings): LlmSettings;
}

export interface AiPromptPresetRepo {
  list(): AiPromptPreset[];
  getById(id: string): AiPromptPreset | null;
  findByContent(content: string): AiPromptPreset | null;
  create(preset: AiPromptPreset): AiPromptPreset;
  update(
    id: string,
    patch: Partial<Omit<AiPromptPreset, 'id' | 'createdAt'>>,
  ): AiPromptPreset | null;
  delete(id: string): boolean;
}

export interface BackupSettingsRepo {
  get(): BackupSettings | null;
  save(settings: BackupSettings): BackupSettings;
}

export interface BackupRecordRepo {
  list(): BackupRecord[];
  getById(id: string): BackupRecord | null;
  create(record: BackupRecord): BackupRecord;
  update(
    id: string,
    patch: Partial<Omit<BackupRecord, 'id' | 'createdAt'>>,
  ): BackupRecord | null;
  delete(id: string): boolean;
}

export interface McpIdempotencyRecord {
  key: string;
  toolName: string;
  responseJson: string;
  createdAt: string;
}

export interface McpIdempotencyRepo {
  get(key: string): McpIdempotencyRecord | null;
  save(record: McpIdempotencyRecord): McpIdempotencyRecord;
}

export interface LedgerStores {
  accounts: AccountRepo;
  categories: CategoryRepo;
  transactions: TransactionRepo;
  pendingImports: PendingImportRepo;
  correctionRules: CorrectionRuleRepo;
  llmSettings: LlmSettingsRepo;
  aiPromptPresets: AiPromptPresetRepo;
  backupSettings: BackupSettingsRepo;
  backupRecords: BackupRecordRepo;
  mcpIdempotency: McpIdempotencyRepo;
}

export interface StorageUnitOfWork extends LedgerStores {
  runInTransaction<T>(fn: (stores: LedgerStores) => T): T;
  createSnapshotFile?(targetFilePath: string): void;
}

export interface GoogleDriveUploadRequest {
  accessToken: string;
  fileName: string;
  mimeType: string;
  content: Buffer;
  folderId?: string;
}

export interface GoogleDriveUploadResult {
  fileId: string;
  name: string;
  webViewLink: string | null;
}

export interface GoogleDriveTokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds?: number;
}

export interface GoogleDriveTransport {
  uploadFile(req: GoogleDriveUploadRequest): Promise<GoogleDriveUploadResult>;
  refreshAccessToken(params: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  }): Promise<GoogleDriveTokenResponse>;
  exchangeAuthCode(params: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
  }): Promise<GoogleDriveTokenResponse>;
}

export interface OpenRouterProviderRouting {
  only: string[];
  allowFallbacks: boolean;
}

export interface LlmVisionRequest {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  systemPrompt: string;
  userPrompt: string;
  imageBase64DataUrl?: string;
  openRouterProvider?: OpenRouterProviderRouting;
}

export interface LlmVisionTransport {
  recognizeBill(req: LlmVisionRequest): Promise<string>;
}
