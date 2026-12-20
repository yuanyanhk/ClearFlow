import type {
  AccountWithBalance,
  AiPromptPreset,
  BackupRecord,
  BackupSettingsPublic,
  Category,
  CategoryCorrectionRule,
  CategoryType,
  ConfirmPendingBatchResult,
  ConfirmPendingItemInput,
  ConfirmPendingItemResult,
  CreateAccountInput,
  CreateBackupInput,
  CreateBackupResult,
  CreateCategoryInput,
  CreateTransactionInput,
  ImportSummary,
  LlmSettingsPublic,
  PendingImportItem,
  PendingImportsResult,
  RecognizeDocumentInput,
  RecognizeScreenshotInput,
  RecognizeScreenshotResult,
  SaveAiPromptPresetInput,
  SummaryResult,
  TestLlmConnectionResult,
  Transaction,
  TransactionFilter,
  TransactionPage,
  UpdateAccountInput,
  UpdateBackupSettingsInput,
  UpdateCategoryInput,
  UpdateLlmSettingsInput,
  UpdatePendingItemInput,
  UpdateTransactionInput,
} from '../core/types.ts';
import { buildTransactionFilterParams } from './format.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, {
    ...init,
    headers,
  });

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (!response.ok) {
        throw new ApiError(response.status, 'HTTP_ERROR', text || response.statusText);
      }
      throw new ApiError(response.status, 'INVALID_JSON', '服务端返回了非 JSON 数据');
    }
  }

  if (!response.ok) {
    const errObj =
      parsed && typeof parsed === 'object' && 'error' in parsed
        ? (parsed as { error?: { code?: string; message?: string } }).error
        : undefined;
    throw new ApiError(
      response.status,
      errObj?.code ?? 'HTTP_ERROR',
      errObj?.message ?? response.statusText ?? '请求失败',
    );
  }

  return parsed as T;
}

