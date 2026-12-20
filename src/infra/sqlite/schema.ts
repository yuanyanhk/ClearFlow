import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SQLITE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN (
    'cash', 'debit_card', 'ewallet', 'credit_card', 'loan_liability', 'investment', 'other'
  )),
  account_group TEXT NOT NULL CHECK (account_group IN ('asset', 'liability')),
  currency TEXT NOT NULL DEFAULT 'CNY',
  initial_balance_cents INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES categories(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('expense', 'income')),
  source TEXT NOT NULL CHECK (source IN ('suishouji_default', 'user_custom', 'ai_suggested')),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_unique_root
  ON categories(type, lower(trim(name)))
  WHERE parent_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_unique_child
  ON categories(type, parent_id, lower(trim(name)))
  WHERE parent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_categories_type_parent
  ON categories(type, parent_id, archived);

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN (
    'expense', 'income', 'transfer', 'balance_adjustment', 'liability_adjustment'
  )),
  transfer_kind TEXT CHECK (transfer_kind IN ('standard', 'repayment') OR transfer_kind IS NULL),
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted')),
  occurred_at TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  source_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  target_account_id TEXT REFERENCES accounts(id) ON DELETE RESTRICT,
  category_id TEXT REFERENCES categories(id) ON DELETE RESTRICT,
  merchant TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  member TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('manual', 'suishouji_import', 'ai_screenshot')),
  external_hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_transactions_external_hash
  ON transactions(external_hash)
  WHERE external_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_transactions_occurred_at
  ON transactions(occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_transactions_type_currency
  ON transactions(type, currency, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_transactions_source_account
  ON transactions(source_account_id, currency);

CREATE INDEX IF NOT EXISTS idx_transactions_target_account
  ON transactions(target_account_id, currency);

CREATE INDEX IF NOT EXISTS idx_transactions_category
  ON transactions(category_id);

CREATE TABLE IF NOT EXISTS pending_import_batches (
  id TEXT PRIMARY KEY,
  source_label TEXT NOT NULL,
  model_used TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_import_items (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES pending_import_batches(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected')),
  occurred_at TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('expense', 'income', 'transfer')),
  transfer_kind TEXT CHECK (transfer_kind IN ('standard', 'repayment') OR transfer_kind IS NULL),
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  source_account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  target_account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  account_hint TEXT NOT NULL DEFAULT '',
  target_account_hint TEXT NOT NULL DEFAULT '',
  category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  original_suggested_category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  category_resolution TEXT NOT NULL CHECK (category_resolution IN (
    'existing_category', 'correction_memory', 'suggested_new_category', 'unassigned'
  )),
  suggested_new_category_json TEXT,
  matched_rule_id TEXT REFERENCES category_correction_rules(id) ON DELETE SET NULL,
  merchant TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  raw_text TEXT NOT NULL DEFAULT '',
  confidence REAL,
  confirmed_transaction_id TEXT REFERENCES transactions(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_items_status_batch
  ON pending_import_items(status, batch_id, created_at DESC);

CREATE TABLE IF NOT EXISTS category_correction_rules (
  id TEXT PRIMARY KEY,
  match_type TEXT NOT NULL CHECK (match_type IN (
    'exact_merchant', 'contains_keyword', 'feature_signature'
  )),
  pattern TEXT NOT NULL,
  tx_type TEXT NOT NULL CHECK (tx_type IN ('expense', 'income')),
  target_category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_correction_rules_unique
  ON category_correction_rules(match_type, tx_type, pattern);

CREATE INDEX IF NOT EXISTS idx_correction_rules_lookup
  ON category_correction_rules(tx_type, priority DESC, hit_count DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS llm_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  api_base_url TEXT NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  timeout_ms INTEGER NOT NULL DEFAULT 90000,
  openrouter_provider_only_json TEXT NOT NULL DEFAULT '[]',
  openrouter_allow_fallbacks INTEGER NOT NULL DEFAULT 1 CHECK (openrouter_allow_fallbacks IN (0, 1)),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_prompt_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  content TEXT NOT NULL,
  use_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_prompt_presets_recent
  ON ai_prompt_presets(COALESCE(last_used_at, updated_at) DESC, use_count DESC);

CREATE TABLE IF NOT EXISTS backup_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  auto_upload_gdrive INTEGER NOT NULL DEFAULT 1 CHECK (auto_upload_gdrive IN (0, 1)),
  gdrive_folder_id TEXT NOT NULL DEFAULT '',
  gdrive_client_id TEXT NOT NULL DEFAULT '',
  gdrive_client_secret TEXT NOT NULL DEFAULT '',
  gdrive_refresh_token TEXT NOT NULL DEFAULT '',
  gdrive_access_token TEXT NOT NULL DEFAULT '',
  gdrive_token_expires_at TEXT NOT NULL DEFAULT '',
  local_sync_dir TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_records (
  id TEXT PRIMARY KEY,
  file_name TEXT NOT NULL,
  local_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  tx_count INTEGER NOT NULL DEFAULT 0,
  account_count INTEGER NOT NULL DEFAULT 0,
  gdrive_status TEXT NOT NULL DEFAULT 'local_only' CHECK (
    gdrive_status IN ('local_only', 'uploaded', 'upload_failed')
  ),
  gdrive_file_id TEXT,
  gdrive_web_view_link TEXT,
  sync_copy_path TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backup_records_created
  ON backup_records(created_at DESC);

CREATE TABLE IF NOT EXISTS mcp_idempotency_keys (
  key TEXT PRIMARY KEY,
  tool_name TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

export function openSqliteDatabase(dbPath: string): DatabaseSync {
  const isMemory = dbPath === ':memory:' || dbPath.startsWith('file::memory:');
  if (!isMemory && !dbPath.startsWith('file:')) {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);

  if (!isMemory) {
    try {
      db.exec('PRAGMA journal_mode = WAL;');
    } catch {
      // Tolerate environments or special paths that cannot switch journal mode
    }
  }

  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SQLITE_SCHEMA_SQL);

  // Additive migration for existing SQLite databases created before OpenRouter provider routing
  const llmCols = db.prepare('PRAGMA table_info(llm_settings)').all() as Array<{ name?: unknown }>;
  const existingLlmColNames = new Set(llmCols.map((c) => String(c.name ?? '')));
  if (!existingLlmColNames.has('openrouter_provider_only_json')) {
    db.exec(
      "ALTER TABLE llm_settings ADD COLUMN openrouter_provider_only_json TEXT NOT NULL DEFAULT '[]';",
    );
  }
  if (!existingLlmColNames.has('openrouter_allow_fallbacks')) {
    db.exec(
      'ALTER TABLE llm_settings ADD COLUMN openrouter_allow_fallbacks INTEGER NOT NULL DEFAULT 1;',
    );
  }

  return db;
}
