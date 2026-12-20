# ClearFlow 数据模型与本地存储规范 (`DATA_MODEL.md`)

## 1. 存储引擎与运行配置

- **存储引擎**：Node.js v24 内置 `node:sqlite`（`DatabaseSync`），本地单文件持久化。
- **默认数据库路径**：`~/.clearflow/clearflow.db`（即 `$HOME/.clearflow/clearflow.db`，可通过环境变量 `CLEARFLOW_DB_PATH` 或 `CLEARFLOW_DATA_DIR` 覆盖；测试环境支持 `:memory:` 或临时文件目录）。
- **必需 PRAGMA 配置**：
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  ```
- **金额表示约定**：系统内所有持久化与内存计算的金额均以 **安全整数分（Integer Cents）** 表示（`Number.isSafeInteger`），彻底消除浮点运算误差。

---

## 2. 实体关系概览 (ER Overview)

```text
+-------------+       1:N       +------------------+
|  accounts   |<----------------|   transactions   |
+-------------+ (source/target) +------------------+
                                         ^  |
+-------------+       1:N                |  | N:1 (category_id)
| categories  |--------------------------+  |
+-------------+                             |
       ^                                    |
       | parent_id (自关联二级树)              | confirmed_transaction_id (ON DELETE SET NULL)
       +------------------------------------+
                                            |
+-----------------------+    1:N    +-------+---------------+
| pending_import_batches|---------->| pending_import_items  |
+-----------------------+           +-----------------------+
                                            | matched_rule_id (ON DELETE SET NULL)
                                            v
                                    +---------------------------+
                                    | category_correction_rules |
                                    +---------------------------+

+--------------+
| llm_settings |  (单行配置表, id = 1)
+--------------+
```

---

## 3. SQLite 完整 DDL 与索引定义

以下 DDL 与运行期仓储实现保持完全一致：

```sql
-- 1. 账户表（资产账户与负债账户）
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

-- 2. 收支分类表（支持一级与二级树形结构）
CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES categories(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('expense', 'income')),
  source TEXT NOT NULL CHECK (source IN ('suishouji_default', 'user_custom', 'ai_suggested')),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at TEXT NOT NULL
);

-- 同一层级、同一收支类型下名称唯一（一级分类 parent_id 为 NULL 时通过部分索引约束）
CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_unique_root
  ON categories(type, lower(trim(name)))
  WHERE parent_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_unique_child
  ON categories(type, parent_id, lower(trim(name)))
  WHERE parent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_categories_type_parent
  ON categories(type, parent_id, archived);

-- 3. 正式已入账流水表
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

-- 注意：external_hash 必须是非唯一索引，以支持 skipDuplicates=false 选项同时兼顾去重查询性能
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

