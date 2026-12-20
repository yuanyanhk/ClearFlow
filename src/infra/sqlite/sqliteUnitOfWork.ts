import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { expandDateFilterBound, normalizeCurrency } from '../../core/money.ts';
import type {
  AccountRepo,
  AiPromptPresetRepo,
  BackupRecordRepo,
  BackupSettingsRepo,
  CategoryRepo,
  CorrectionRuleRepo,
  LedgerStores,
  LlmSettingsRepo,
  McpIdempotencyRecord,
  McpIdempotencyRepo,
  PendingImportRepo,
  StorageUnitOfWork,
  TransactionRepo,
} from '../../core/ports.ts';
import type {
  Account,
  AccountGroup,
  AccountKind,
  AiPromptPreset,
  BackupRecord,
  BackupSettings,
  BackupUploadStatus,
  Category,
  CategoryCorrectionRule,
  CategoryResolution,
  CategorySource,
  CategoryType,
  CorrectionMatchType,
  CurrencyCode,
  LlmSettings,
  PendingImportBatch,
  PendingImportItem,
  PendingItemStatus,
  SuggestedNewCategory,
  Transaction,
  TransactionFilter,
  TransactionPage,
  TransactionSource,
  TransactionStatus,
  TransactionType,
  TransferKind,
} from '../../core/types.ts';
import { openSqliteDatabase } from './schema.ts';

type DbRow = Record<string, unknown>;
type SqlParam = null | number | bigint | string | NodeJS.ArrayBufferView;

function asString(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val : fallback;
}

function asNullableString(val: unknown): string | null {
  return typeof val === 'string' ? val : null;
}

function asInt(val: unknown, fallback = 0): number {
  if (typeof val === 'number') {
    return val;
  }
  if (typeof val === 'bigint') {
    return Number(val);
  }
  return fallback;
}

