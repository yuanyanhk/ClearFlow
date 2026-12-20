# ClearFlow 扩展接口契约规范 (`EXTENSION_CONTRACTS.md`)

> **范围声明 / Release Boundary (R5)**
> 本文档定义 ClearFlow 为未来扩展预留的两大领域契约：
> 1. **基于时间线与收支分类的财务分析与建议端口**（对应源码契约 `src/core/contracts/extensions.ts`）；
> 2. **供个人助手等外部 Agent 查阅或管理账本的 MCP（Model Context Protocol）协议规范**。
>
> **实现状态更新 / Implementation Status**
> - **MCP 服务端已完整实现**（`src/mcp/`）：支持 Stdio 传输（`npm.cmd run mcp` / `node src/mcp/main.ts`）与 Streamable HTTP 端点（`POST /mcp`，可选 `CLEARFLOW_MCP_TOKEN` Bearer 鉴权），暴露 5 项 `clearflow://*` Resources 与 19 项查询/导入/修改 Tools（均内置 `userConfirmed` 护栏与 SQLite 持久化 `idempotencyKey` 幂等防重）。
> - 财务分析与智能建议报表 UI 页面仍按接口契约预留供后续迭代。

---

## 1. 财务分析与智能建议扩展契约 (`src/core/contracts/extensions.ts`)

核心领域层通过纯 TypeScript 接口预留财务分析能力，所有分析实现仅依赖只读账本查询与整数分运算，绝不修改底层已入账记录。

### 1.1 TypeScript 接口定义

```ts
import type { CategoryType, CurrencyCode } from '../types.ts';

export type TimelineGranularity = 'day' | 'week' | 'month' | 'year';

export interface TimelineQuery {
  startDate: string;          // 'YYYY-MM-DD' 或 ISO 时间戳
  endDate: string;            // 'YYYY-MM-DD' 或 ISO 时间戳
  granularity: TimelineGranularity;
  currency?: CurrencyCode;    // 未指定时按多币种分别聚合，严禁跨币种直接混算
  accountIds?: string[];      // 可选：限定特定账户集合
  includeTransfers?: boolean; // 默认 false；即使为 true 亦须在独立字段统计，绝不混入收支
}

export interface TimelineBucket {
  bucketKey: string;          // 如 '2026-11' | '2026-11-W47' | '2026-11-21'
  startDate: string;
  endDate: string;
  currency: CurrencyCode;
  incomeCents: number;        // 仅汇总 posted income
  expenseCents: number;       // 仅汇总 posted expense
  netCents: number;           // incomeCents - expenseCents
  transferCents: number;      // 内部转账与还款对冲发生额（独立展示）
  transactionCount: number;
}

export interface CategoryBreakdownItem {
  categoryId: string | null;
  parentCategoryId: string | null;
  parentCategoryName: string;
  categoryName: string;
  type: CategoryType;
  currency: CurrencyCode;
  totalCents: number;
  percentageBps: number;      // 万分比（基点 0..10000，整数表示，如 2550 = 25.50%）
  transactionCount: number;
}

export interface FinancialInsight {
  code:
    | 'SPENDING_SPIKE'
    | 'CATEGORY_CONCENTRATION'
    | 'NEGATIVE_CASHFLOW'
    | 'RECURRING_SUBSCRIPTION'
    | 'REPAYMENT_RATIO';
  severity: 'info' | 'warning' | 'critical';
  currency: CurrencyCode;
  title: string;
  message: string;
  relatedCategoryId?: string;
  metricValueCents?: number;
}

export interface FinancialAdvisoryReport {
  generatedAt: string;
  query: TimelineQuery;
  totalsByCurrency: Record<
    CurrencyCode,
    {
      incomeCents: number;
      expenseCents: number;
      netCents: number;
      savingsRateBps: number | null; // 储蓄率基点；收入为 0 时为 null
    }
  >;
  timeline: TimelineBucket[];
  categoryBreakdown: CategoryBreakdownItem[];
  insights: FinancialInsight[];
}

export interface FinancialAnalyzerPort {
  getTimelineSeries(query: TimelineQuery): Promise<TimelineBucket[]>;
  getCategoryBreakdown(
    query: TimelineQuery & { type: CategoryType; level?: 1 | 2 }
  ): Promise<CategoryBreakdownItem[]>;
  generateAdvisoryReport(query: TimelineQuery): Promise<FinancialAdvisoryReport>;
}
```

