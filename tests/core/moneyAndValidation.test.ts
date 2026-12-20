import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  attachAccountBalances,
  ClearFlowError,
  computeAccountBalances,
  expandDateFilterBound,
  formatCentsToDecimal,
  normalizeCurrency,
  normalizeDateTime,
  parseAmountToCents,
  validateAccountFields,
  validateCategoryFields,
  validateTransactionState,
} from '../../src/core/index.ts';
import type { Account, Category, Transaction } from '../../src/core/index.ts';

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-1',
    name: '测试借记卡',
    kind: 'debit_card',
    accountGroup: 'asset',
    currency: 'CNY',
    initialBalanceCents: 0,
    archived: false,
    createdAt: '2026-01-01T00:00:00',
    updatedAt: '2026-01-01T00:00:00',
    ...overrides,
  };
}

function makeCategory(overrides: Partial<Category> = {}): Category {
  return {
    id: 'cat-1',
    parentId: null,
    name: '食品酒水',
    type: 'expense',
    source: 'suishouji_default',
    archived: false,
    createdAt: '2026-01-01T00:00:00',
    ...overrides,
  };
}

function makeTx(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: 'tx-1',
    type: 'expense',
    transferKind: null,
    status: 'posted',
    occurredAt: '2026-01-10T12:00:00',
    amountCents: 1000,
    currency: 'CNY',
    sourceAccountId: 'acc-1',
    targetAccountId: null,
    categoryId: 'cat-1',
    merchant: '测试商户',
    note: '',
    member: '',
    source: 'manual',
    externalHash: null,
    createdAt: '2026-01-10T12:00:00',
    updatedAt: '2026-01-10T12:00:00',
    ...overrides,
  };
}

describe('money.ts', () => {
  it('parses IEEE-754 float artifacts and numeric strings to exact integer cents', () => {
    const cases: Array<[number | string, number]> = [
      [19.899999999999999, 1990],
      [1307.6600000000001, 130766],
      [6934910.3200000003, 693491032],
      ['19.9', 1990],
      ['1,234.50', 123450],
      ['-450.25', -45025],
      ['-0.00', 0],
      ['.5', 50],
    ];

    for (const [input, expected] of cases) {
      assert.equal(parseAmountToCents(input), expected);
      assert.ok(Number.isSafeInteger(parseAmountToCents(input)));
    }

    assert.equal(formatCentsToDecimal(1990), '19.90');
    assert.equal(formatCentsToDecimal(-45025), '-450.25');
  });

  it('rejects non-finite numbers and malformed monetary strings', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, '', 'abc', '12.34.56']) {
      assert.throws(
        () => parseAmountToCents(bad),
        (err: unknown) => err instanceof ClearFlowError && err.code === 'VALIDATION_ERROR',
      );
    }
  });

  it('normalizes currency codes and date-times including Date objects and filter bounds', () => {
    assert.equal(normalizeCurrency(' hkd '), 'HKD');
    assert.equal(normalizeCurrency(undefined), 'CNY');

    assert.equal(normalizeDateTime('2026-11-21 16:17:26'), '2026-11-21T16:17:26');
    assert.equal(normalizeDateTime('2026/3/5'), '2026-03-05T00:00:00');
    assert.equal(
      normalizeDateTime(new Date('2026-02-03T04:05:06.000Z')),
      '2026-02-03T04:05:06',
    );

    assert.equal(expandDateFilterBound('2026-02-03', 'start'), '2026-02-03T00:00:00');
    assert.equal(expandDateFilterBound('2026-02-03', 'end'), '2026-02-03T23:59:59');

    assert.throws(
      () => normalizeDateTime('2026-02-30T10:00:00'),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'VALIDATION_ERROR',
    );
  });

  it('computes multi-currency account balances with scoped balanceCents and adjustments', () => {
    const debit = makeAccount({
      id: 'debit',
      currency: 'CNY',
      initialBalanceCents: 100000,
    });
    const credit = makeAccount({
      id: 'credit',
      name: '测试信用卡',
      kind: 'credit_card',
      accountGroup: 'liability',
      currency: 'CNY',
      initialBalanceCents: 0,
    });
    const loan = makeAccount({
      id: 'loan',
      name: '测试房贷',
      kind: 'loan_liability',
      accountGroup: 'liability',
      currency: 'CNY',
      initialBalanceCents: -500000,
    });

    const txs: Transaction[] = [
      makeTx({ id: 't1', type: 'income', amountCents: 20000, currency: 'CNY', sourceAccountId: 'debit', categoryId: 'inc' }),
      makeTx({ id: 't2', type: 'expense', amountCents: 5000, currency: 'HKD', sourceAccountId: 'debit' }),
      makeTx({ id: 't3', type: 'balance_adjustment', amountCents: -1500, currency: 'CNY', sourceAccountId: 'debit', categoryId: null }),
      makeTx({ id: 't4', type: 'expense', amountCents: 30000, currency: 'CNY', sourceAccountId: 'credit' }),
      makeTx({
        id: 't5',
        type: 'transfer',
        transferKind: 'repayment',
        amountCents: 30000,
        currency: 'CNY',
        sourceAccountId: 'debit',
        targetAccountId: 'credit',
        categoryId: null,
      }),
      makeTx({
        id: 't6',
        type: 'liability_adjustment',
        amountCents: 10000,
        currency: 'CNY',
        sourceAccountId: 'loan',
        categoryId: null,
      }),
    ];

    const debitBalances = computeAccountBalances(debit, txs);
    // 100000 + 20000 - 1500 - 30000 = 88500 CNY; -5000 HKD
    assert.equal(debitBalances.balanceCents, 88500);
    assert.deepEqual(debitBalances.balancesByCurrency, {
      CNY: 88500,
      HKD: -5000,
    });

    const attached = attachAccountBalances([debit, credit, loan], txs);
    assert.equal(attached[0]?.balanceCents, 88500);
    assert.equal(attached[1]?.balanceCents, 0);
    // liability_adjustment subtracts signed amountCents: -500000 - 10000 = -510000
    assert.equal(attached[2]?.balanceCents, -510000);
  });
});