function asNullableNumber(val: unknown): number | null {
  if (typeof val === 'number') {
    return val;
  }
  if (typeof val === 'bigint') {
    return Number(val);
  }
  return null;
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function mapAccountRow(row: DbRow): Account {
  return {
    id: asString(row.id),
    name: asString(row.name),
    kind: asString(row.kind) as AccountKind,
    accountGroup: asString(row.account_group) as AccountGroup,
    currency: asString(row.currency, 'CNY'),
    initialBalanceCents: asInt(row.initial_balance_cents, 0),
    archived: asInt(row.archived, 0) === 1,
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapCategoryRow(row: DbRow): Category {
  return {
    id: asString(row.id),
    parentId: asNullableString(row.parent_id),
    name: asString(row.name),
    type: asString(row.type) as CategoryType,
    source: asString(row.source) as CategorySource,
    archived: asInt(row.archived, 0) === 1,
    createdAt: asString(row.created_at),
  };
}

function mapTransactionRow(row: DbRow): Transaction {
  return {
    id: asString(row.id),
    type: asString(row.type) as TransactionType,
    transferKind: asNullableString(row.transfer_kind) as TransferKind | null,
    status: asString(row.status, 'posted') as TransactionStatus,
    occurredAt: asString(row.occurred_at),
    amountCents: asInt(row.amount_cents, 0),
    currency: asString(row.currency, 'CNY'),
    sourceAccountId: asString(row.source_account_id),
    targetAccountId: asNullableString(row.target_account_id),
    categoryId: asNullableString(row.category_id),
    merchant: asString(row.merchant),
    note: asString(row.note),
    member: asString(row.member),
    source: asString(row.source, 'manual') as TransactionSource,
    externalHash: asNullableString(row.external_hash),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapBatchRow(row: DbRow): PendingImportBatch {
  return {
    id: asString(row.id),
    sourceLabel: asString(row.source_label),
    modelUsed: asString(row.model_used),
    createdAt: asString(row.created_at),
  };
}

function parseSuggestedCategoryJson(raw: unknown): SuggestedNewCategory | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.parentName === 'string' &&
      typeof parsed.childName === 'string' &&
      (parsed.type === 'expense' || parsed.type === 'income')
    ) {
      return {
        parentName: parsed.parentName,
        childName: parsed.childName,
        type: parsed.type,
      };
    }
  } catch {
    // Ignore malformed JSON
  }
  return null;
}

function mapPendingItemRow(row: DbRow): PendingImportItem {
  return {
    id: asString(row.id),
    batchId: asString(row.batch_id),
    status: asString(row.status, 'pending') as PendingItemStatus,
    occurredAt: asString(row.occurred_at),
    type: asString(row.type) as 'expense' | 'income' | 'transfer',
    transferKind: asNullableString(row.transfer_kind) as TransferKind | null,
    amountCents: asInt(row.amount_cents, 0),
    currency: asString(row.currency, 'CNY'),
    sourceAccountId: asNullableString(row.source_account_id),
    targetAccountId: asNullableString(row.target_account_id),
    accountHint: asString(row.account_hint),
    targetAccountHint: asString(row.target_account_hint),
    categoryId: asNullableString(row.category_id),
    originalSuggestedCategoryId: asNullableString(row.original_suggested_category_id),
    categoryResolution: asString(row.category_resolution, 'unassigned') as CategoryResolution,
    suggestedNewCategory: parseSuggestedCategoryJson(row.suggested_new_category_json),
    matchedRuleId: asNullableString(row.matched_rule_id),
    merchant: asString(row.merchant),
    note: asString(row.note),
    rawText: asString(row.raw_text),
    confidence: asNullableNumber(row.confidence),
    confirmedTransactionId: asNullableString(row.confirmed_transaction_id),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapRuleRow(row: DbRow): CategoryCorrectionRule {
  return {
    id: asString(row.id),
    matchType: asString(row.match_type) as CorrectionMatchType,
    pattern: asString(row.pattern),
    txType: asString(row.tx_type) as CategoryType,
    targetCategoryId: asString(row.target_category_id),
    priority: asInt(row.priority, 0),
    hitCount: asInt(row.hit_count, 0),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function parseStringArrayJson(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter((v) => v.length > 0);
    }
  } catch {
    // Ignore malformed JSON
  }
  return [];
}

function mapLlmSettingsRow(row: DbRow): LlmSettings {
  return {
    apiBaseUrl: asString(row.api_base_url),
    apiKey: asString(row.api_key),
    model: asString(row.model),
    timeoutMs: asInt(row.timeout_ms, 90000),
    openRouterProviderOnly: parseStringArrayJson(row.openrouter_provider_only_json),
    openRouterAllowFallbacks: asInt(row.openrouter_allow_fallbacks, 1) === 1,
    updatedAt: asString(row.updated_at),
  };
}

function mapAiPromptPresetRow(row: DbRow): AiPromptPreset {
  return {
    id: asString(row.id),
    name: asString(row.name),
    content: asString(row.content),
    useCount: asInt(row.use_count, 0),
    lastUsedAt: asNullableString(row.last_used_at),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapBackupSettingsRow(row: DbRow): BackupSettings {
  return {
    autoUploadGdrive: asInt(row.auto_upload_gdrive, 1) === 1,
    gdriveFolderId: asString(row.gdrive_folder_id),
    gdriveClientId: asString(row.gdrive_client_id),
    gdriveClientSecret: asString(row.gdrive_client_secret),
    gdriveRefreshToken: asString(row.gdrive_refresh_token),
    gdriveAccessToken: asString(row.gdrive_access_token),
    gdriveTokenExpiresAt: asString(row.gdrive_token_expires_at),
    localSyncDir: asString(row.local_sync_dir),
    updatedAt: asString(row.updated_at),
  };
}

function mapBackupRecordRow(row: DbRow): BackupRecord {
  return {
    id: asString(row.id),
    fileName: asString(row.file_name),
    localPath: asString(row.local_path),
    sizeBytes: asInt(row.size_bytes, 0),
    txCount: asInt(row.tx_count, 0),
    accountCount: asInt(row.account_count, 0),
    gdriveStatus: asString(row.gdrive_status, 'local_only') as BackupUploadStatus,
    gdriveFileId: asNullableString(row.gdrive_file_id),
    gdriveWebViewLink: asNullableString(row.gdrive_web_view_link),
    syncCopyPath: asNullableString(row.sync_copy_path),
    errorMessage: asNullableString(row.error_message),
    createdAt: asString(row.created_at),
  };
}

class SqliteAccountRepo implements AccountRepo {
  private readonly stmtListAll: StatementSync;
  private readonly stmtListActive: StatementSync;
  private readonly stmtGetById: StatementSync;
  private readonly stmtFindByName: StatementSync;
  private readonly stmtInsert: StatementSync;
  private readonly stmtUpdate: StatementSync;

  constructor(db: DatabaseSync) {
    this.stmtListAll = db.prepare(
      'SELECT * FROM accounts ORDER BY created_at ASC, name ASC',
    );
    this.stmtListActive = db.prepare(
      'SELECT * FROM accounts WHERE archived = 0 ORDER BY created_at ASC, name ASC',
    );
    this.stmtGetById = db.prepare('SELECT * FROM accounts WHERE id = ?');
    this.stmtFindByName = db.prepare('SELECT * FROM accounts WHERE trim(name) = trim(?)');
    this.stmtInsert = db.prepare(
      `INSERT INTO accounts (
        id, name, kind, account_group, currency, initial_balance_cents, archived, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdate = db.prepare(
      `UPDATE accounts
       SET name = ?, kind = ?, account_group = ?, currency = ?, initial_balance_cents = ?, archived = ?, updated_at = ?
       WHERE id = ?`,
    );
  }

  list(options?: { includeArchived?: boolean }): Account[] {
    const rows = options?.includeArchived ? this.stmtListAll.all() : this.stmtListActive.all();
    return rows.map((r) => mapAccountRow(r));
  }

  getById(id: string): Account | null {
    const row = this.stmtGetById.get(id);
    return row ? mapAccountRow(row) : null;
  }

  findByName(name: string): Account | null {
    const row = this.stmtFindByName.get(name.trim());
    return row ? mapAccountRow(row) : null;
  }

  create(account: Account): Account {
    this.stmtInsert.run(
      account.id,
      account.name,
      account.kind,
      account.accountGroup,
      account.currency,
      account.initialBalanceCents,
      account.archived ? 1 : 0,
      account.createdAt,
      account.updatedAt,
    );
    return { ...account };
  }

  update(id: string, patch: Partial<Omit<Account, 'id' | 'createdAt'>>): Account | null {
    const existing = this.getById(id);
    if (!existing) {
      return null;
    }
    const merged: Account = {
      ...existing,
      ...patch,
      id: existing.id,
      createdAt: existing.createdAt,
    };
    this.stmtUpdate.run(
      merged.name,
      merged.kind,
      merged.accountGroup,
      merged.currency,
      merged.initialBalanceCents,
      merged.archived ? 1 : 0,
      merged.updatedAt,
      id,
    );
    return merged;
  }
}

class SqliteCategoryRepo implements CategoryRepo {
  private readonly db: DatabaseSync;
  private readonly stmtGetById: StatementSync;
  private readonly stmtFindRoot: StatementSync;
  private readonly stmtFindChild: StatementSync;
  private readonly stmtInsert: StatementSync;
  private readonly stmtUpdate: StatementSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.stmtGetById = db.prepare('SELECT * FROM categories WHERE id = ?');
    this.stmtFindRoot = db.prepare(
      'SELECT * FROM categories WHERE parent_id IS NULL AND type = ? AND lower(trim(name)) = lower(trim(?)) LIMIT 1',
    );
    this.stmtFindChild = db.prepare(
      'SELECT * FROM categories WHERE parent_id = ? AND type = ? AND lower(trim(name)) = lower(trim(?)) LIMIT 1',
    );
    this.stmtInsert = db.prepare(
      `INSERT INTO categories (id, parent_id, name, type, source, archived, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdate = db.prepare(
      `UPDATE categories
       SET parent_id = ?, name = ?, type = ?, source = ?, archived = ?
       WHERE id = ?`,
    );
  }

  list(options?: { type?: CategoryType; includeArchived?: boolean }): Category[] {
    const conditions: string[] = [];
    const params: SqlParam[] = [];
    if (options?.type) {
      conditions.push('type = ?');
      params.push(options.type);
    }
    if (!options?.includeArchived) {
      conditions.push('archived = 0');
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `SELECT * FROM categories ${whereClause} ORDER BY (parent_id IS NOT NULL) ASC, created_at ASC, name ASC`;
    const rows = this.db.prepare(sql).all(...params);
    return rows.map((r) => mapCategoryRow(r));
  }

  getById(id: string): Category | null {
    const row = this.stmtGetById.get(id);
    return row ? mapCategoryRow(row) : null;
  }

  findByParentAndName(parentId: string | null, name: string, type: CategoryType): Category | null {
    const row =
      parentId === null
        ? this.stmtFindRoot.get(type, name)
        : this.stmtFindChild.get(parentId, type, name);
    return row ? mapCategoryRow(row) : null;
  }

  create(category: Category): Category {
    this.stmtInsert.run(
      category.id,
      category.parentId,
      category.name,
      category.type,
      category.source,
      category.archived ? 1 : 0,
      category.createdAt,
    );
    return { ...category };
  }

  update(id: string, patch: Partial<Omit<Category, 'id' | 'createdAt'>>): Category | null {
    const existing = this.getById(id);
    if (!existing) {
      return null;
    }
    const merged: Category = {
      ...existing,
      ...patch,
      id: existing.id,
      createdAt: existing.createdAt,
    };
    this.stmtUpdate.run(
      merged.parentId,
      merged.name,
      merged.type,
      merged.source,
      merged.archived ? 1 : 0,
      id,
    );
    return merged;
  }
}

class SqliteTransactionRepo implements TransactionRepo {
  private readonly db: DatabaseSync;
  private readonly stmtGetById: StatementSync;
  private readonly stmtInsert: StatementSync;
  private readonly stmtUpdate: StatementSync;
  private readonly stmtDelete: StatementSync;
  private readonly stmtHasExternalHash: StatementSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.stmtGetById = db.prepare('SELECT * FROM transactions WHERE id = ?');
    this.stmtInsert = db.prepare(
      `INSERT INTO transactions (
        id, type, transfer_kind, status, occurred_at, amount_cents, currency,
        source_account_id, target_account_id, category_id, merchant, note, member,
        source, external_hash, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdate = db.prepare(
      `UPDATE transactions
       SET type = ?, transfer_kind = ?, status = ?, occurred_at = ?, amount_cents = ?, currency = ?,
           source_account_id = ?, target_account_id = ?, category_id = ?, merchant = ?, note = ?, member = ?,
           source = ?, external_hash = ?, updated_at = ?
       WHERE id = ?`,
    );
    this.stmtDelete = db.prepare('DELETE FROM transactions WHERE id = ?');
    this.stmtHasExternalHash = db.prepare(
      'SELECT 1 AS found FROM transactions WHERE external_hash = ? LIMIT 1',
    );
  }

  list(filter?: TransactionFilter): TransactionPage {
    const conditions: string[] = ["status = 'posted'"];
    const params: SqlParam[] = [];

    if (filter?.startDate) {
      conditions.push('occurred_at >= ?');
      params.push(expandDateFilterBound(filter.startDate, 'start'));
    }
    if (filter?.endDate) {
      conditions.push('occurred_at <= ?');
      params.push(expandDateFilterBound(filter.endDate, 'end'));
    }
    if (filter?.type) {
      conditions.push('type = ?');
      params.push(filter.type);
    }
    if (filter?.accountId) {
      const accId = filter.accountId.trim();
      conditions.push('(source_account_id = ? OR target_account_id = ?)');
      params.push(accId, accId);
    }
    if (filter?.categoryId) {
      const catId = filter.categoryId.trim();
      conditions.push(
        '(category_id = ? OR category_id IN (SELECT id FROM categories WHERE parent_id = ?))',
      );
      params.push(catId, catId);
    }
    if (filter?.currency && filter.currency.trim().toUpperCase() !== 'ALL') {
      conditions.push('currency = ?');
      params.push(normalizeCurrency(filter.currency));
    }
    if (filter?.search) {
      const trimmed = filter.search.trim();
      if (trimmed) {
        const pattern = `%${escapeLikePattern(trimmed)}%`;
        conditions.push(
          "(merchant LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\' OR member LIKE ? ESCAPE '\\')",
        );
        params.push(pattern, pattern, pattern);
      }
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM transactions ${whereClause}`)
      .get(...params);
    const totalCount = countRow ? asInt(countRow.cnt, 0) : 0;

    let sql = `SELECT * FROM transactions ${whereClause} ORDER BY occurred_at DESC, created_at DESC, id DESC`;
    const dataParams: SqlParam[] = [...params];

    if (filter?.limit !== undefined) {
      sql += ' LIMIT ?';
      dataParams.push(filter.limit);
      if (filter.offset !== undefined) {
        sql += ' OFFSET ?';
        dataParams.push(filter.offset);
      }
    } else if (filter?.offset !== undefined && filter.offset > 0) {
      sql += ' LIMIT -1 OFFSET ?';
      dataParams.push(filter.offset);
    }

    const rows = this.db.prepare(sql).all(...dataParams);
    return {
      items: rows.map((r) => mapTransactionRow(r)),
      totalCount,
    };
  }

  listAllPosted(filter?: {
    startDate?: string;
    endDate?: string;
    currency?: CurrencyCode;
    accountId?: string;
  }): Transaction[] {
    const conditions: string[] = ["status = 'posted'"];
    const params: SqlParam[] = [];

    if (filter?.startDate) {
      conditions.push('occurred_at >= ?');
      params.push(expandDateFilterBound(filter.startDate, 'start'));
    }
    if (filter?.endDate) {
      conditions.push('occurred_at <= ?');
      params.push(expandDateFilterBound(filter.endDate, 'end'));
    }
    if (filter?.currency && filter.currency.trim().toUpperCase() !== 'ALL') {
      conditions.push('currency = ?');
      params.push(normalizeCurrency(filter.currency));
    }
    if (filter?.accountId) {
      const accId = filter.accountId.trim();
      conditions.push('(source_account_id = ? OR target_account_id = ?)');
      params.push(accId, accId);
    }

    const sql = `SELECT * FROM transactions WHERE ${conditions.join(' AND ')} ORDER BY occurred_at DESC, created_at DESC, id DESC`;
    const rows = this.db.prepare(sql).all(...params);
    return rows.map((r) => mapTransactionRow(r));
  }

  getById(id: string): Transaction | null {
    const row = this.stmtGetById.get(id);
    return row ? mapTransactionRow(row) : null;
  }

  create(tx: Transaction): Transaction {
    this.stmtInsert.run(
      tx.id,
      tx.type,
      tx.transferKind,
      tx.status,
      tx.occurredAt,
      tx.amountCents,
      tx.currency,
      tx.sourceAccountId,
      tx.targetAccountId,
      tx.categoryId,
      tx.merchant,
      tx.note,
      tx.member,
      tx.source,
      tx.externalHash,
      tx.createdAt,
      tx.updatedAt,
    );
    return { ...tx };
  }

  update(id: string, patch: Partial<Omit<Transaction, 'id' | 'createdAt'>>): Transaction | null {
    const existing = this.getById(id);
    if (!existing) {
      return null;
    }
    const merged: Transaction = {
      ...existing,
      ...patch,
      id: existing.id,
      createdAt: existing.createdAt,
    };
    this.stmtUpdate.run(
      merged.type,
      merged.transferKind,
      merged.status,
      merged.occurredAt,
      merged.amountCents,
      merged.currency,
      merged.sourceAccountId,
      merged.targetAccountId,
      merged.categoryId,
      merged.merchant,
      merged.note,
      merged.member,
      merged.source,
      merged.externalHash,
      merged.updatedAt,
      id,
    );
    return merged;
  }

  delete(id: string): boolean {
    const result = this.stmtDelete.run(id);
    return Number(result.changes) > 0;
  }

  hasExternalHash(externalHash: string): boolean {
    const row = this.stmtHasExternalHash.get(externalHash);
    return row !== undefined;
  }
}

class SqlitePendingImportRepo implements PendingImportRepo {
  private readonly db: DatabaseSync;
  private readonly stmtInsertBatch: StatementSync;
  private readonly stmtGetBatchById: StatementSync;
  private readonly stmtListBatches: StatementSync;
  private readonly stmtInsertItem: StatementSync;
  private readonly stmtGetItemById: StatementSync;
  private readonly stmtUpdateItem: StatementSync;
  private readonly stmtDeleteItem: StatementSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.stmtInsertBatch = db.prepare(
      'INSERT INTO pending_import_batches (id, source_label, model_used, created_at) VALUES (?, ?, ?, ?)',
    );
    this.stmtGetBatchById = db.prepare('SELECT * FROM pending_import_batches WHERE id = ?');
    this.stmtListBatches = db.prepare(
      'SELECT * FROM pending_import_batches ORDER BY created_at DESC, rowid DESC',
    );
    this.stmtInsertItem = db.prepare(
      `INSERT INTO pending_import_items (
        id, batch_id, status, occurred_at, type, transfer_kind, amount_cents, currency,
        source_account_id, target_account_id, account_hint, target_account_hint,
        category_id, original_suggested_category_id, category_resolution,
        suggested_new_category_json, matched_rule_id, merchant, note, raw_text,
        confidence, confirmed_transaction_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtGetItemById = db.prepare('SELECT * FROM pending_import_items WHERE id = ?');
    this.stmtUpdateItem = db.prepare(
      `UPDATE pending_import_items
       SET status = ?, occurred_at = ?, type = ?, transfer_kind = ?, amount_cents = ?, currency = ?,
           source_account_id = ?, target_account_id = ?, account_hint = ?, target_account_hint = ?,
           category_id = ?, original_suggested_category_id = ?, category_resolution = ?,
           suggested_new_category_json = ?, matched_rule_id = ?, merchant = ?, note = ?, raw_text = ?,
           confidence = ?, confirmed_transaction_id = ?, updated_at = ?
       WHERE id = ?`,
    );
    this.stmtDeleteItem = db.prepare('DELETE FROM pending_import_items WHERE id = ?');
  }

  createBatch(batch: PendingImportBatch): PendingImportBatch {
    this.stmtInsertBatch.run(batch.id, batch.sourceLabel, batch.modelUsed, batch.createdAt);
    return { ...batch };
  }

  getBatchById(id: string): PendingImportBatch | null {
    const row = this.stmtGetBatchById.get(id);
    return row ? mapBatchRow(row) : null;
  }

  listBatches(): PendingImportBatch[] {
    return this.stmtListBatches.all().map((r) => mapBatchRow(r));
  }

  createItems(items: PendingImportItem[]): PendingImportItem[] {
    for (const item of items) {
      this.stmtInsertItem.run(
        item.id,
        item.batchId,
        item.status,
        item.occurredAt,
        item.type,
        item.transferKind,
        item.amountCents,
        item.currency,
        item.sourceAccountId,
        item.targetAccountId,
        item.accountHint,
        item.targetAccountHint,
        item.categoryId,
        item.originalSuggestedCategoryId,
        item.categoryResolution,
        item.suggestedNewCategory ? JSON.stringify(item.suggestedNewCategory) : null,
        item.matchedRuleId,
        item.merchant,
        item.note,
        item.rawText,
        item.confidence,
        item.confirmedTransactionId,
        item.createdAt,
        item.updatedAt,
      );
    }
    return items.map((item) => ({
      ...item,
      suggestedNewCategory: item.suggestedNewCategory ? { ...item.suggestedNewCategory } : null,
    }));
  }

  listItems(options?: { status?: PendingItemStatus | 'all'; batchId?: string }): PendingImportItem[] {
    const conditions: string[] = [];
    const params: SqlParam[] = [];
    if (options?.status && options.status !== 'all') {
      conditions.push('status = ?');
      params.push(options.status);
    }
    if (options?.batchId) {
      conditions.push('batch_id = ?');
      params.push(options.batchId);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `SELECT * FROM pending_import_items ${whereClause} ORDER BY created_at DESC, rowid ASC`;
    return this.db.prepare(sql).all(...params).map((r) => mapPendingItemRow(r));
  }

  getItemById(id: string): PendingImportItem | null {
    const row = this.stmtGetItemById.get(id);
    return row ? mapPendingItemRow(row) : null;
  }

  updateItem(
    id: string,
    patch: Partial<Omit<PendingImportItem, 'id' | 'batchId' | 'createdAt'>>,
  ): PendingImportItem | null {
    const existing = this.getItemById(id);
    if (!existing) {
      return null;
    }
    const merged: PendingImportItem = {
      ...existing,
      ...patch,
      id: existing.id,
      batchId: existing.batchId,
      createdAt: existing.createdAt,
    };
    this.stmtUpdateItem.run(
      merged.status,
      merged.occurredAt,
      merged.type,
      merged.transferKind,
      merged.amountCents,
      merged.currency,
      merged.sourceAccountId,
      merged.targetAccountId,
      merged.accountHint,
      merged.targetAccountHint,
      merged.categoryId,
      merged.originalSuggestedCategoryId,
      merged.categoryResolution,
      merged.suggestedNewCategory ? JSON.stringify(merged.suggestedNewCategory) : null,
      merged.matchedRuleId,
      merged.merchant,
      merged.note,
      merged.rawText,
      merged.confidence,
      merged.confirmedTransactionId,
      merged.updatedAt,
      id,
    );
    return merged;
  }

  deleteItem(id: string): boolean {
    const result = this.stmtDeleteItem.run(id);
    return Number(result.changes) > 0;
  }
}

class SqliteCorrectionRuleRepo implements CorrectionRuleRepo {
  private readonly stmtList: StatementSync;
  private readonly stmtGetById: StatementSync;
  private readonly stmtFindByKey: StatementSync;
  private readonly stmtInsert: StatementSync;
  private readonly stmtUpdate: StatementSync;
  private readonly stmtDelete: StatementSync;

  constructor(db: DatabaseSync) {
    this.stmtList = db.prepare(
      'SELECT * FROM category_correction_rules ORDER BY priority DESC, hit_count DESC, updated_at DESC',
    );
    this.stmtGetById = db.prepare('SELECT * FROM category_correction_rules WHERE id = ?');
    this.stmtFindByKey = db.prepare(
      'SELECT * FROM category_correction_rules WHERE match_type = ? AND pattern = ? AND tx_type = ? LIMIT 1',
    );
    this.stmtInsert = db.prepare(
      `INSERT INTO category_correction_rules (
        id, match_type, pattern, tx_type, target_category_id, priority, hit_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdate = db.prepare(
      `UPDATE category_correction_rules
       SET match_type = ?, pattern = ?, tx_type = ?, target_category_id = ?, priority = ?, hit_count = ?, updated_at = ?
       WHERE id = ?`,
    );
    this.stmtDelete = db.prepare('DELETE FROM category_correction_rules WHERE id = ?');
  }

  list(): CategoryCorrectionRule[] {
    return this.stmtList.all().map((r) => mapRuleRow(r));
  }

  getById(id: string): CategoryCorrectionRule | null {
    const row = this.stmtGetById.get(id);
    return row ? mapRuleRow(row) : null;
  }

  findByKey(
    matchType: CorrectionMatchType,
    pattern: string,
    txType: CategoryType,
  ): CategoryCorrectionRule | null {
    const row = this.stmtFindByKey.get(matchType, pattern, txType);
    return row ? mapRuleRow(row) : null;
  }

  create(rule: CategoryCorrectionRule): CategoryCorrectionRule {
    this.stmtInsert.run(
      rule.id,
      rule.matchType,
      rule.pattern,
      rule.txType,
      rule.targetCategoryId,
      rule.priority,
      rule.hitCount,
      rule.createdAt,
      rule.updatedAt,
    );
    return { ...rule };
  }

  update(
    id: string,
    patch: Partial<Omit<CategoryCorrectionRule, 'id' | 'createdAt'>>,
  ): CategoryCorrectionRule | null {
    const existing = this.getById(id);
    if (!existing) {
      return null;
    }
    const merged: CategoryCorrectionRule = {
      ...existing,
      ...patch,
      id: existing.id,
      createdAt: existing.createdAt,
    };
    this.stmtUpdate.run(
      merged.matchType,
      merged.pattern,
      merged.txType,
      merged.targetCategoryId,
      merged.priority,
      merged.hitCount,
      merged.updatedAt,
      id,
    );
    return merged;
  }

  delete(id: string): boolean {
    const result = this.stmtDelete.run(id);
    return Number(result.changes) > 0;
  }
}

class SqliteLlmSettingsRepo implements LlmSettingsRepo {
  private readonly stmtGet: StatementSync;
  private readonly stmtUpsert: StatementSync;

  constructor(db: DatabaseSync) {
    this.stmtGet = db.prepare('SELECT * FROM llm_settings WHERE id = 1');
    this.stmtUpsert = db.prepare(
      `INSERT INTO llm_settings (
        id, api_base_url, api_key, model, timeout_ms,
        openrouter_provider_only_json, openrouter_allow_fallbacks, updated_at
      )
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         api_base_url = excluded.api_base_url,
         api_key = excluded.api_key,
         model = excluded.model,
         timeout_ms = excluded.timeout_ms,
         openrouter_provider_only_json = excluded.openrouter_provider_only_json,
         openrouter_allow_fallbacks = excluded.openrouter_allow_fallbacks,
         updated_at = excluded.updated_at`,
    );
  }

  get(): LlmSettings | null {
    const row = this.stmtGet.get();
    return row ? mapLlmSettingsRow(row) : null;
  }

  save(settings: LlmSettings): LlmSettings {
    this.stmtUpsert.run(
      settings.apiBaseUrl,
      settings.apiKey,
      settings.model,
      settings.timeoutMs,
      JSON.stringify(settings.openRouterProviderOnly ?? []),
      settings.openRouterAllowFallbacks === false ? 0 : 1,
      settings.updatedAt,
    );
    return {
      ...settings,
      openRouterProviderOnly: [...(settings.openRouterProviderOnly ?? [])],
      openRouterAllowFallbacks: settings.openRouterAllowFallbacks !== false,
    };
  }
}

class SqliteAiPromptPresetRepo implements AiPromptPresetRepo {
  private readonly stmtList: StatementSync;
  private readonly stmtGetById: StatementSync;
  private readonly stmtFindByContent: StatementSync;
  private readonly stmtInsert: StatementSync;
  private readonly stmtUpdate: StatementSync;
  private readonly stmtDelete: StatementSync;

  constructor(db: DatabaseSync) {
    this.stmtList = db.prepare(
      `SELECT * FROM ai_prompt_presets
       ORDER BY COALESCE(last_used_at, updated_at) DESC, use_count DESC, created_at DESC`,
    );
    this.stmtGetById = db.prepare('SELECT * FROM ai_prompt_presets WHERE id = ?');
    this.stmtFindByContent = db.prepare(
      'SELECT * FROM ai_prompt_presets WHERE trim(content) = trim(?) LIMIT 1',
    );
    this.stmtInsert = db.prepare(
      `INSERT INTO ai_prompt_presets (
        id, name, content, use_count, last_used_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdate = db.prepare(
      `UPDATE ai_prompt_presets
       SET name = ?, content = ?, use_count = ?, last_used_at = ?, updated_at = ?
       WHERE id = ?`,
    );
    this.stmtDelete = db.prepare('DELETE FROM ai_prompt_presets WHERE id = ?');
  }

  list(): AiPromptPreset[] {
    return this.stmtList.all().map((r) => mapAiPromptPresetRow(r));
  }

  getById(id: string): AiPromptPreset | null {
    const row = this.stmtGetById.get(id);
    return row ? mapAiPromptPresetRow(row) : null;
  }

  findByContent(content: string): AiPromptPreset | null {
    const row = this.stmtFindByContent.get(content.trim());
    return row ? mapAiPromptPresetRow(row) : null;
  }

  create(preset: AiPromptPreset): AiPromptPreset {
    this.stmtInsert.run(
      preset.id,
      preset.name,
      preset.content,
      preset.useCount,
      preset.lastUsedAt,
      preset.createdAt,
      preset.updatedAt,
    );
    return { ...preset };
  }

  update(
    id: string,
    patch: Partial<Omit<AiPromptPreset, 'id' | 'createdAt'>>,
  ): AiPromptPreset | null {
    const existing = this.getById(id);
    if (!existing) {
      return null;
    }
    const merged: AiPromptPreset = {
      ...existing,
      ...patch,
      id: existing.id,
      createdAt: existing.createdAt,
    };
    this.stmtUpdate.run(
      merged.name,
      merged.content,
      merged.useCount,
      merged.lastUsedAt,
      merged.updatedAt,
      id,
    );
    return merged;
  }

  delete(id: string): boolean {
    const result = this.stmtDelete.run(id);
    return Number(result.changes) > 0;
  }
}

class SqliteBackupSettingsRepo implements BackupSettingsRepo {
  private readonly stmtGet: StatementSync;
  private readonly stmtUpsert: StatementSync;

  constructor(db: DatabaseSync) {
    this.stmtGet = db.prepare('SELECT * FROM backup_settings WHERE id = 1');
    this.stmtUpsert = db.prepare(
      `INSERT INTO backup_settings (
        id, auto_upload_gdrive, gdrive_folder_id, gdrive_client_id, gdrive_client_secret,
        gdrive_refresh_token, gdrive_access_token, gdrive_token_expires_at, local_sync_dir, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        auto_upload_gdrive = excluded.auto_upload_gdrive,
        gdrive_folder_id = excluded.gdrive_folder_id,
        gdrive_client_id = excluded.gdrive_client_id,
        gdrive_client_secret = excluded.gdrive_client_secret,
        gdrive_refresh_token = excluded.gdrive_refresh_token,
        gdrive_access_token = excluded.gdrive_access_token,
        gdrive_token_expires_at = excluded.gdrive_token_expires_at,
        local_sync_dir = excluded.local_sync_dir,
        updated_at = excluded.updated_at`,
    );
  }

  get(): BackupSettings | null {
    const row = this.stmtGet.get();
    return row ? mapBackupSettingsRow(row) : null;
  }

  save(settings: BackupSettings): BackupSettings {
    this.stmtUpsert.run(
      settings.autoUploadGdrive ? 1 : 0,
      settings.gdriveFolderId,
      settings.gdriveClientId,
      settings.gdriveClientSecret,
      settings.gdriveRefreshToken,
      settings.gdriveAccessToken,
      settings.gdriveTokenExpiresAt,
      settings.localSyncDir,
      settings.updatedAt,
    );
    return { ...settings };
  }
}

class SqliteBackupRecordRepo implements BackupRecordRepo {
  private readonly stmtList: StatementSync;
  private readonly stmtGetById: StatementSync;
  private readonly stmtInsert: StatementSync;
  private readonly stmtUpdate: StatementSync;
  private readonly stmtDelete: StatementSync;

  constructor(db: DatabaseSync) {
    this.stmtList = db.prepare('SELECT * FROM backup_records ORDER BY created_at DESC, id DESC');
    this.stmtGetById = db.prepare('SELECT * FROM backup_records WHERE id = ?');
    this.stmtInsert = db.prepare(
      `INSERT INTO backup_records (
        id, file_name, local_path, size_bytes, tx_count, account_count,
        gdrive_status, gdrive_file_id, gdrive_web_view_link, sync_copy_path, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdate = db.prepare(
      `UPDATE backup_records
       SET file_name = ?, local_path = ?, size_bytes = ?, tx_count = ?, account_count = ?,
           gdrive_status = ?, gdrive_file_id = ?, gdrive_web_view_link = ?, sync_copy_path = ?, error_message = ?
       WHERE id = ?`,
    );
    this.stmtDelete = db.prepare('DELETE FROM backup_records WHERE id = ?');
  }

  list(): BackupRecord[] {
    return this.stmtList.all().map((r) => mapBackupRecordRow(r));
  }

  getById(id: string): BackupRecord | null {
    const row = this.stmtGetById.get(id);
    return row ? mapBackupRecordRow(row) : null;
  }

  create(record: BackupRecord): BackupRecord {
    this.stmtInsert.run(
      record.id,
      record.fileName,
      record.localPath,
      record.sizeBytes,
      record.txCount,
      record.accountCount,
      record.gdriveStatus,
      record.gdriveFileId,
      record.gdriveWebViewLink,
      record.syncCopyPath,
      record.errorMessage,
      record.createdAt,
    );
    return { ...record };
  }

  update(
    id: string,
    patch: Partial<Omit<BackupRecord, 'id' | 'createdAt'>>,
  ): BackupRecord | null {
    const existing = this.getById(id);
    if (!existing) {
      return null;
    }
    const merged: BackupRecord = {
      ...existing,
      ...patch,
      id: existing.id,
      createdAt: existing.createdAt,
    };
    this.stmtUpdate.run(
      merged.fileName,
      merged.localPath,
      merged.sizeBytes,
      merged.txCount,
      merged.accountCount,
      merged.gdriveStatus,
      merged.gdriveFileId,
      merged.gdriveWebViewLink,
      merged.syncCopyPath,
      merged.errorMessage,
      id,
    );
    return merged;
  }

  delete(id: string): boolean {
    const result = this.stmtDelete.run(id);
    return Number(result.changes) > 0;
  }
}

class SqliteMcpIdempotencyRepo implements McpIdempotencyRepo {
  private readonly stmtGet: StatementSync;
  private readonly stmtUpsert: StatementSync;

  constructor(db: DatabaseSync) {
    this.stmtGet = db.prepare('SELECT * FROM mcp_idempotency_keys WHERE key = ?');
    this.stmtUpsert = db.prepare(
      `INSERT INTO mcp_idempotency_keys (key, tool_name, response_json, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         tool_name = excluded.tool_name,
         response_json = excluded.response_json`,
    );
  }

  get(key: string): McpIdempotencyRecord | null {
    const row = this.stmtGet.get(key);
    if (!row) return null;
    return {
      key: asString(row.key),
      toolName: asString(row.tool_name),
      responseJson: asString(row.response_json),
      createdAt: asString(row.created_at),
    };
  }

  save(record: McpIdempotencyRecord): McpIdempotencyRecord {
    this.stmtUpsert.run(record.key, record.toolName, record.responseJson, record.createdAt);
    return { ...record };
  }
}

export class SqliteUnitOfWork implements StorageUnitOfWork {
  readonly dbPath: string;
  readonly db: DatabaseSync;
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

  private txDepth = 0;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.db = openSqliteDatabase(dbPath);
    this.accounts = new SqliteAccountRepo(this.db);
    this.categories = new SqliteCategoryRepo(this.db);
    this.transactions = new SqliteTransactionRepo(this.db);
    this.pendingImports = new SqlitePendingImportRepo(this.db);
    this.correctionRules = new SqliteCorrectionRuleRepo(this.db);
    this.llmSettings = new SqliteLlmSettingsRepo(this.db);
    this.aiPromptPresets = new SqliteAiPromptPresetRepo(this.db);
    this.backupSettings = new SqliteBackupSettingsRepo(this.db);
    this.backupRecords = new SqliteBackupRecordRepo(this.db);
    this.mcpIdempotency = new SqliteMcpIdempotencyRepo(this.db);
  }

  createSnapshotFile(targetFilePath: string): void {
    const resolved = path.resolve(targetFilePath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
    this.db.prepare('VACUUM INTO ?').run(resolved);
  }

  runInTransaction<T>(fn: (stores: LedgerStores) => T): T {
    const stores: LedgerStores = {
      accounts: this.accounts,
      categories: this.categories,
      transactions: this.transactions,
      pendingImports: this.pendingImports,
      correctionRules: this.correctionRules,
      llmSettings: this.llmSettings,
      aiPromptPresets: this.aiPromptPresets,
      backupSettings: this.backupSettings,
      backupRecords: this.backupRecords,
      mcpIdempotency: this.mcpIdempotency,
    };

    if (this.txDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
      this.txDepth = 1;
      try {
        const result = fn(stores);
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error if transaction was already aborted
        }
        throw err;
      } finally {
        this.txDepth = 0;
      }
    }

    const spName = `sp_${this.txDepth}`;
    this.txDepth += 1;
    this.db.exec(`SAVEPOINT ${spName}`);
    try {
      const result = fn(stores);
      this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      } catch {
        // Ignore savepoint rollback error
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  close(): void {
    if (this.db.isOpen) {
      this.db.close();
    }
  }
}
