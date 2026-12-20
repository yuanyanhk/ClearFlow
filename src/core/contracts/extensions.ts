import type { CategoryType, CurrencyCode } from '../types.ts';

export type TimelineGranularity = 'day' | 'week' | 'month' | 'year';

export interface TimelineQuery {
  startDate: string;
  endDate: string;
  granularity: TimelineGranularity;
  currency?: CurrencyCode;
  accountIds?: string[];
  includeTransfers?: boolean;
}

export interface TimelineBucket {
  bucketKey: string;
  startDate: string;
  endDate: string;
  currency: CurrencyCode;
  incomeCents: number;
  expenseCents: number;
  netCents: number;
  transferCents: number;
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
  percentageBps: number;
  transactionCount: number;
}

export type FinancialInsightCode =
  | 'SPENDING_SPIKE'
  | 'CATEGORY_CONCENTRATION'
  | 'NEGATIVE_CASHFLOW'
  | 'RECURRING_SUBSCRIPTION'
  | 'REPAYMENT_RATIO';

export interface FinancialInsight {
  code: FinancialInsightCode;
  severity: 'info' | 'warning' | 'critical';
  currency: CurrencyCode;
  title: string;
  message: string;
  relatedCategoryId?: string;
  metricValueCents?: number;
}

export interface FinancialAdvisoryCurrencyTotal {
  incomeCents: number;
  expenseCents: number;
  netCents: number;
  savingsRateBps: number | null;
}

export interface FinancialAdvisoryReport {
  generatedAt: string;
  query: TimelineQuery;
  totalsByCurrency: Record<CurrencyCode, FinancialAdvisoryCurrencyTotal>;
  timeline: TimelineBucket[];
  categoryBreakdown: CategoryBreakdownItem[];
  insights: FinancialInsight[];
}

export interface FinancialAnalyzerPort {
  getTimelineSeries(query: TimelineQuery): Promise<TimelineBucket[]>;
  getCategoryBreakdown(
    query: TimelineQuery & { type: CategoryType; level?: 1 | 2 },
  ): Promise<CategoryBreakdownItem[]>;
  generateAdvisoryReport(query: TimelineQuery): Promise<FinancialAdvisoryReport>;
}

export interface JsonSchemaObject {
  type: 'object';
  additionalProperties?: boolean;
  required?: readonly string[];
  properties: Record<string, Record<string, unknown>>;
}

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  description: string;
  mimeType: 'application/json';
}

export type McpToolTier = 'read_only' | 'guarded_mutation';

export interface McpToolDescriptor {
  name: string;
  tier: McpToolTier;
  description: string;
  inputSchema: JsonSchemaObject;
  requiresUserConfirmation: boolean;
  supportsIdempotencyKey: boolean;
}

export interface McpToolCallContext {
  callerId?: string;
  userConfirmed?: boolean;
  idempotencyKey?: string;
}

export interface McpToolCallResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
  };
}

export interface McpResourceContent {
  uri: string;
  mimeType: string;
  text: string;
}

export interface McpLedgerAdapterPort {
  listResources(): readonly McpResourceDescriptor[];
  readResource(uri: string): Promise<McpResourceContent>;
  listTools(): readonly McpToolDescriptor[];
  callTool<T = unknown>(
    name: string,
    args: Record<string, unknown>,
    context?: McpToolCallContext,
  ): Promise<McpToolCallResult<T>>;
}

export const RESERVED_MCP_RESOURCES: readonly McpResourceDescriptor[] = [
  {
    uri: 'clearflow://ledger/summary',
    name: '账本财务汇总',
    description:
      'Returns per-currency incomeCents, expenseCents, netCents, transferCents, and account asset/liability totals excluding unconfirmed pending items.',
    mimeType: 'application/json',
  },
  {
    uri: 'clearflow://accounts',
    name: '账户列表与实时余额',
    description: 'Returns active accounts with accountGroup, currency, balanceCents, and balancesByCurrency.',
    mimeType: 'application/json',
  },
  {
    uri: 'clearflow://categories',
    name: '收支分类树',
    description: 'Returns 1st-level and 2nd-level category hierarchy with source badges.',
    mimeType: 'application/json',
  },
  {
    uri: 'clearflow://transactions',
    name: '正式已入账流水',
    description: 'Returns paginated snapshot of posted ledger transactions.',
    mimeType: 'application/json',
  },
  {
    uri: 'clearflow://pending-imports',
    name: '待确认导入清单',
    description: 'Returns pending AI-recognized import items awaiting user confirmation.',
    mimeType: 'application/json',
  },
];