describe('validation.ts', () => {
  it('validates account groups and 2-level category hierarchy invariants', () => {
    const cc = validateAccountFields({
      name: '  招商测试卡 ',
      kind: 'credit_card',
      currency: 'cny',
      initialBalanceCents: 0,
    });
    assert.equal(cc.name, '招商测试卡');
    assert.equal(cc.currency, 'CNY');
    assert.equal(cc.accountGroup, 'liability');

    const rootExp = makeCategory({ id: 'p1', parentId: null, type: 'expense' });
    const childExp = makeCategory({ id: 'c1', parentId: 'p1', name: '早午晚餐', type: 'expense' });
    const lookup = (id: string): Category | null =>
      id === 'p1' ? rootExp : id === 'c1' ? childExp : null;

    // Valid child under root
    const validChild = validateCategoryFields(
      { parentId: 'p1', name: ' 水果零食 ', type: 'expense', source: 'user_custom' },
      lookup,
    );
    assert.equal(validChild.name, '水果零食');

    // Reject 3rd level
    assert.throws(
      () =>
        validateCategoryFields(
          { parentId: 'c1', name: '三级分类', type: 'expense', source: 'user_custom' },
          lookup,
        ),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'VALIDATION_ERROR',
    );

    // Reject type mismatch with parent
    assert.throws(
      () =>
        validateCategoryFields(
          { parentId: 'p1', name: '错配收入', type: 'income', source: 'user_custom' },
          lookup,
        ),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'VALIDATION_ERROR',
    );
  });

  it('enforces transaction invariants including CURRENCY_MISMATCH, null categories on transfers/adjustments, and category type match', () => {
    const accCny1 = makeAccount({ id: 'cny-1', currency: 'CNY' });
    const accCny2 = makeAccount({ id: 'cny-2', name: '钱包', kind: 'ewallet', currency: 'CNY' });
    const accHkd = makeAccount({ id: 'hkd-1', name: '港币卡', currency: 'HKD' });
    const catExp = makeCategory({ id: 'cat-exp', type: 'expense' });
    const catInc = makeCategory({ id: 'cat-inc', name: '工资收入', type: 'income' });

    const ctx = {
      getAccount: (id: string) =>
        id === 'cny-1' ? accCny1 : id === 'cny-2' ? accCny2 : id === 'hkd-1' ? accHkd : null,
      getCategory: (id: string) =>
        id === 'cat-exp' ? catExp : id === 'cat-inc' ? catInc : null,
    };

    // Manual transfer currency mismatch -> CURRENCY_MISMATCH
    assert.throws(
      () =>
        validateTransactionState(
          makeTx({
            type: 'transfer',
            transferKind: 'standard',
            sourceAccountId: 'cny-1',
            targetAccountId: 'hkd-1',
            categoryId: null,
            currency: 'CNY',
            source: 'manual',
          }),
          ctx,
        ),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'CURRENCY_MISMATCH',
    );

    // Suishouji cross-currency transfer -> allowed
    const importedCross = validateTransactionState(
      makeTx({
        type: 'transfer',
        transferKind: 'standard',
        sourceAccountId: 'cny-1',
        targetAccountId: 'hkd-1',
        categoryId: null,
        currency: 'HKD',
        source: 'suishouji_import',
      }),
      ctx,
    );
    assert.equal(importedCross.currency, 'HKD');

    // Transfer with non-null categoryId -> VALIDATION_ERROR
    assert.throws(
      () =>
        validateTransactionState(
          makeTx({
            type: 'transfer',
            transferKind: 'standard',
            sourceAccountId: 'cny-1',
            targetAccountId: 'cny-2',
            categoryId: 'cat-exp',
          }),
          ctx,
        ),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'VALIDATION_ERROR',
    );

    // Adjustment with categoryId !== null or amountCents === 0 -> VALIDATION_ERROR
    assert.throws(
      () =>
        validateTransactionState(
          makeTx({
            type: 'balance_adjustment',
            sourceAccountId: 'cny-1',
            categoryId: 'cat-exp',
            amountCents: 100,
          }),
          ctx,
        ),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'VALIDATION_ERROR',
    );
    assert.throws(
      () =>
        validateTransactionState(
          makeTx({
            type: 'liability_adjustment',
            sourceAccountId: 'cny-1',
            categoryId: null,
            amountCents: 0,
          }),
          ctx,
        ),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'VALIDATION_ERROR',
    );

    // Negative adjustment allowed
    const negAdj = validateTransactionState(
      makeTx({
        type: 'balance_adjustment',
        sourceAccountId: 'cny-1',
        categoryId: null,
        amountCents: -2500,
      }),
      ctx,
    );
    assert.equal(negAdj.amountCents, -2500);

    // Category type mismatch -> VALIDATION_ERROR
    assert.throws(
      () =>
        validateTransactionState(
          makeTx({
            type: 'expense',
            sourceAccountId: 'cny-1',
            categoryId: 'cat-inc',
          }),
          ctx,
        ),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'VALIDATION_ERROR',
    );

    // Self-transfer -> VALIDATION_ERROR
    assert.throws(
      () =>
        validateTransactionState(
          makeTx({
            type: 'transfer',
            transferKind: 'standard',
            sourceAccountId: 'cny-1',
            targetAccountId: 'cny-1',
            categoryId: null,
          }),
          ctx,
        ),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'VALIDATION_ERROR',
    );
  });
});