### 1.2 分析不变量约定
1. **币种严格隔离**：`TimelineBucket` 与 `CategoryBreakdownItem` 均携带显式 `currency` 字段，任何周期趋势与环比计算只能在相同币种桶内进行。
2. **转账对冲不失真**：`incomeCents` 与 `expenseCents` 始终剔除 `transfer`、`balance_adjustment` 与 `liability_adjustment`，确保还信用卡或个人账户调拨不会引发虚假的「消费飙升」或「收入激增」误报。
3. **整数百分比精度**：占比与储蓄率采用整数基点（Basis Points, `10000 = 100.00%`），避免浮点舍入导致饼图占比之和不为 100%。

---

## 2. MCP Agent 交互协议规范 (Model Context Protocol)

ClearFlow 面向个人助手 Agent（如本地运行的大模型桌面助手）预留标准 MCP Server 接口层，通过 **只读 Resources** 暴露账本上下文，通过 **受控 Tools** 提供查询与安全入账操作。

### 2.1 传输与权限分层原则

- **推荐传输**：本地单用户优先使用 `stdio`（StdioServerTransport），桌面扩展场景可选 `Streamable HTTP (127.0.0.1)` + Bearer Token。
- **能力分级**：
  - **Tier 1（只读查询，Safe Read-Only）**：`clearflow://*` Resources 与 `list_*` / `get_*` Tools，无副作用。
  - **Tier 2（受控写入，Guarded Mutation）**：`create_transaction` 与 `confirm_pending_import`，必须支持幂等键（`idempotencyKey`）并遵循人工确认护栏。

### 2.2 MCP Resources 规范

| Resource URI | 名称 | MIME Type | 内容结构与说明 |
|---|---|---|---|
| `clearflow://ledger/summary` | 账本财务汇总 | `application/json` | 返回各币种的 `incomeCents`、`expenseCents`、`netCents`、`transferCents` 及各账户资产/负债汇总（不含未确认待入账项）。支持可选查询参数 `?startDate=&endDate=&currency=` |
| `clearflow://accounts` | 账户列表与实时余额 | `application/json` | 返回所有未归档账户（含 `accountGroup`、`currency`、`balanceCents`、`balancesByCurrency`） |
| `clearflow://categories` | 收支分类树 | `application/json` | 返回一级与二级分类完整树形结构（含 `source` 标记：`suishouji_default` / `user_custom` / `ai_suggested`） |
| `clearflow://transactions` | 正式已入账流水 | `application/json` | 返回最近已入账流水分页快照（默认最近 100 条），对应 `transactions` 表 |
| `clearflow://pending-imports` | 待确认导入清单 | `application/json` | 返回所有 `status = 'pending'` 的待核对条目及所属批次与 `suggestedNewCategory` 提示 |

### 2.3 MCP Tools 清单与 JSON Schemas

#### Tool 1: `get_ledger_summary`（Tier 1 只读）
获取指定时间范围与币种下的真实收支及内部转账汇总。

```json
{
  "name": "get_ledger_summary",
  "description": "Get posted ledger financial summary grouped by currency, excluding internal transfers and balance/liability adjustments from income and expense totals.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "startDate": { "type": "string", "pattern": "^\\d{4}-\\d{2}-\\d{2}(T\\d{2}:\\d{2}:\\d{2})?$" },
      "endDate": { "type": "string", "pattern": "^\\d{4}-\\d{2}-\\d{2}(T\\d{2}:\\d{2}:\\d{2})?$" },
      "currency": { "type": "string", "minLength": 3, "maxLength": 6 }
    }
  }
}
```

#### Tool 2: `list_accounts`（Tier 1 只读）
列出资产与负债账户及多币种实时余额。

```json
{
  "name": "list_accounts",
  "description": "List ClearFlow asset and liability accounts with per-currency integer-cent balances.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "includeArchived": { "type": "boolean", "default": false }
    }
  }
}
```

#### Tool 3: `list_categories`（Tier 1 只读）
列出支出与收入的一级及二级分类。

```json
{
  "name": "list_categories",
  "description": "List 1st-level and 2nd-level expense/income categories.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "type": { "type": "string", "enum": ["expense", "income"] },
      "includeArchived": { "type": "boolean", "default": false }
    }
  }
}
```

#### Tool 4: `list_transactions`（Tier 1 只读）
按条件检索正式流水记录。