export const RESERVED_MCP_TOOLS: readonly McpToolDescriptor[] = [
  {
    name: 'get_ledger_summary',
    tier: 'read_only',
    description:
      'Get posted ledger financial summary grouped by currency, excluding internal transfers and balance/liability adjustments from income and expense totals.',
    requiresUserConfirmation: false,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        startDate: { type: 'string' },
        endDate: { type: 'string' },
        currency: { type: 'string', minLength: 3, maxLength: 6 },
      },
    },
  },
  {
    name: 'list_accounts',
    tier: 'read_only',
    description: 'List ClearFlow asset and liability accounts with per-currency integer-cent balances.',
    requiresUserConfirmation: false,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        includeArchived: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'list_categories',
    tier: 'read_only',
    description: 'List 1st-level and 2nd-level expense/income categories.',
    requiresUserConfirmation: false,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        type: { type: 'string', enum: ['expense', 'income'] },
        includeArchived: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'list_transactions',
    tier: 'read_only',
    description:
      'Query posted transactions with optional date, type, account, category, currency, and text filters.',
    requiresUserConfirmation: false,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        startDate: { type: 'string' },
        endDate: { type: 'string' },
        type: {
          type: 'string',
          enum: ['expense', 'income', 'transfer', 'balance_adjustment', 'liability_adjustment'],
        },
        accountId: { type: 'string' },
        categoryId: { type: 'string' },
        currency: { type: 'string' },
        search: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
    },
  },
  {
    name: 'list_pending_imports',
    tier: 'read_only',
    description:
      'List pending AI-recognized import items awaiting user review before posting to the formal ledger.',
    requiresUserConfirmation: false,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['pending', 'all'], default: 'pending' },
      },
    },
  },
  {
    name: 'create_transaction',
    tier: 'guarded_mutation',
    description:
      'Create a formal posted transaction after explicit user approval. Enforces integer cents and internal transfer currency matching.',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [
        'idempotencyKey',
        'userConfirmed',
        'type',
        'occurredAt',
        'amountCents',
        'currency',
        'sourceAccountId',
      ],
      properties: {
        idempotencyKey: { type: 'string', minLength: 8, maxLength: 128 },
        userConfirmed: { type: 'boolean', const: true },
        type: {
          type: 'string',
          enum: ['expense', 'income', 'transfer', 'balance_adjustment', 'liability_adjustment'],
        },
        transferKind: { type: 'string', enum: ['standard', 'repayment'] },
        occurredAt: { type: 'string' },
        amountCents: { type: 'integer' },
        currency: { type: 'string', minLength: 3, maxLength: 6 },
        sourceAccountId: { type: 'string' },
        targetAccountId: { type: ['string', 'null'] },
        categoryId: { type: ['string', 'null'] },
        merchant: { type: 'string', default: '' },
        note: { type: 'string', default: '' },
        member: { type: 'string', default: '' },
      },
    },
  },
  {
    name: 'confirm_pending_import',
    tier: 'guarded_mutation',
    description:
      'Confirm a reviewed pending import item into the formal ledger, optionally approving a suggested new category and saving a correction rule.',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['idempotencyKey', 'userConfirmed', 'pendingItemId'],
      properties: {
        idempotencyKey: { type: 'string', minLength: 8, maxLength: 128 },
        userConfirmed: { type: 'boolean', const: true },
        pendingItemId: { type: 'string' },
        approveNewCategory: { type: 'boolean', default: true },
        rememberRule: { type: 'boolean', default: false },
      },
    },
  },
];
