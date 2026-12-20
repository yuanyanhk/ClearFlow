import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ClearFlowError, LedgerService } from '../../src/core/index.ts';
import {
  FixedClock,
  InMemoryStorageUnitOfWork,
  SequentialIdGenerator,
} from '../fixtures/inMemoryUow.ts';

function setupLedger(): {
  service: LedgerService;
  uow: InMemoryStorageUnitOfWork;
  clock: FixedClock;
} {
  const uow = new InMemoryStorageUnitOfWork();
  const clock = new FixedClock('2026-02-10T09:00:00');
  const service = new LedgerService(uow, {
    idGenerator: new SequentialIdGenerator('tx'),
    clock,
  });
  return { service, uow, clock };
}

describe('LedgerService', () => {
  it('seeds Suishouji default categories idempotently (13+51 expense, 3+11 income)', () => {
    const { service } = setupLedger();
    const first = service.ensureDefaultCategories();
    assert.equal(first.createdCount, 78);

    const second = service.ensureDefaultCategories();
    assert.equal(second.createdCount, 0);

    const expenseCats = service.listCategories({ type: 'expense' });
    const incomeCats = service.listCategories({ type: 'income' });
    assert.equal(expenseCats.filter((c) => c.parentId === null).length, 13);
    assert.equal(expenseCats.filter((c) => c.parentId !== null).length, 51);
    assert.equal(incomeCats.filter((c) => c.parentId === null).length, 3);
    assert.equal(incomeCats.filter((c) => c.parentId !== null).length, 11);
  });

  it('offsets internal transfers and credit-card repayments without inflating income or expense totals', () => {
    const { service } = setupLedger();
    service.ensureDefaultCategories();

    const debit = service.createAccount({
      name: '测试借记卡',
      kind: 'debit_card',
      currency: 'CNY',
      initialBalanceCents: 100000, // 1000.00
    });
    const ewallet = service.createAccount({
      name: '测试零钱通',
      kind: 'ewallet',
      currency: 'CNY',
      initialBalanceCents: 0,
    });
    const credit = service.createAccount({
      name: '测试信用卡',
      kind: 'credit_card',
      currency: 'CNY',
      initialBalanceCents: 0,
    });

    // 1. Standard internal transfer: debit -> ewallet (200.00)
    const stdTransfer = service.createTransaction({
      type: 'transfer',
      occurredAt: '2026-02-01T10:00:00',
      amountCents: 20000,
      sourceAccountId: debit.id,
      targetAccountId: ewallet.id,
      note: '内部转账',
    });
    assert.equal(stdTransfer.transferKind, 'standard');

    // Before credit card repayment, verify pure internal transfer leaves income=0 & expense=0
    let summary = service.getSummary();
    assert.equal(summary.totalsByCurrency.CNY?.incomeCents, 0);
    assert.equal(summary.totalsByCurrency.CNY?.expenseCents, 0);
    assert.equal(summary.totalsByCurrency.CNY?.transferCents, 20000);

    // 2. Credit card expense (500.00), then repayment from debit card (500.00)
    const dinnerCat = service
      .listCategories({ type: 'expense' })
      .find((c) => c.name === '早午晚餐');
    assert.ok(dinnerCat);

    service.createTransaction({
      type: 'expense',
      occurredAt: '2026-02-02T12:00:00',
      amountCents: 50000,
      sourceAccountId: credit.id,
      categoryId: dinnerCat.id,
      merchant: '合成餐厅',
    });

    assert.equal(service.getAccount(credit.id).balanceCents, -50000);

    const repayment = service.createTransaction({
      type: 'transfer',
      occurredAt: '2026-02-05T14:00:00',
      amountCents: 50000,
      sourceAccountId: debit.id,
      targetAccountId: credit.id,
      note: '信用卡还款',
    });
    assert.equal(repayment.transferKind, 'repayment');

    // Balances: debit = 100000 - 20000 - 50000 = 30000; ewallet = 20000; credit = 0
    assert.equal(service.getAccount(debit.id).balanceCents, 30000);
    assert.equal(service.getAccount(ewallet.id).balanceCents, 20000);
    assert.equal(service.getAccount(credit.id).balanceCents, 0);

    // Summary: totalIncomeCents strictly 0, totalExpenseCents strictly 50000 (not 100000!)
    summary = service.getSummary();
    assert.equal(summary.totalsByCurrency.CNY?.incomeCents, 0);
    assert.equal(summary.totalsByCurrency.CNY?.expenseCents, 50000);
    assert.equal(summary.totalsByCurrency.CNY?.transferCents, 70000);

    // Filter out the expense date range and inspect only the repayment day -> income=0, expense=0
    const repaymentDaySummary = service.getSummary({
      startDate: '2026-02-05',
      endDate: '2026-02-05',
    });
    assert.equal(repaymentDaySummary.totalsByCurrency.CNY?.incomeCents, 0);
    assert.equal(repaymentDaySummary.totalsByCurrency.CNY?.expenseCents, 0);
    assert.equal(repaymentDaySummary.totalsByCurrency.CNY?.transferCents, 50000);
  });

  it('excludes balance_adjustment and liability_adjustment from income/expense/transfer summaries and separates currencies', () => {
    const { service } = setupLedger();
    service.ensureDefaultCategories();

    const cnyAcc = service.createAccount({
      name: '人民币账户',
      kind: 'debit_card',
      currency: 'CNY',
      initialBalanceCents: 0,
    });
    const hkdAcc = service.createAccount({
      name: '港币账户',
      kind: 'debit_card',
      currency: 'HKD',
      initialBalanceCents: 10000,
    });
    const loanAcc = service.createAccount({
      name: '房贷账户',
      kind: 'loan_liability',
      currency: 'CNY',
      initialBalanceCents: 0,
    });

    const salaryCat = service
      .listCategories({ type: 'income' })
      .find((c) => c.name === '工资收入');
    const snackCat = service
      .listCategories({ type: 'expense' })
      .find((c) => c.name === '水果零食');
    assert.ok(salaryCat && snackCat);

    service.createTransaction({
      type: 'income',
      occurredAt: '2026-02-01T09:00:00',
      amountCents: 800000,
      sourceAccountId: cnyAcc.id,
      categoryId: salaryCat.id,
    });
    service.createTransaction({
      type: 'expense',
      occurredAt: '2026-02-02T15:00:00',
      amountCents: 2500,
      sourceAccountId: hkdAcc.id,
      categoryId: snackCat.id,
    });
    service.createTransaction({
      type: 'balance_adjustment',
      occurredAt: '2026-02-03T10:00:00',
      amountCents: 50000,
      sourceAccountId: cnyAcc.id,
    });
    service.createTransaction({
      type: 'liability_adjustment',
      occurredAt: '2026-02-04T10:00:00',
      amountCents: 100000,
      sourceAccountId: loanAcc.id,
    });

    const allSummary = service.getSummary();
    assert.equal(allSummary.totalsByCurrency.CNY?.incomeCents, 800000);
    assert.equal(allSummary.totalsByCurrency.CNY?.expenseCents, 0);
    assert.equal(allSummary.totalsByCurrency.CNY?.transferCents, 0);
    assert.equal(allSummary.totalsByCurrency.HKD?.incomeCents, 0);
    assert.equal(allSummary.totalsByCurrency.HKD?.expenseCents, 2500);

    // Account balances still reflect adjustments
    assert.equal(service.getAccount(cnyAcc.id).balanceCents, 850000);
    assert.equal(service.getAccount(hkdAcc.id).balanceCents, 7500);
    assert.equal(service.getAccount(loanAcc.id).balanceCents, -100000);

    // Scoped currency filter
    const hkdOnly = service.getSummary({ currency: 'HKD' });
    assert.equal(hkdOnly.totalsByCurrency.CNY, undefined);
    assert.equal(hkdOnly.totalsByCurrency.HKD?.expenseCents, 2500);
  });

  it('enforces merged validation invariants on updateTransaction and supports parent category filtering', () => {
    const { service } = setupLedger();
    service.ensureDefaultCategories();

    const debit = service.createAccount({
      name: '主卡',
      kind: 'debit_card',
      currency: 'CNY',
    });
    const foodParent = service
      .listCategories({ type: 'expense' })
      .find((c) => c.parentId === null && c.name === '食品酒水');
    const snackChild = service
      .listCategories({ type: 'expense' })
      .find((c) => c.parentId === foodParent?.id && c.name === '水果零食');
    assert.ok(foodParent && snackChild);

    const tx = service.createTransaction({
      type: 'expense',
      occurredAt: '2026-02-05T11:00:00',
      amountCents: 1990,
      sourceAccountId: debit.id,
      categoryId: snackChild.id,
      merchant: '测试果园',
    });

    // Filtering by parent category matches child category transactions
    const byParent = service.listTransactions({ categoryId: foodParent.id });
    assert.equal(byParent.totalCount, 1);
    assert.equal(byParent.items[0]?.id, tx.id);

    // Updating type to transfer while leaving categoryId non-null fails validation
    assert.throws(
      () => service.updateTransaction(tx.id, { type: 'transfer' }),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'VALIDATION_ERROR',
    );
  });

  it('computes account-scoped summaries with date-range filtering and transfer in/out breakdown', () => {
    const { service } = setupLedger();
    service.ensureDefaultCategories();

    const debit = service.createAccount({
      name: '招商储蓄卡',
      kind: 'debit_card',
      currency: 'CNY',
      initialBalanceCents: 100000,
    });
    const wallet = service.createAccount({
      name: '微信零钱',
      kind: 'ewallet',
      currency: 'CNY',
      initialBalanceCents: 20000,
    });
    const salaryCat = service.listCategories({ type: 'income' }).find((c) => c.name === '工资收入');
    const dinnerCat = service.listCategories({ type: 'expense' }).find((c) => c.name === '早午晚餐');
    assert.ok(salaryCat && dinnerCat);

    // January transactions
    service.createTransaction({
      type: 'income',
      occurredAt: '2026-01-15T10:00:00',
      amountCents: 500000,
      sourceAccountId: debit.id,
      categoryId: salaryCat.id,
    });
    service.createTransaction({
      type: 'expense',
      occurredAt: '2026-01-20T12:00:00',
      amountCents: 3000,
      sourceAccountId: wallet.id,
      categoryId: dinnerCat.id,
    });

    // February transactions
    service.createTransaction({
      type: 'expense',
      occurredAt: '2026-02-05T12:00:00',
      amountCents: 12000,
      sourceAccountId: debit.id,
      categoryId: dinnerCat.id,
    });
    service.createTransaction({
      type: 'transfer',
      occurredAt: '2026-02-08T15:00:00',
      amountCents: 40000,
      sourceAccountId: debit.id,
      targetAccountId: wallet.id,
      note: '充值零钱',
    });
    service.createTransaction({
      type: 'transfer',
      occurredAt: '2026-02-10T18:00:00',
      amountCents: 10000,
      sourceAccountId: wallet.id,
      targetAccountId: debit.id,
      note: '零钱提现',
    });

    // Full debit summary
    const debitAll = service.getSummary({ accountId: debit.id });
    assert.equal(debitAll.totalsByCurrency.CNY?.incomeCents, 500000);
    assert.equal(debitAll.totalsByCurrency.CNY?.expenseCents, 12000);
    assert.equal(debitAll.totalsByCurrency.CNY?.netCents, 488000);
    assert.equal(debitAll.totalsByCurrency.CNY?.transferCents, 50000);
    assert.equal(debitAll.totalsByCurrency.CNY?.transferInCents, 10000);
    assert.equal(debitAll.totalsByCurrency.CNY?.transferOutCents, 40000);
    // Scoped account totals only include debit account balance: 100000 + 500000 - 12000 - 40000 + 10000 = 558000
    assert.equal(debitAll.accountTotalsByCurrency.CNY?.assetCents, 558000);

    // February-only wallet summary
    const walletFeb = service.getSummary({
      accountId: wallet.id,
      startDate: '2026-02-01',
      endDate: '2026-02-28',
    });
    assert.equal(walletFeb.totalsByCurrency.CNY?.incomeCents, 0);
    assert.equal(walletFeb.totalsByCurrency.CNY?.expenseCents, 0);
    assert.equal(walletFeb.totalsByCurrency.CNY?.transferCents, 50000);
    assert.equal(walletFeb.totalsByCurrency.CNY?.transferInCents, 40000);
    assert.equal(walletFeb.totalsByCurrency.CNY?.transferOutCents, 10000);
    // Wallet current balance: 20000 - 3000 + 40000 - 10000 = 47000
    assert.equal(walletFeb.accountTotalsByCurrency.CNY?.assetCents, 47000);
  });

  it('updates initialBalanceCents without affecting income, expense, net, or transfer statistics', () => {
    const { service } = setupLedger();
    service.ensureDefaultCategories();

    const debit = service.createAccount({
      name: '初始余额测试卡',
      kind: 'debit_card',
      currency: 'CNY',
      initialBalanceCents: 100000,
    });
    const dinnerCat = service.listCategories({ type: 'expense' }).find((c) => c.name === '早午晚餐');
    assert.ok(dinnerCat);

    service.createTransaction({
      type: 'expense',
      occurredAt: '2026-02-05T12:00:00',
      amountCents: 25000,
      sourceAccountId: debit.id,
      categoryId: dinnerCat.id,
    });

    const beforeGlobal = service.getSummary();
    const beforeAccount = service.getSummary({ accountId: debit.id });
    assert.equal(service.getAccount(debit.id).balanceCents, 75000);

    // Adjust initial balance from 1000.00 -> 3500.00 (+2500.00)
    const updated = service.updateAccount(debit.id, { initialBalanceCents: 350000 });
    assert.equal(updated.initialBalanceCents, 350000);
    assert.equal(updated.balanceCents, 325000);

    const afterGlobal = service.getSummary();
    const afterAccount = service.getSummary({ accountId: debit.id });
    assert.deepEqual(afterGlobal.totalsByCurrency, beforeGlobal.totalsByCurrency);
    assert.deepEqual(afterAccount.totalsByCurrency, beforeAccount.totalsByCurrency);
    assert.equal(afterAccount.accountTotalsByCurrency.CNY?.assetCents, 325000);
  });

  it('attaches true chronological post-transaction account balances even when listTransactions is filtered', () => {
    const { service } = setupLedger();
    service.ensureDefaultCategories();

    const debit = service.createAccount({
      name: '流水余额储蓄卡',
      kind: 'debit_card',
      currency: 'CNY',
      initialBalanceCents: 100000, // 1000.00
    });
    const wallet = service.createAccount({
      name: '流水余额钱包',
      kind: 'ewallet',
      currency: 'CNY',
      initialBalanceCents: 5000, // 50.00
    });
    const salaryCat = service.listCategories({ type: 'income' }).find((c) => c.name === '工资收入');
    const dinnerCat = service.listCategories({ type: 'expense' }).find((c) => c.name === '早午晚餐');
    assert.ok(salaryCat && dinnerCat);

    // 1. Income +500.00 on debit -> debit=1500.00
    const tx1 = service.createTransaction({
      type: 'income',
      occurredAt: '2026-02-01T09:00:00',
      amountCents: 50000,
      sourceAccountId: debit.id,
      categoryId: salaryCat.id,
    });
    // 2. Transfer 300.00 debit -> wallet -> debit=1200.00, wallet=350.00
    const tx2 = service.createTransaction({
      type: 'transfer',
      occurredAt: '2026-02-02T10:00:00',
      amountCents: 30000,
      sourceAccountId: debit.id,
      targetAccountId: wallet.id,
    });
    // 3. Expense -80.00 on debit -> debit=1120.00
    const tx3 = service.createTransaction({
      type: 'expense',
      occurredAt: '2026-02-03T12:00:00',
      amountCents: 8000,
      sourceAccountId: debit.id,
      categoryId: dinnerCat.id,
    });

    const fullPage = service.listTransactions();
    assert.equal(fullPage.balancesAfterByTxId?.[tx1.id]?.sourceBalanceAfterCents, 150000);
    assert.equal(fullPage.balancesAfterByTxId?.[tx1.id]?.targetBalanceAfterCents, null);
    assert.equal(fullPage.balancesAfterByTxId?.[tx2.id]?.sourceBalanceAfterCents, 120000);
    assert.equal(fullPage.balancesAfterByTxId?.[tx2.id]?.targetBalanceAfterCents, 35000);
    assert.equal(fullPage.balancesAfterByTxId?.[tx3.id]?.sourceBalanceAfterCents, 112000);

    // Filtered to only expense rows: tx3 must STILL reflect true historical balance (1120.00), not 1000.00 - 80.00
    const expenseOnly = service.listTransactions({ type: 'expense' });
    assert.equal(expenseOnly.totalCount, 1);
    assert.equal(expenseOnly.balancesAfterByTxId?.[tx3.id]?.sourceBalanceAfterCents, 112000);

    // Updating initialBalanceCents by +200.00 shifts tx3 running balance to 1320.00
    service.updateAccount(debit.id, { initialBalanceCents: 120000 });
    const afterInitialAdjust = service.listTransactions({ type: 'expense' });
    assert.equal(afterInitialAdjust.balancesAfterByTxId?.[tx3.id]?.sourceBalanceAfterCents, 132000);
  });
});