```json
{
  "name": "list_transactions",
  "description": "Query posted transactions with optional date, type, account, category, currency, and text filters.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "startDate": { "type": "string" },
      "endDate": { "type": "string" },
      "type": {
        "type": "string",
        "enum": ["expense", "income", "transfer", "balance_adjustment", "liability_adjustment"]
      },
      "accountId": { "type": "string" },
      "categoryId": { "type": "string" },
      "currency": { "type": "string" },
      "search": { "type": "string" },
      "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 },
      "offset": { "type": "integer", "minimum": 0, "default": 0 }
    }
  }
}
```

#### Tool 5: `list_pending_imports`（Tier 1 只读）
查看等待用户核对确认的 AI 识图流水条目。

```json
{
  "name": "list_pending_imports",
  "description": "List pending AI-recognized import items awaiting user review before posting to the formal ledger.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "status": { "type": "string", "enum": ["pending", "all"], "default": "pending" }
    }
  }
}
```

#### Tool 6: `create_transaction`（Tier 2 受控写入）
创建一笔正式流水（支出、收入、内部转账或调整）。

```json
{
  "name": "create_transaction",
  "description": "Create a formal posted transaction after explicit user approval. Enforces integer cents and internal transfer currency matching.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "idempotencyKey",
      "userConfirmed",
      "type",
      "occurredAt",
      "amountCents",
      "currency",
      "sourceAccountId"
    ],
    "properties": {
      "idempotencyKey": { "type": "string", "minLength": 8, "maxLength": 128 },
      "userConfirmed": {
        "type": "boolean",
        "const": true,
        "description": "Must be explicitly confirmed by the human user before invoking."
      },
      "type": {
        "type": "string",
        "enum": ["expense", "income", "transfer", "balance_adjustment", "liability_adjustment"]
      },
      "transferKind": { "type": "string", "enum": ["standard", "repayment"] },
      "occurredAt": { "type": "string" },
      "amountCents": { "type": "integer" },
      "currency": { "type": "string", "minLength": 3, "maxLength": 6 },
      "sourceAccountId": { "type": "string" },
      "targetAccountId": { "type": ["string", "null"] },
      "categoryId": { "type": ["string", "null"] },
      "merchant": { "type": "string", "default": "" },
      "note": { "type": "string", "default": "" },
      "member": { "type": "string", "default": "" }
    }
  }
}
```

#### Tool 7: `confirm_pending_import`（Tier 2 受控写入）
确认一条待核对的 AI 识图流水正式入账。

```json
{
  "name": "confirm_pending_import",
  "description": "Confirm a reviewed pending import item into the formal ledger, optionally approving a suggested new category and saving a correction rule.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "required": ["idempotencyKey", "userConfirmed", "pendingItemId"],
    "properties": {
      "idempotencyKey": { "type": "string", "minLength": 8, "maxLength": 128 },
      "userConfirmed": {
        "type": "boolean",
        "const": true,
        "description": "Must be explicitly confirmed by the human user after reviewing details and any suggestedNewCategory."
      },
      "pendingItemId": { "type": "string" },
      "approveNewCategory": { "type": "boolean", "default": true },
      "rememberRule": { "type": "boolean", "default": false }
    }
  }
}
```

---

## 3. 幂等性、安全边界与人工确认护栏 (Guardrails)

1. **人工确认护栏（Human-in-the-Loop）**：
   - 所有 Tier 2 写入工具（`create_transaction`、`confirm_pending_import`）在协议层强制要求 `userConfirmed: true`，且 MCP Host/客户端必须通过 **MCP Elicitation** 或显式确认对话框向用户展示关键字段（类型、金额、转出/转入账户、分类及 `suggestedNewCategory`）后方可执行。
   - 外部 Agent 不得绕过「待确认清单」自动批量将未核对的大模型识图结果直接入账；对含 `suggestedNewCategory` 的条目应特别提示用户确认是否创建新分类。
2. **幂等性键（Idempotency Key）**：
   - Tier 2 写入工具必须传入客户端生成的唯一 `idempotencyKey`（建议 UUIDv4）。服务端在同一个本地事务中记录 `(idempotency_key, tool_name, result_payload)`，防止网络超时或 Agent 重试导致重复记账或重复扣款。
3. **敏感配置隔离**：
   - `llm_settings`（尤其是大模型 `apiKey`）属于本地隐私凭证，**严禁**通过 MCP Resources 或 Tools 向任何外部 Agent 暴露。
4. **领域规则一致性**：
   - 所有经由 MCP 写入的交易必须经过与 REST API 完全相同的 `LedgerService` 校验（整数分检查、同币种手动转账检查、内部转账排除真实收支统计等）。
