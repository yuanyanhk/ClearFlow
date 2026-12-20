export type CurrencyCode = string;

export type AccountKind =
  | 'cash'
  | 'debit_card'
  | 'ewallet'
  | 'credit_card'
  | 'loan_liability'
  | 'investment'
  | 'other';

export type AccountGroup = 'asset' | 'liability';

export interface Account {
  id: string;
  name: string;
  kind: AccountKind;
  accountGroup: AccountGroup;
  currency: CurrencyCode;
  initialBalanceCents: number;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AccountWithBalance extends Account {
  balanceCents: number;
  balancesByCurrency: Record<CurrencyCode, number>;
}

export type CategoryType = 'expense' | 'income';
export type CategorySource = 'suishouji_default' | 'user_custom' | 'ai_suggested';

export interface Category {
  id: string;
  parentId: string | null;
  name: string;
  type: CategoryType;
  source: CategorySource;
  archived: boolean;
  createdAt: string;
}

export type TransactionType =
  | 'expense'
  | 'income'
  | 'transfer'
  | 'balance_adjustment'
  | 'liability_adjustment';

export type TransferKind = 'standard' | 'repayment';
export type TransactionSource = 'manual' | 'suishouji_import' | 'ai_screenshot';
export type TransactionStatus = 'posted';

export interface Transaction {
  id: string;
  type: TransactionType;
  transferKind: TransferKind | null;
  status: TransactionStatus;
  occurredAt: string;
  amountCents: number;
  currency: CurrencyCode;
  sourceAccountId: string;
  targetAccountId: string | null;
  categoryId: string | null;
  merchant: string;
  note: string;
  member: string;
  source: TransactionSource;
  externalHash: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PendingItemStatus = 'pending' | 'confirmed' | 'rejected';

export type CategoryResolution =
  | 'existing_category'
  | 'correction_memory'
  | 'suggested_new_category'
  | 'unassigned';

export interface SuggestedNewCategory {
  parentName: string;
  childName: string;
  type: CategoryType;
}

export interface PendingImportBatch {
  id: string;
  sourceLabel: string;
  modelUsed: string;
  createdAt: string;
}

export interface PendingImportItem {
  id: string;
  batchId: string;
  status: PendingItemStatus;
  occurredAt: string;
  type: 'expense' | 'income' | 'transfer';
  transferKind: TransferKind | null;
  amountCents: number;
  currency: CurrencyCode;
  sourceAccountId: string | null;
  targetAccountId: string | null;
  accountHint: string;
  targetAccountHint: string;
  categoryId: string | null;
  originalSuggestedCategoryId: string | null;
  categoryResolution: CategoryResolution;
  suggestedNewCategory: SuggestedNewCategory | null;
  matchedRuleId: string | null;
  merchant: string;
  note: string;
  rawText: string;
  confidence: number | null;
  confirmedTransactionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CorrectionMatchType = 'exact_merchant' | 'contains_keyword' | 'feature_signature';

export interface CategoryCorrectionRule {
  id: string;
  matchType: CorrectionMatchType;
  pattern: string;
  txType: CategoryType;
  targetCategoryId: string;
  priority: number;
  hitCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface LlmSettings {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  openRouterProviderOnly: string[];
  openRouterAllowFallbacks: boolean;
  updatedAt: string;
}

export interface LlmSettingsPublic {
  apiBaseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  model: string;
  timeoutMs: number;
  openRouterProviderOnly: string[];
  openRouterAllowFallbacks: boolean;
  updatedAt: string;
}

export interface TransactionFilter {
  startDate?: string;
  endDate?: string;
  type?: TransactionType;
  accountId?: string;
  categoryId?: string;
  currency?: CurrencyCode;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface TransactionBalanceAfter {
  sourceBalanceAfterCents: number;
  targetBalanceAfterCents: number | null;
}

export interface TransactionPage {
  items: Transaction[];
  totalCount: number;
  balancesAfterByTxId?: Record<string, TransactionBalanceAfter>;
}

export interface CurrencySummary {
  incomeCents: number;
  expenseCents: number;
  netCents: number;
  transferCents: number;
  transferInCents?: number;
  transferOutCents?: number;
  txCount: number;
}

export interface AccountCurrencyTotals {
  assetCents: number;
  liabilityCents: number;
  netWorthCents: number;
}

export interface SummaryResult {
  totalsByCurrency: Record<CurrencyCode, CurrencySummary>;
  accountTotalsByCurrency: Record<CurrencyCode, AccountCurrencyTotals>;
}

export interface ImportTypeCurrencySummary {
  count: number;
  sumCents: number;
}

export interface ImportTypeSummary {
  count: number;
  sumCents: number;
  byCurrency: Record<CurrencyCode, ImportTypeCurrencySummary>;
}

export interface ImportSummary {
  totalImported: number;
  skippedCount: number;
  byType: Record<TransactionType, ImportTypeSummary>;
}

export interface CreateAccountInput {
  name: string;
  kind: AccountKind;
  currency?: CurrencyCode;
  initialBalanceCents?: number;
}

export interface UpdateAccountInput {
  name?: string;
  kind?: AccountKind;
  initialBalanceCents?: number;
  archived?: boolean;
}

export interface CreateCategoryInput {
  parentId?: string | null;
  name: string;
  type: CategoryType;
  source?: CategorySource;
}

export interface UpdateCategoryInput {
  name?: string;
  archived?: boolean;
  parentId?: string | null;
}

export interface CreateTransactionInput {
  type: TransactionType;
  transferKind?: TransferKind | null;
  occurredAt: string;
  amountCents: number;
  currency?: CurrencyCode;
  sourceAccountId: string;
  targetAccountId?: string | null;
  categoryId?: string | null;
  merchant?: string;
  note?: string;
  member?: string;
  source?: TransactionSource;
  externalHash?: string | null;
}

export interface UpdateTransactionInput {
  type?: TransactionType;
  transferKind?: TransferKind | null;
  occurredAt?: string;
  amountCents?: number;
  currency?: CurrencyCode;
  sourceAccountId?: string;
  targetAccountId?: string | null;
  categoryId?: string | null;
  merchant?: string;
  note?: string;
  member?: string;
}

export interface AiPromptPreset {
  id: string;
  name: string;
  content: string;
  useCount: number;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SaveAiPromptPresetInput {
  name?: string;
  content: string;
}

export interface RecognizeScreenshotInput {
  imageBase64DataUrl: string;
  fileName?: string;
  defaultAccountId?: string | null;
  customPrompt?: string;
  savePromptToHistory?: boolean;
  promptPresetName?: string;
}

export interface RecognizeDocumentInput {
  content: string;
  fileName?: string;
  defaultAccountId?: string | null;
  customPrompt?: string;
  savePromptToHistory?: boolean;
  promptPresetName?: string;
}

export interface RecognizeScreenshotResult {
  batch: PendingImportBatch;
  items: PendingImportItem[];
  chunkCount?: number;
}

export interface UpdatePendingItemInput {
  occurredAt?: string;
  type?: 'expense' | 'income' | 'transfer';
  transferKind?: TransferKind | null;
  amountCents?: number;
  currency?: CurrencyCode;
  sourceAccountId?: string | null;
  targetAccountId?: string | null;
  categoryId?: string | null;
  suggestedNewCategory?: SuggestedNewCategory | null;
  merchant?: string;
  note?: string;
}

export interface ConfirmPendingItemInput {
  rememberRule?: boolean;
  approveNewCategory?: boolean;
}

export interface ConfirmPendingItemResult {
  item: PendingImportItem;
  transaction: Transaction;
  createdCategory: Category | null;
  updatedRule: CategoryCorrectionRule | null;
}

export interface ConfirmPendingBatchResult {
  batchId: string;
  confirmedItems: ConfirmPendingItemResult[];
}

export interface PendingImportsResult {
  batches: PendingImportBatch[];
  items: PendingImportItem[];
}

export interface UpdateLlmSettingsInput {
  apiBaseUrl: string;
  apiKey?: string;
  clearApiKey?: boolean;
  model: string;
  timeoutMs?: number;
  openRouterProviderOnly?: string[];
  openRouterAllowFallbacks?: boolean;
}

export interface TestLlmConnectionResult {
  ok: boolean;
  model: string;
  apiBaseUrl: string;
  latencyMs: number;
  replyPreview: string;
}

export interface BackupSettings {
  autoUploadGdrive: boolean;
  gdriveFolderId: string;
  gdriveClientId: string;
  gdriveClientSecret: string;
  gdriveRefreshToken: string;
  gdriveAccessToken: string;
  gdriveTokenExpiresAt: string;
  localSyncDir: string;
  updatedAt: string;
}

export interface BackupSettingsPublic {
  autoUploadGdrive: boolean;
  gdriveFolderId: string;
  gdriveClientId: string;
  hasClientSecret: boolean;
  clientSecretMasked: string;
  hasRefreshToken: boolean;
  hasAccessToken: boolean;
  gdriveConnected: boolean;
  gdriveTokenExpiresAt: string;
  localSyncDir: string;
  updatedAt: string;
}

export interface UpdateBackupSettingsInput {
  autoUploadGdrive?: boolean;
  gdriveFolderId?: string;
  gdriveClientId?: string;
  gdriveClientSecret?: string;
  clearClientSecret?: boolean;
  gdriveAccessToken?: string;
  clearGoogleAuth?: boolean;
  localSyncDir?: string;
}

export type BackupUploadStatus = 'local_only' | 'uploaded' | 'upload_failed';

export interface BackupRecord {
  id: string;
  fileName: string;
  localPath: string;
  sizeBytes: number;
  txCount: number;
  accountCount: number;
  gdriveStatus: BackupUploadStatus;
  gdriveFileId: string | null;
  gdriveWebViewLink: string | null;
  syncCopyPath: string | null;
  errorMessage: string | null;
  createdAt: string;
}

export interface CreateBackupInput {
  uploadToGoogleDrive?: boolean;
}

export interface CreateBackupResult {
  backup: BackupRecord;
  downloadUrl: string;
}

export type ClearFlowErrorCode =
  | 'VALIDATION_ERROR'
  | 'CURRENCY_MISMATCH'
  | 'INVALID_IMAGE'
  | 'LLM_NOT_CONFIGURED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'LLM_OUTPUT_TRUNCATED'
  | 'LLM_PARSE_ERROR'
  | 'LLM_UPSTREAM_ERROR'
  | 'LLM_TIMEOUT'
  | 'INTERNAL_ERROR';

export function statusForErrorCode(code: ClearFlowErrorCode): number {
  switch (code) {
    case 'VALIDATION_ERROR':
    case 'CURRENCY_MISMATCH':
    case 'INVALID_IMAGE':
    case 'LLM_NOT_CONFIGURED':
      return 400;
    case 'NOT_FOUND':
      return 404;
    case 'CONFLICT':
      return 409;
    case 'PAYLOAD_TOO_LARGE':
      return 413;
    case 'LLM_OUTPUT_TRUNCATED':
    case 'LLM_PARSE_ERROR':
      return 422;
    case 'LLM_UPSTREAM_ERROR':
      return 502;
    case 'LLM_TIMEOUT':
      return 504;
    case 'INTERNAL_ERROR':
      return 500;
  }
}

export class ClearFlowError extends Error {
  readonly code: ClearFlowErrorCode;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(code: ClearFlowErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ClearFlowError';
    this.code = code;
    this.statusCode = statusForErrorCode(code);
    this.details = details;
  }
}
