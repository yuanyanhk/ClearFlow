import { RESERVED_MCP_RESOURCES } from '../core/contracts/extensions.ts';
import type { McpResourceDescriptor, McpToolDescriptor } from '../core/contracts/extensions.ts';

export const CLEARFLOW_MCP_RESOURCES: readonly McpResourceDescriptor[] = RESERVED_MCP_RESOURCES;

export const CLEARFLOW_MCP_TOOLS: readonly McpToolDescriptor[] = [
  // --- Tier 1: Read-Only Query Tools ---
  {
    name: 'get_ledger_summary',
    tier: 'read_only',
    description:
      'Get posted ledger financial summary grouped by currency (optionally scoped by date range, currency, or accountId), excluding internal transfers and balance/liability adjustments from income and expense totals.',
    requiresUserConfirmation: false,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        startDate: { type: 'string', description: 'YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss' },
        endDate: { type: 'string', description: 'YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss' },
        currency: { type: 'string', minLength: 3, maxLength: 6 },
        accountId: { type: 'string', description: 'Optional account ID to scope summary' },
      },
    },
  },
  {
    name: 'list_accounts',
    tier: 'read_only',
    description:
      'List ClearFlow asset and liability accounts with real-time per-currency integer-cent balances.',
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
      'Query posted transactions with optional date, type, account, category, currency, and text filters. Includes per-row post-transaction account balances (balancesAfterByTxId).',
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
      'List pending AI-recognized or agent-staged import items awaiting review before posting to the formal ledger.',
    requiresUserConfirmation: false,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['pending', 'confirmed', 'rejected', 'all'], default: 'pending' },
        batchId: { type: 'string' },
      },
    },
  },
  {
    name: 'list_backups',
    tier: 'read_only',
    description: 'List local SQLite snapshot backups and their Google Drive / local sync status.',
    requiresUserConfirmation: false,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },

  // --- Tier 2: Guarded Mutation & Import Tools ---
  {
    name: 'create_transaction',
    tier: 'guarded_mutation',
    description:
      'Create a formal posted transaction after explicit user approval. Enforces integer cents (100 = 1.00) and internal transfer currency matching.',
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
        occurredAt: { type: 'string', description: 'YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss' },
        amountCents: { type: 'integer', description: 'Amount in integer cents (e.g. 3250 = 32.50)' },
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
    name: 'update_transaction',
    tier: 'guarded_mutation',
    description: 'Update an existing posted transaction by transactionId after explicit user approval.',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['userConfirmed', 'transactionId'],
      properties: {
        userConfirmed: { type: 'boolean', const: true },
        transactionId: { type: 'string' },
        type: {
          type: 'string',
          enum: ['expense', 'income', 'transfer', 'balance_adjustment', 'liability_adjustment'],
        },
        transferKind: { type: ['string', 'null'], enum: ['standard', 'repayment', null] },
        occurredAt: { type: 'string' },
        amountCents: { type: 'integer' },
        currency: { type: 'string', minLength: 3, maxLength: 6 },
        sourceAccountId: { type: 'string' },
        targetAccountId: { type: ['string', 'null'] },
        categoryId: { type: ['string', 'null'] },
        merchant: { type: 'string' },
        note: { type: 'string' },
        member: { type: 'string' },
      },
    },
  },
  {
    name: 'delete_transaction',
    tier: 'guarded_mutation',
    description: 'Delete a posted transaction by transactionId after explicit user approval.',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['userConfirmed', 'transactionId'],
      properties: {
        userConfirmed: { type: 'boolean', const: true },
        transactionId: { type: 'string' },
      },
    },
  },
  {
    name: 'create_account',
    tier: 'guarded_mutation',
    description: 'Create a new asset or liability account after explicit user approval.',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['idempotencyKey', 'userConfirmed', 'name', 'kind'],
      properties: {
        idempotencyKey: { type: 'string', minLength: 8, maxLength: 128 },
        userConfirmed: { type: 'boolean', const: true },
        name: { type: 'string' },
        kind: {
          type: 'string',
          enum: ['cash', 'debit_card', 'ewallet', 'credit_card', 'loan_liability', 'investment', 'other'],
        },
        currency: { type: 'string', default: 'CNY' },
        initialBalanceCents: { type: 'integer', default: 0 },
      },
    },
  },
  {
    name: 'update_account',
    tier: 'guarded_mutation',
    description:
      'Update an account name, kind, initialBalanceCents (balance adjustment without affecting income/expense), or archived flag.',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['userConfirmed', 'accountId'],
      properties: {
        userConfirmed: { type: 'boolean', const: true },
        accountId: { type: 'string' },
        name: { type: 'string' },
        kind: {
          type: 'string',
          enum: ['cash', 'debit_card', 'ewallet', 'credit_card', 'loan_liability', 'investment', 'other'],
        },
        initialBalanceCents: { type: 'integer' },
        archived: { type: 'boolean' },
      },
    },
  },
  {
    name: 'create_category',
    tier: 'guarded_mutation',
    description: 'Create a 1st-level or 2nd-level expense/income category.',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['idempotencyKey', 'userConfirmed', 'name', 'type'],
      properties: {
        idempotencyKey: { type: 'string', minLength: 8, maxLength: 128 },
        userConfirmed: { type: 'boolean', const: true },
        name: { type: 'string' },
        type: { type: 'string', enum: ['expense', 'income'] },
        parentId: { type: ['string', 'null'], default: null },
      },
    },
  },
  {
    name: 'update_category',
    tier: 'guarded_mutation',
    description: 'Rename, re-parent, or archive/unarchive an existing category.',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['userConfirmed', 'categoryId'],
      properties: {
        userConfirmed: { type: 'boolean', const: true },
        categoryId: { type: 'string' },
        name: { type: 'string' },
        parentId: { type: ['string', 'null'] },
        archived: { type: 'boolean' },
      },
    },
  },
  {
    name: 'import_transactions_batch',
    tier: 'guarded_mutation',
    description:
      'Batch import structured transactions directly from an external agent. Supports mode="pending" (stage for user review in ClearFlow UI) or mode="posted" (post directly to formal ledger with optional externalHash deduplication).',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['idempotencyKey', 'userConfirmed', 'items'],
      properties: {
        idempotencyKey: { type: 'string', minLength: 8, maxLength: 128 },
        userConfirmed: { type: 'boolean', const: true },
        mode: { type: 'string', enum: ['pending', 'posted'], default: 'pending' },
        sourceLabel: { type: 'string', default: 'mcp-batch-import' },
        skipDuplicates: { type: 'boolean', default: true },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 500,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'occurredAt', 'amountCents', 'sourceAccountId'],
            properties: {
              type: {
                type: 'string',
                enum: ['expense', 'income', 'transfer', 'balance_adjustment', 'liability_adjustment'],
              },
              transferKind: { type: ['string', 'null'], enum: ['standard', 'repayment', null] },
              occurredAt: { type: 'string' },
              amountCents: { type: 'integer' },
              currency: { type: 'string' },
              sourceAccountId: { type: 'string' },
              targetAccountId: { type: ['string', 'null'] },
              categoryId: { type: ['string', 'null'] },
              merchant: { type: 'string' },
              note: { type: 'string' },
              member: { type: 'string' },
              externalHash: { type: ['string', 'null'] },
            },
          },
        },
      },
    },
  },
  {
    name: 'import_document_with_ai',
    tier: 'guarded_mutation',
    description:
      'Submit raw CSV or text bank/payment statement content to ClearFlow AI bill recognition (with auto-chunking and optional custom rules), staging extracted items into the pending queue.',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['idempotencyKey', 'userConfirmed', 'content'],
      properties: {
        idempotencyKey: { type: 'string', minLength: 8, maxLength: 128 },
        userConfirmed: { type: 'boolean', const: true },
        content: { type: 'string', minLength: 1 },
        fileName: { type: 'string' },
        defaultAccountId: { type: ['string', 'null'] },
        customPrompt: { type: 'string' },
        savePromptToHistory: { type: 'boolean', default: true },
        promptPresetName: { type: 'string' },
      },
    },
  },
  {
    name: 'update_pending_import',
    tier: 'guarded_mutation',
    description: 'Edit a pending import item before confirming it into the formal ledger.',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['userConfirmed', 'pendingItemId'],
      properties: {
        userConfirmed: { type: 'boolean', const: true },
        pendingItemId: { type: 'string' },
        type: { type: 'string', enum: ['expense', 'income', 'transfer'] },
        transferKind: { type: ['string', 'null'], enum: ['standard', 'repayment', null] },
        occurredAt: { type: 'string' },
        amountCents: { type: 'integer' },
        currency: { type: 'string' },
        sourceAccountId: { type: ['string', 'null'] },
        targetAccountId: { type: ['string', 'null'] },
        categoryId: { type: ['string', 'null'] },
        merchant: { type: 'string' },
        note: { type: 'string' },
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
  {
    name: 'reject_pending_import',
    tier: 'guarded_mutation',
    description: 'Reject and delete a pending import item from the review queue.',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['userConfirmed', 'pendingItemId'],
      properties: {
        userConfirmed: { type: 'boolean', const: true },
        pendingItemId: { type: 'string' },
      },
    },
  },
  {
    name: 'create_backup_snapshot',
    tier: 'guarded_mutation',
    description:
      'Create an atomic SQLite snapshot backup (and optionally upload to Google Drive / mirror to configured local sync directory).',
    requiresUserConfirmation: true,
    supportsIdempotencyKey: false,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['userConfirmed'],
      properties: {
        userConfirmed: { type: 'boolean', const: true },
        uploadToGoogleDrive: { type: 'boolean' },
      },
    },
  },
];
