import { assertSafeIntegerCents, normalizeCurrency, normalizeDateTime } from './money.ts';
import { ClearFlowError } from './types.ts';
import type {
  Account,
  AccountGroup,
  AccountKind,
  Category,
  CategorySource,
  CategoryType,
  Transaction,
  TransactionSource,
  TransactionType,
  TransferKind,
} from './types.ts';

const VALID_ACCOUNT_KINDS: ReadonlySet<AccountKind> = new Set<AccountKind>([
  'cash',
  'debit_card',
  'ewallet',
  'credit_card',
  'loan_liability',
  'investment',
  'other',
]);

const VALID_CATEGORY_TYPES: ReadonlySet<CategoryType> = new Set<CategoryType>([
  'expense',
  'income',
]);

const VALID_CATEGORY_SOURCES: ReadonlySet<CategorySource> = new Set<CategorySource>([
  'suishouji_default',
  'user_custom',
  'ai_suggested',
]);

const VALID_TRANSACTION_TYPES: ReadonlySet<TransactionType> = new Set<TransactionType>([
  'expense',
  'income',
  'transfer',
  'balance_adjustment',
  'liability_adjustment',
]);

const VALID_TRANSFER_KINDS: ReadonlySet<TransferKind> = new Set<TransferKind>([
  'standard',
  'repayment',
]);

const VALID_TRANSACTION_SOURCES: ReadonlySet<TransactionSource> = new Set<TransactionSource>([
  'manual',
  'suishouji_import',
  'ai_screenshot',
]);

export function deriveAccountGroup(kind: AccountKind): AccountGroup {
  return kind === 'credit_card' || kind === 'loan_liability' ? 'liability' : 'asset';
}

export function isValidAccountKind(value: unknown): value is AccountKind {
  return typeof value === 'string' && VALID_ACCOUNT_KINDS.has(value as AccountKind);
}

export function isValidCategoryType(value: unknown): value is CategoryType {
  return typeof value === 'string' && VALID_CATEGORY_TYPES.has(value as CategoryType);
}

export function isValidCategorySource(value: unknown): value is CategorySource {
  return typeof value === 'string' && VALID_CATEGORY_SOURCES.has(value as CategorySource);
}

export function isValidTransactionType(value: unknown): value is TransactionType {
  return typeof value === 'string' && VALID_TRANSACTION_TYPES.has(value as TransactionType);
}

export function isValidTransferKind(value: unknown): value is TransferKind {
  return typeof value === 'string' && VALID_TRANSFER_KINDS.has(value as TransferKind);
}

export function isValidTransactionSource(value: unknown): value is TransactionSource {
  return typeof value === 'string' && VALID_TRANSACTION_SOURCES.has(value as TransactionSource);
}

export function assertRequiredNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ClearFlowError('VALIDATION_ERROR', `${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

export function assertOptionalString(
  value: unknown,
  fieldName: string,
  defaultValue = '',
): string {
  if (value === undefined || value === null) {
    return defaultValue;
  }
  if (typeof value !== 'string') {
    throw new ClearFlowError('VALIDATION_ERROR', `${fieldName} must be a string`);
  }
  return value.trim();
}

export function assertOptionalNullableId(value: unknown, fieldName: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new ClearFlowError('VALIDATION_ERROR', `${fieldName} must be a string or null`);
  }
  return value.trim();
}

export function validateAccountFields(fields: {
  name: string;
  kind: AccountKind;
  currency: string;
  initialBalanceCents: number;
}): {
  name: string;
  kind: AccountKind;
  accountGroup: AccountGroup;
  currency: string;
  initialBalanceCents: number;
} {
  const name = assertRequiredNonEmptyString(fields.name, 'Account name');
  if (!isValidAccountKind(fields.kind)) {
    throw new ClearFlowError('VALIDATION_ERROR', `Invalid account kind: "${String(fields.kind)}"`);
  }
  if (typeof fields.currency !== 'string') {
    throw new ClearFlowError('VALIDATION_ERROR', 'Account currency must be a string');
  }
  const currency = normalizeCurrency(fields.currency, '');
  if (!currency) {
    throw new ClearFlowError('VALIDATION_ERROR', 'Account currency must not be empty');
  }
  const initialBalanceCents = assertSafeIntegerCents(
    fields.initialBalanceCents,
    'initialBalanceCents',
  );
  return {
    name,
    kind: fields.kind,
    accountGroup: deriveAccountGroup(fields.kind),
    currency,
    initialBalanceCents,
  };
}

export function validateCategoryFields(
  fields: {
    id?: string;
    parentId: string | null;
    name: string;
    type: CategoryType;
    source: CategorySource;
  },
  lookupCategory: (id: string) => Category | null,
): {
  parentId: string | null;
  name: string;
  type: CategoryType;
  source: CategorySource;
} {
  const name = assertRequiredNonEmptyString(fields.name, 'Category name');
  if (!isValidCategoryType(fields.type)) {
    throw new ClearFlowError('VALIDATION_ERROR', `Invalid category type: "${String(fields.type)}"`);
  }
  if (!isValidCategorySource(fields.source)) {
    throw new ClearFlowError(
      'VALIDATION_ERROR',
      `Invalid category source: "${String(fields.source)}"`,
    );
  }

  let parentId: string | null = assertOptionalNullableId(fields.parentId, 'parentId');
  if (parentId !== null) {
    if (fields.id && parentId === fields.id) {
      throw new ClearFlowError('VALIDATION_ERROR', 'Category cannot be its own parent');
    }
    const parent = lookupCategory(parentId);
    if (!parent) {
      throw new ClearFlowError('VALIDATION_ERROR', `Parent category not found: "${parentId}"`);
    }
    if (parent.parentId !== null) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        'Categories support at most 2 levels; parentId must reference a 1st-level category',
      );
    }
    if (parent.type !== fields.type) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Child category type "${fields.type}" must match parent category type "${parent.type}"`,
      );
    }
    parentId = parent.id;
  }

  return {
    parentId,
    name,
    type: fields.type,
    source: fields.source,
  };
}

