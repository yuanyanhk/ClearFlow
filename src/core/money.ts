import { ClearFlowError } from './types.ts';
import type {
  Account,
  AccountWithBalance,
  CurrencyCode,
  Transaction,
  TransactionBalanceAfter,
} from './types.ts';

export function assertSafeIntegerCents(value: unknown, fieldName = 'amountCents'): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new ClearFlowError(
      'VALIDATION_ERROR',
      `${fieldName} must be a safe integer in cents`,
    );
  }
  return value === 0 ? 0 : value;
}

export function parseAmountToCents(input: number | string): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) {
      throw new ClearFlowError('VALIDATION_ERROR', 'Amount must be a finite number');
    }
    const cents = Math.round(input * 100);
    if (!Number.isSafeInteger(cents)) {
      throw new ClearFlowError('VALIDATION_ERROR', 'Amount is out of safe integer range');
    }
    return cents === 0 ? 0 : cents;
  }

  if (typeof input !== 'string') {
    throw new ClearFlowError('VALIDATION_ERROR', 'Amount must be a number or numeric string');
  }

  const cleaned = input.trim().replace(/,/g, '');
  if (!cleaned || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(cleaned)) {
    throw new ClearFlowError('VALIDATION_ERROR', `Invalid monetary amount: "${input}"`);
  }

  const sign = cleaned.startsWith('-') ? -1 : 1;
  const unsigned = cleaned.replace(/^[+-]/, '');
  const parts = unsigned.split('.');
  const intPart = parts[0] ?? '0';
  const fracPart = parts[1] ?? '';

  if (fracPart.length <= 2) {
    const paddedFrac = fracPart.padEnd(2, '0');
    const cents = sign * Number(`${intPart}${paddedFrac}`);
    if (!Number.isSafeInteger(cents)) {
      throw new ClearFlowError('VALIDATION_ERROR', 'Amount is out of safe integer range');
    }
    return cents === 0 ? 0 : cents;
  }

  const numeric = Number(cleaned);
  if (!Number.isFinite(numeric)) {
    throw new ClearFlowError('VALIDATION_ERROR', `Invalid monetary amount: "${input}"`);
  }
  const cents = Math.round(numeric * 100);
  if (!Number.isSafeInteger(cents)) {
    throw new ClearFlowError('VALIDATION_ERROR', 'Amount is out of safe integer range');
  }
  return cents === 0 ? 0 : cents;
}

export function formatCentsToDecimal(cents: number): string {
  const safe = assertSafeIntegerCents(cents);
  return (safe / 100).toFixed(2);
}