-- 4. AI 识别导入批次表
CREATE TABLE IF NOT EXISTS pending_import_batches (
  id TEXT PRIMARY KEY,
  source_label TEXT NOT NULL,
  model_used TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 5. 待确认流水表（与正式流水严格物理隔离）
-- 关键外键约定：所有可空审计外键均使用 ON DELETE SET NULL，
-- 确保删除正式流水 (DELETE /api/transactions/:id) 或删除纠偏规则 (DELETE /api/rules/:id) 时不会触发外键约束错误。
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

-- 6. 分类纠偏记忆规则表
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

-- 7. 大模型视觉识别设置表（单行配置）
CREATE TABLE IF NOT EXISTS llm_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  api_base_url TEXT NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  timeout_ms INTEGER NOT NULL DEFAULT 30000,
  updated_at TEXT NOT NULL
);
```

---

## 4. 实体说明与字段语义

### 4.1 `accounts`（账户）
- **`kind` 与 `account_group` 映射**：
  - `'credit_card'` | `'loan_liability'` → `accountGroup = 'liability'`（负债账户）
  - `'cash'` | `'debit_card'` | `'ewallet'` | `'investment'` | `'other'` → `accountGroup = 'asset'`（资产账户）
- **`initial_balance_cents`**：账户期初余额（整型分），仅计入账户主币种 `account.currency` 的余额。负债账户欠款期初余额可记为负值或 `0`。

### 4.2 `categories`（收支分类）
- **两级分类结构**：`parent_id IS NULL` 为一级大类；`parent_id IS NOT NULL` 为二级子类。
- **`source`**：
  - `'suishouji_default'`：系统预置随手记 62 分类或随手记导出文件自动补充的分类。
  - `'user_custom'`：用户在设置页手动创建的分类。
  - `'ai_suggested'`：大模型建议并在用户确认待入账流水时批准创建的分类。

### 4.3 `transactions`（正式交易流水）
- **5 种交易类型**：
  - `'expense'`（支出）：`amount_cents > 0`，资金从 `source_account_id` 流出。
  - `'income'`（收入）：`amount_cents > 0`，资金流入 `source_account_id`。
  - `'transfer'`（内部转账/还款）：`amount_cents > 0`，资金从 `source_account_id` 流向 `target_account_id`，`transfer_kind` 为 `'standard'` 或 `'repayment'`。
  - `'balance_adjustment'`（余额变更）：`amount_cents !== 0`（允许正负有符号整数），直接调整 `source_account_id` 余额。
  - `'liability_adjustment'`（负债变更）：`amount_cents !== 0`（允许正负有符号整数），直接调整 `source_account_id` 负债净额。
- **`external_hash`**：由随手记导入生成，计算维度为 `(sheetName, rowIndex, occurredAt, amountCents, currency, sourceAccountName, targetAccountName)` 的 SHA-256 十六进制串，兼顾同表同日同额多笔记录与重复文件导入幂等性。

### 4.4 `pending_import_batches` 与 `pending_import_items`（待确认导入队列）
- 存储大模型多模态识别结果，在确认入账前允许用户修改类型、金额、账户、分类、商户与日期。
- `original_suggested_category_id` 保存系统初始分配的分类 ID，用于确认时对比用户是否人工修改了分类，从而触发纠偏记忆规则沉淀。
- `suggested_new_category_json` 序列化存储 `{ parentName, childName, type }`，仅当原有分类未覆盖时产生。

---

## 5. 核心财务不变量与业务规则

### 5.1 多币种账户余额公式

对于任意账户 $A$ 与任意币种 $C$：

$$
\begin{aligned}
\text{balancesByCurrency}[C](A) &= (\text{IF } C = A.\text{currency THEN } A.\text{initialBalanceCents ELSE } 0) \\
&\quad + \sum(\text{tx.amountCents} \mid \text{posted}, C, \text{type='income'}, \text{source}=A) \\
&\quad - \sum(\text{tx.amountCents} \mid \text{posted}, C, \text{type='expense'}, \text{source}=A) \\
&\quad + \sum(\text{tx.amountCents} \mid \text{posted}, C, \text{type='transfer'}, \text{target}=A) \\
&\quad - \sum(\text{tx.amountCents} \mid \text{posted}, C, \text{type='transfer'}, \text{source}=A) \\
&\quad + \sum(\text{tx.amountCents} \mid \text{posted}, C, \text{type='balance\_adjustment'}, \text{source}=A) \\
&\quad - \sum(\text{tx.amountCents} \mid \text{posted}, C, \text{type='liability\_adjustment'}, \text{source}=A)
\end{aligned}
$$

- **账户主币种标量余额**：`balanceCents(A) = balancesByCurrency[A.currency](A)`。
- `balancesByCurrency` 始终包含 `A.currency` 以及该账户在所有 `posted` 交易中涉及到的全部交易币种。
- **信用卡还款示例**：信用卡 `CC` 期初为 `0`，发生消费 `500.00` 元（`expense` `50000` 分）后 `CC` 余额为 `-50000`；随后从借记卡 `DC` 向 `CC` 发起一笔 `500.00` 元 `repayment` 类型内部转账（`source=DC, target=CC`），则 `DC` 减少 `50000`，`CC` 增加 `50000` 恢复至 `0`。

### 5.2 内部转账对冲与合法性校验不变量

1. **真实收支纯净性**：
   - `totalIncomeCents` **仅**汇总 `status = 'posted'` 且 `type = 'income'` 的流水。
   - `totalExpenseCents` **仅**汇总 `status = 'posted'` 且 `type = 'expense'` 的流水。
   - `transfer`（含 `standard` 与 `repayment`）、`balance_adjustment`、`liability_adjustment` **绝对不计入** `totalIncomeCents`、`totalExpenseCents` 或任何分类收支占比统计。
2. **创建与更新校验（`POST /api/transactions` 与 `PATCH /api/transactions/:id` 合并后状态）**：
   - `occurredAt` 必须符合合法日期时间格式（`YYYY-MM-DD` 或 `YYYY-MM-DDTHH:mm:ss`）。
   - `amountCents` 必须为安全整数；`expense`/`income`/`transfer` 要求 `> 0`，`*_adjustment` 要求 `!== 0`。
   - `transfer`、`balance_adjustment`、`liability_adjustment` 的 `categoryId` **必须为 `null`**。
   - `expense` / `income` 若指定 `categoryId`，目标分类必须存在且 `category.type === tx.type`。
   - `transfer` 要求 `targetAccountId` 非空、账户存在且 `targetAccountId !== sourceAccountId`；非 `transfer` 类型 `targetAccountId` **必须为 `null`**。
   - 手动与 AI 来源（`source === 'manual' | 'ai_screenshot'`）的 `transfer` 强制要求 `sourceAccount.currency === targetAccount.currency === tx.currency`（不一致返回 `400 CURRENCY_MISMATCH`）；随手记历史导入跨币种转账则在转出/转入账户各自的 `balancesByCurrency[tx.currency]` 中精准记账。

### 5.3 待确认清单隔离生命周期

```text
[AI 截图上传] --> 调用大模型识别 & 校验 JSON (失败则不建批次)
                        │
                        ▼ (成功)
             写入 pending_import_batches & pending_import_items (status = 'pending')
             [此时不进入 transactions；Formal Ledger & Summary 完全不变]
                        │
        ┌───────────────┴───────────────┐
        ▼                               ▼
 [用户拒绝/删除]                 [用户核对修改并确认入账]
