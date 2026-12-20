import type { CategoryCorrectionRule, CategoryType, CorrectionMatchType } from './types.ts';

export const CORRECTION_PRIORITY: Record<CorrectionMatchType, number> = {
  exact_merchant: 100,
  feature_signature: 80,
  contains_keyword: 50,
};

export function normalizeMerchant(merchant: string): string {
  return (merchant ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function normalizeFeatureSignature(
  merchant: string,
  note: string,
  rawText: string,
): string {
  const combined = [merchant, note, rawText]
    .map((part) => (part ?? '').trim())
    .filter(Boolean)
    .join(' ');

  if (!combined) {
    return '';
  }

  return combined
    .replace(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/g, ' ')
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, ' ')
    .replace(/[¥￥$€£]|(?:CNY|HKD|USD|AUD|JPY|THB|SEK|RMB|港币|人民币)/gi, ' ')
    .replace(/(?:(?<=^|\s)[+-])?\d+(?:\.\d+)?/g, ' ')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

export function matchCorrectionRule(
  rules: readonly CategoryCorrectionRule[],
  txType: CategoryType,
  merchant: string,
  note: string,
  rawText: string,
): CategoryCorrectionRule | null {
  const normMerchant = normalizeMerchant(merchant);
  const normSignature = normalizeFeatureSignature(merchant, note, rawText);
  const haystack = [merchant, note, rawText]
    .map((part) => (part ?? '').trim())
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  const matches: CategoryCorrectionRule[] = [];

  for (const rule of rules) {
    if (rule.txType !== txType) {
      continue;
    }
    const pattern = rule.pattern.trim().toLowerCase();
    if (!pattern) {
      continue;
    }

    let isMatch = false;
    switch (rule.matchType) {
      case 'exact_merchant':
        isMatch = normMerchant.length > 0 && pattern === normMerchant;
        break;
      case 'feature_signature':
        isMatch = normSignature.length > 0 && pattern === normSignature;
        break;
      case 'contains_keyword':
        isMatch =
          (normMerchant.length > 0 && normMerchant.includes(pattern)) ||
          (haystack.length > 0 && haystack.includes(pattern));
        break;
    }

    if (isMatch) {
      matches.push(rule);
    }
  }

  if (matches.length === 0) {
    return null;
  }

  matches.sort((a, b) => {
    const prioA = a.priority || CORRECTION_PRIORITY[a.matchType];
    const prioB = b.priority || CORRECTION_PRIORITY[b.matchType];
    if (prioB !== prioA) {
      return prioB - prioA;
    }
    if (b.hitCount !== a.hitCount) {
      return b.hitCount - a.hitCount;
    }
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt.localeCompare(a.updatedAt);
    }
    return a.id.localeCompare(b.id);
  });

  return matches[0] ?? null;
}