export const api = {
  // Accounts
  listAccounts(includeArchived = true): Promise<AccountWithBalance[]> {
    const qs = includeArchived ? '?includeArchived=true' : '';
    return requestJson<AccountWithBalance[]>(`/api/accounts${qs}`);
  },
  createAccount(input: CreateAccountInput): Promise<AccountWithBalance> {
    return requestJson<AccountWithBalance>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },
  updateAccount(id: string, input: UpdateAccountInput): Promise<AccountWithBalance> {
    return requestJson<AccountWithBalance>(`/api/accounts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  // Categories
  listCategories(options?: { type?: CategoryType; includeArchived?: boolean }): Promise<Category[]> {
    const params = new URLSearchParams();
    if (options?.type) {
      params.set('type', options.type);
    }
    if (options?.includeArchived) {
      params.set('includeArchived', 'true');
    }
    const qs = params.toString();
    return requestJson<Category[]>(`/api/categories${qs ? `?${qs}` : ''}`);
  },
  createCategory(input: CreateCategoryInput): Promise<Category> {
    return requestJson<Category>('/api/categories', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },
  updateCategory(id: string, input: UpdateCategoryInput): Promise<Category> {
    return requestJson<Category>(`/api/categories/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  // Transactions & Summary
  listTransactions(filter: TransactionFilter): Promise<TransactionPage> {
    const params = buildTransactionFilterParams(filter, { includePagination: true });
    const qs = params.toString();
    return requestJson<TransactionPage>(`/api/transactions${qs ? `?${qs}` : ''}`);
  },
  createTransaction(input: CreateTransactionInput): Promise<Transaction> {
    return requestJson<Transaction>('/api/transactions', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },
  updateTransaction(id: string, input: UpdateTransactionInput): Promise<Transaction> {
    return requestJson<Transaction>(`/api/transactions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },
  deleteTransaction(id: string): Promise<void> {
    return requestJson<void>(`/api/transactions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  getSummary(filter?: {
    startDate?: string;
    endDate?: string;
    currency?: string;
    accountId?: string;
  }): Promise<SummaryResult> {
    const params = new URLSearchParams();
    if (filter?.startDate) {
      params.set('startDate', filter.startDate);
    }
    if (filter?.endDate) {
      params.set('endDate', filter.endDate);
    }
    if (filter?.currency && filter.currency !== 'ALL') {
      params.set('currency', filter.currency);
    }
    if (filter?.accountId) {
      params.set('accountId', filter.accountId);
    }
    const qs = params.toString();
    return requestJson<SummaryResult>(`/api/summary${qs ? `?${qs}` : ''}`);
  },

  // Imports & Pending Queue
  importSuishouji(input: {
    fileName: string;
    contentBase64: string;
    skipDuplicates?: boolean;
  }): Promise<ImportSummary> {
    return requestJson<ImportSummary>('/api/imports/suishouji', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },
  recognizeScreenshot(input: RecognizeScreenshotInput): Promise<RecognizeScreenshotResult> {
    return requestJson<RecognizeScreenshotResult>('/api/imports/screenshot', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },
  recognizeDocument(input: RecognizeDocumentInput): Promise<RecognizeScreenshotResult> {
    return requestJson<RecognizeScreenshotResult>('/api/imports/document', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },
  listPromptPresets(): Promise<AiPromptPreset[]> {
    return requestJson<AiPromptPreset[]>('/api/imports/prompts');
  },
  savePromptPreset(input: SaveAiPromptPresetInput): Promise<AiPromptPreset> {
    return requestJson<AiPromptPreset>('/api/imports/prompts', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },
  deletePromptPreset(id: string): Promise<void> {
    return requestJson<void>(`/api/imports/prompts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  listPendingImports(status: 'pending' | 'all' = 'pending'): Promise<PendingImportsResult> {
    return requestJson<PendingImportsResult>(`/api/imports/pending?status=${status}`);
  },
  updatePendingItem(id: string, input: UpdatePendingItemInput): Promise<PendingImportItem> {
    return requestJson<PendingImportItem>(`/api/imports/pending/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },
  confirmPendingItem(
    id: string,
    input?: ConfirmPendingItemInput,
  ): Promise<ConfirmPendingItemResult> {
    return requestJson<ConfirmPendingItemResult>(
      `/api/imports/pending/${encodeURIComponent(id)}/confirm`,
      {
        method: 'POST',
        body: JSON.stringify(input ?? {}),
      },
    );
  },
  confirmPendingBatch(
    batchId: string,
    input?: ConfirmPendingItemInput & {
      itemOptions?: Record<string, ConfirmPendingItemInput>;
    },
  ): Promise<ConfirmPendingBatchResult> {
    return requestJson<ConfirmPendingBatchResult>(
      `/api/imports/batches/${encodeURIComponent(batchId)}/confirm`,
      {
        method: 'POST',
        body: JSON.stringify(input ?? {}),
      },
    );
  },
  rejectPendingItem(id: string): Promise<void> {
    return requestJson<void>(`/api/imports/pending/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // Correction Rules & LLM Settings
  listRules(): Promise<CategoryCorrectionRule[]> {
    return requestJson<CategoryCorrectionRule[]>('/api/rules');
  },
  deleteRule(id: string): Promise<void> {
    return requestJson<void>(`/api/rules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  getLlmSettings(): Promise<LlmSettingsPublic> {
    return requestJson<LlmSettingsPublic>('/api/settings/llm');
  },
  updateLlmSettings(input: UpdateLlmSettingsInput): Promise<LlmSettingsPublic> {
    return requestJson<LlmSettingsPublic>('/api/settings/llm', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  },
  testLlmConnection(): Promise<TestLlmConnectionResult> {
    return requestJson<TestLlmConnectionResult>('/api/settings/llm/test', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  // Snapshot Backups & Google Drive
  getBackupSettings(): Promise<BackupSettingsPublic> {
    return requestJson<BackupSettingsPublic>('/api/settings/backup');
  },
  updateBackupSettings(input: UpdateBackupSettingsInput): Promise<BackupSettingsPublic> {
    return requestJson<BackupSettingsPublic>('/api/settings/backup', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  },
  listBackups(): Promise<BackupRecord[]> {
    return requestJson<BackupRecord[]>('/api/backups');
  },
  createSnapshotBackup(input?: CreateBackupInput): Promise<CreateBackupResult> {
    return requestJson<CreateBackupResult>('/api/backups/snapshot', {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    });
  },
  uploadBackupToGoogleDrive(id: string): Promise<BackupRecord> {
    return requestJson<BackupRecord>(`/api/backups/${encodeURIComponent(id)}/upload-gdrive`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
  deleteBackup(id: string): Promise<void> {
    return requestJson<void>(`/api/backups/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  startGoogleDriveOAuth(): Promise<{ authUrl: string; redirectUri: string }> {
    return requestJson<{ authUrl: string; redirectUri: string }>(
      '/api/backups/gdrive/oauth/start',
    );
  },
  getBackupDownloadUrl(id: string): string {
    return `/api/backups/${encodeURIComponent(id)}/download`;
  },

  // Export URLs
  getExportUrl(format: 'xlsx' | 'csv', filter: TransactionFilter): string {
    const params = buildTransactionFilterParams(filter, { includePagination: false });
    const qs = params.toString();
    return `/api/export/${format}${qs ? `?${qs}` : ''}`;
  },
};