export function normalizeCurrency(
  currency: string | undefined | null,
  fallback: CurrencyCode = 'CNY',
): CurrencyCode {
  if (currency !== undefined && currency !== null && typeof currency !== 'string') {
    throw new ClearFlowError('VALIDATION_ERROR', 'currency must be a string');
  }
  const trimmed = (currency ?? '').trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : fallback;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export function normalizeDateTime(input: string | Date): string {
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) {
      throw new ClearFlowError('VALIDATION_ERROR', 'Invalid Date object');
    }
    return input.toISOString().slice(0, 19);
  }

  if (typeof input !== 'string') {
    throw new ClearFlowError('VALIDATION_ERROR', 'Date must be a string or Date');
  }

  const trimmed = input.trim();
  const match =
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      trimmed,
    );

  if (!match) {
    throw new ClearFlowError(
      'VALIDATION_ERROR',
      `Invalid datetime format: "${input}". Expected YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss`,
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] !== undefined ? Number(match[4]) : 0;
  const minute = match[5] !== undefined ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;

  if (
    !isValidCalendarDate(year, month, day) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    throw new ClearFlowError('VALIDATION_ERROR', `Out-of-range datetime value: "${input}"`);
  }

  const yyyy = String(year).padStart(4, '0');
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  const hh = String(hour).padStart(2, '0');
  const mi = String(minute).padStart(2, '0');
  const ss = String(second).padStart(2, '0');

  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}`;
}

export function expandDateFilterBound(dateStr: string, bound: 'start' | 'end'): string {
  const trimmed = dateStr.trim();
  const dateOnly = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isValidCalendarDate(year, month, day)) {
      throw new ClearFlowError('VALIDATION_ERROR', `Invalid filter date: "${dateStr}"`);
    }
    const yyyy = String(year).padStart(4, '0');
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    return bound === 'start' ? `${yyyy}-${mm}-${dd}T00:00:00` : `${yyyy}-${mm}-${dd}T23:59:59`;
  }
  return normalizeDateTime(trimmed);
}

function applyTransactionDelta(
  accountId: string,
  tx: Transaction,
  balancesByCurrency: Record<CurrencyCode, number>,
): void {
  if (tx.status !== 'posted') {
    return;
  }

  let delta = 0;
  switch (tx.type) {
    case 'income':
      if (tx.sourceAccountId === accountId) {
        delta += tx.amountCents;
      }
      break;
    case 'expense':
      if (tx.sourceAccountId === accountId) {
        delta -= tx.amountCents;
      }
      break;
    case 'transfer':
      if (tx.targetAccountId === accountId) {
        delta += tx.amountCents;
      }
      if (tx.sourceAccountId === accountId) {
        delta -= tx.amountCents;
      }
      break;
    case 'balance_adjustment':
      if (tx.sourceAccountId === accountId) {
        delta += tx.amountCents;
      }
      break;
    case 'liability_adjustment':
      if (tx.sourceAccountId === accountId) {
        delta -= tx.amountCents;
      }
      break;
  }

  if (tx.sourceAccountId === accountId || tx.targetAccountId === accountId) {
    const prev = balancesByCurrency[tx.currency] ?? 0;
    const next = prev + delta;
    balancesByCurrency[tx.currency] = next === 0 ? 0 : next;
  }
}

export function computeAccountBalances(
  account: Account,
  transactions: Iterable<Transaction>,
): { balanceCents: number; balancesByCurrency: Record<CurrencyCode, number> } {
  const balancesByCurrency: Record<CurrencyCode, number> = {
    [account.currency]: account.initialBalanceCents,
  };

  for (const tx of transactions) {
    applyTransactionDelta(account.id, tx, balancesByCurrency);
  }

  return {
    balanceCents: balancesByCurrency[account.currency] ?? account.initialBalanceCents,
    balancesByCurrency,
  };
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function compareTransactionsChronologicalAsc(a: Transaction, b: Transaction): number {
  const occ = compareAscii(a.occurredAt, b.occurredAt);
  if (occ !== 0) return occ;
  const crt = compareAscii(a.createdAt, b.createdAt);
  if (crt !== 0) return crt;
  return compareAscii(a.id, b.id);
}

export function computeTransactionBalancesAfter(
  accounts: readonly Account[],
  allPostedTransactions: Iterable<Transaction>,
  targetTransactionIds: ReadonlySet<string>,
): Record<string, TransactionBalanceAfter> {
  if (targetTransactionIds.size === 0) {
    return {};
  }

  const accountBalances = new Map<string, Record<CurrencyCode, number>>();
  for (const account of accounts) {
    accountBalances.set(account.id, { [account.currency]: account.initialBalanceCents });
  }

  const relevant: Transaction[] = [];
  for (const tx of allPostedTransactions) {
    if (tx.status !== 'posted') {
      continue;
    }
    if (
      accountBalances.has(tx.sourceAccountId) ||
      (tx.targetAccountId !== null && accountBalances.has(tx.targetAccountId))
    ) {
      relevant.push(tx);
    }
  }

  relevant.sort(compareTransactionsChronologicalAsc);

  const result: Record<string, TransactionBalanceAfter> = {};
  for (const tx of relevant) {
    const sourceMap = accountBalances.get(tx.sourceAccountId);
    if (sourceMap) {
      applyTransactionDelta(tx.sourceAccountId, tx, sourceMap);
    }
    const targetMap =
      tx.targetAccountId && tx.targetAccountId !== tx.sourceAccountId
        ? accountBalances.get(tx.targetAccountId)
        : undefined;
    if (tx.targetAccountId && targetMap) {
      applyTransactionDelta(tx.targetAccountId, tx, targetMap);
    }

    if (targetTransactionIds.has(tx.id)) {
      result[tx.id] = {
        sourceBalanceAfterCents: sourceMap ? (sourceMap[tx.currency] ?? 0) : 0,
        targetBalanceAfterCents:
          tx.targetAccountId && targetMap ? (targetMap[tx.currency] ?? 0) : null,
      };
    }
  }

  return result;
}

export function attachAccountBalances(
  accounts: readonly Account[],
  transactions: Iterable<Transaction>,
): AccountWithBalance[] {
  const map = new Map<string, Record<CurrencyCode, number>>();
  for (const account of accounts) {
    map.set(account.id, { [account.currency]: account.initialBalanceCents });
  }

  for (const tx of transactions) {
    if (tx.status !== 'posted') {
      continue;
    }
    const sourceMap = map.get(tx.sourceAccountId);
    if (sourceMap) {
      applyTransactionDelta(tx.sourceAccountId, tx, sourceMap);
    }
    if (tx.targetAccountId && tx.targetAccountId !== tx.sourceAccountId) {
      const targetMap = map.get(tx.targetAccountId);
      if (targetMap) {
        applyTransactionDelta(tx.targetAccountId, tx, targetMap);
      }
    }
  }

  return accounts.map((account) => {
    const balancesByCurrency = map.get(account.id) ?? {
      [account.currency]: account.initialBalanceCents,
    };
    return {
      ...account,
      balanceCents: balancesByCurrency[account.currency] ?? account.initialBalanceCents,
      balancesByCurrency,
    };
  });
}