export interface TransactionValidationContext {
  getAccount(id: string): Account | null;
  getCategory(id: string): Category | null;
}

export function validateTransactionState(
  tx: Transaction,
  ctx: TransactionValidationContext,
): Transaction {
  if (!isValidTransactionType(tx.type)) {
    throw new ClearFlowError('VALIDATION_ERROR', `Invalid transaction type: "${String(tx.type)}"`);
  }
  if (!isValidTransactionSource(tx.source)) {
    throw new ClearFlowError(
      'VALIDATION_ERROR',
      `Invalid transaction source: "${String(tx.source)}"`,
    );
  }

  const occurredAt = normalizeDateTime(tx.occurredAt);
  const amountCents = assertSafeIntegerCents(tx.amountCents, 'amountCents');
  const merchant = assertOptionalString(tx.merchant, 'merchant');
  const note = assertOptionalString(tx.note, 'note');
  const member = assertOptionalString(tx.member, 'member');

  if (tx.type === 'expense' || tx.type === 'income' || tx.type === 'transfer') {
    if (amountCents <= 0) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Transaction type "${tx.type}" requires amountCents > 0`,
      );
    }
  } else {
    if (amountCents === 0) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Adjustment transaction type "${tx.type}" requires non-zero amountCents`,
      );
    }
  }

  if (typeof tx.currency !== 'string') {
    throw new ClearFlowError('VALIDATION_ERROR', 'Transaction currency must be a string');
  }
  const currency = normalizeCurrency(tx.currency, '');
  if (!currency) {
    throw new ClearFlowError('VALIDATION_ERROR', 'Transaction currency must not be empty');
  }

  const sourceAccountId = assertRequiredNonEmptyString(tx.sourceAccountId, 'sourceAccountId');
  const targetAccountIdInput = assertOptionalNullableId(tx.targetAccountId, 'targetAccountId');
  const categoryIdInput = assertOptionalNullableId(tx.categoryId, 'categoryId');

  const sourceAccount = ctx.getAccount(sourceAccountId);
  if (!sourceAccount) {
    throw new ClearFlowError(
      'VALIDATION_ERROR',
      `Source account not found: "${sourceAccountId}"`,
    );
  }

  if (tx.type === 'transfer') {
    if (categoryIdInput !== null) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        'Transfer transactions must have categoryId === null',
      );
    }
    if (!targetAccountIdInput) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        'Transfer transactions require targetAccountId',
      );
    }
    if (targetAccountIdInput === sourceAccountId) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        'Transfer targetAccountId must differ from sourceAccountId',
      );
    }
    const targetAccount = ctx.getAccount(targetAccountIdInput);
    if (!targetAccount) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Target account not found: "${targetAccountIdInput}"`,
      );
    }

    const transferKind =
      tx.transferKind ?? (targetAccount.accountGroup === 'liability' ? 'repayment' : 'standard');
    if (!isValidTransferKind(transferKind)) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Invalid transferKind: "${String(tx.transferKind)}"`,
      );
    }

    if (tx.source === 'manual' || tx.source === 'ai_screenshot') {
      if (
        sourceAccount.currency !== targetAccount.currency ||
        sourceAccount.currency !== currency
      ) {
        throw new ClearFlowError(
          'CURRENCY_MISMATCH',
          `Transfer currency mismatch: source=${sourceAccount.currency}, target=${targetAccount.currency}, tx=${currency}`,
        );
      }
    }

    return {
      ...tx,
      occurredAt,
      amountCents,
      currency,
      sourceAccountId,
      targetAccountId: targetAccountIdInput,
      transferKind,
      categoryId: null,
      merchant,
      note,
      member,
    };
  }

  // Non-transfer types
  if (targetAccountIdInput !== null) {
    throw new ClearFlowError(
      'VALIDATION_ERROR',
      `Transaction type "${tx.type}" must have targetAccountId === null`,
    );
  }
  if (tx.transferKind !== null) {
    throw new ClearFlowError(
      'VALIDATION_ERROR',
      `Transaction type "${tx.type}" must have transferKind === null`,
    );
  }

  if (tx.type === 'balance_adjustment' || tx.type === 'liability_adjustment') {
    if (categoryIdInput !== null) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Adjustment transaction type "${tx.type}" must have categoryId === null`,
      );
    }
  } else {
    // expense | income
    if (categoryIdInput !== null) {
      const category = ctx.getCategory(categoryIdInput);
      if (!category) {
        throw new ClearFlowError('VALIDATION_ERROR', `Category not found: "${categoryIdInput}"`);
      }
      if (category.type !== tx.type) {
        throw new ClearFlowError(
          'VALIDATION_ERROR',
          `Category "${category.name}" has type "${category.type}" which does not match transaction type "${tx.type}"`,
        );
      }
    }
  }

  return {
    ...tx,
    occurredAt,
    amountCents,
    currency,
    sourceAccountId,
    transferKind: null,
    targetAccountId: null,
    categoryId: categoryIdInput,
    merchant,
    note,
    member,
  };
}
