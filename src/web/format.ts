import type {
  AccountKind,
  Category,
  CategorySource,
  CorrectionMatchType,
  CurrencyCode,
  TransactionFilter,
  TransactionSource,
  TransactionType,
  TransferKind,
} from '../core/types.ts';

const CURRENCY_PREFIX: Record<string, string> = {
  CNY: '¥',
  RMB: '¥',
  HKD: 'HK$',
  USD: 'US$',
  AUD: 'A$',
  JPY: 'JP¥',
  EUR: '€',
  GBP: '£',
  THB: '฿',
  SEK: 'kr ',
};

export function formatCents(cents: number, currency?: CurrencyCode): string {
  const safeCents = Number.isFinite(cents) ? Math.round(cents) : 0;
  const sign = safeCents < 0 ? '-' : '';
  const absFormatted = (Math.abs(safeCents) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (!currency) {
    return `${sign}${absFormatted}`;
  }
  const code = currency.trim().toUpperCase();
  const prefix = CURRENCY_PREFIX[code] ?? `${code} `;
  return `${sign}${prefix}${absFormatted}`;
}

export function centsToPlainDecimal(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.round(cents) : 0;
  return (safe / 100).toFixed(2);
}

export function parseDecimalToCents(input: string): number | null {
  const cleaned = input.trim().replace(/,/g, '');
  if (!cleaned || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(cleaned)) {
    return null;
  }
  const num = Number(cleaned);
  if (!Number.isFinite(num)) {
    return null;
  }
  const cents = Math.round(num * 100);
  if (!Number.isSafeInteger(cents)) {
    return null;
  }
  return cents === 0 ? 0 : cents;
}

export function formatDisplayDateTime(iso: string): string {
  if (!iso) {
    return '';
  }
  return iso.replace('T', ' ').slice(0, 16);
}

export function toDatetimeLocalValue(iso: string): string {
  if (!iso) {
    return nowLocalDatetimeValue();
  }
  const normalized = iso.trim().replace(' ', 'T');
  return normalized.slice(0, 16);
}

export function fromDatetimeLocalValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return `${nowLocalDatetimeValue()}:00`;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed}:00`;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  return trimmed;
}

export function nowLocalDatetimeValue(): string {
  const now = new Date();
  const yyyy = String(now.getFullYear()).padStart(4, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}`;
}

export function txTypeLabel(type: TransactionType, transferKind?: TransferKind | null): string {
  switch (type) {
    case 'expense':
      return '支出';
    case 'income':
      return '收入';
    case 'transfer':
      return transferKind === 'repayment' ? '还款转账' : '内部转账';
    case 'balance_adjustment':
      return '余额调整';
    case 'liability_adjustment':
      return '负债变更';
  }
}

export function accountKindLabel(kind: AccountKind): string {
  switch (kind) {
    case 'cash':
      return '现金';
    case 'debit_card':
      return '储蓄卡';
    case 'ewallet':
      return '电子钱包';
    case 'credit_card':
      return '信用卡';
    case 'loan_liability':
      return '贷款/负债';
    case 'investment':
      return '投资账户';
    case 'other':
      return '其他账户';
  }
}

export function categorySourceLabel(source: CategorySource): string {
  switch (source) {
    case 'suishouji_default':
      return '随手记默认';
    case 'user_custom':
      return '自定义';
    case 'ai_suggested':
      return 'AI建议';
  }
}

export function txSourceLabel(source: TransactionSource): string {
  switch (source) {
    case 'manual':
      return '手动记账';
    case 'suishouji_import':
      return '随手记导入';
    case 'ai_screenshot':
      return 'AI导入';
  }
}

export function correctionMatchTypeLabel(matchType: CorrectionMatchType): string {
  switch (matchType) {
    case 'exact_merchant':
      return '精确商家';
    case 'contains_keyword':
      return '关键词包含';
    case 'feature_signature':
      return '特征签名';
  }
}

export function getCategoryDisplayName(
  categoryId: string | null,
  categoryById: ReadonlyMap<string, Category>,
): string {
  if (!categoryId) {
    return '未分类';
  }
  const cat = categoryById.get(categoryId);
  if (!cat) {
    return '未知分类';
  }
  if (cat.parentId) {
    const parent = categoryById.get(cat.parentId);
    if (parent) {
      return `${parent.name} / ${cat.name}`;
    }
  }
  return cat.name;
}

export function buildTransactionFilterParams(
  filter: TransactionFilter,
  options?: { includePagination?: boolean },
): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.startDate) {
    params.set('startDate', filter.startDate);
  }
  if (filter.endDate) {
    params.set('endDate', filter.endDate);
  }
  if (filter.type) {
    params.set('type', filter.type);
  }
  if (filter.accountId) {
    params.set('accountId', filter.accountId);
  }
  if (filter.categoryId) {
    params.set('categoryId', filter.categoryId);
  }
  if (filter.currency && filter.currency !== 'ALL') {
    params.set('currency', filter.currency);
  }
  if (filter.search?.trim()) {
    params.set('search', filter.search.trim());
  }
  if (options?.includePagination) {
    if (filter.limit !== undefined) {
      params.set('limit', String(filter.limit));
    }
    if (filter.offset !== undefined) {
      params.set('offset', String(filter.offset));
    }
  }
  return params;
}