status='rejected'或删除      1. 事务内插入 transactions (status='posted')
 (永不进入正式账本)          2. 如需新建建议分类，创建或复用同批同类 (source='ai_suggested')
                            3. 若修改了分类或勾选记忆，upsert category_correction_rules
                            4. 更新 pending item: status='confirmed', confirmed_transaction_id
```

### 5.4 分类纠偏记忆规则与特征归一化

1. **优先级判定（确定性覆盖大模型猜测）**：
   - 当 AI 提取完成结构化流水后，系统在入库待确认清单前先检索 `category_correction_rules`（按 `txType` 匹配），一旦命中则**直接覆盖**大模型原始分类或 `suggestedNewCategory`：
     1. `exact_merchant`（优先级 `100`）：规范化后的商户名精确相等。
     2. `feature_signature`（优先级 `80`）：归一化交易特征签名精确相等。
     3. `contains_keyword`（优先级 `50`）：规范化文本中包含 `pattern` 关键词。
   - 同优先级下按 `hit_count DESC, updated_at DESC` 决胜。
2. **`feature_signature` 归一化算法**：
   - 拼接 `[merchant, note, rawText].filter(Boolean).join(' ')`。
   - 剔除日期与时间（`\d{4}[-/.]\d{1,2}[-/.]\d{1,2}`、`\d{1,2}:\d{2}(:\d{2})?`）。
   - 剔除货币符号与代码（`[¥$€£]|CNY|HKD|USD|AUD|JPY|THB|SEK|RMB|港币|人民币`）。
   - 剔除独立数字与金额（`\d+(?:\.\d+)?`）。
   - 转小写、去首尾空白，并将连续空白折叠为单个空格。
   - 效果：同一商户在不同日期、不同消费金额下的账单截图会生成完全一致的特征签名，从而稳定命中已记忆分类。
3. **新分类创建与批次复用规则**：
   - 当 `categoryId === null` 且 `suggestedNewCategory !== null` 时，确认接口默认 `approveNewCategory = true`。
   - 创建建议新分类（`source = 'ai_suggested'`）时，按不区分大小写且 `.trim()` 的方式优先复用已存在的同 `type` 一级分类；仅当缺失时才新建一级分类。若同一个 `(parentName, childName, type)` 在本批前面条目中已创建，后续条目直接复用该 `category.id`，不重复报错或建重名分类。
   - 若用户确认前已显式选择了已有 `categoryId`（非空），则不再创建 `suggestedNewCategory`。
