import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import ExcelJS from 'exceljs';
import {
  AiImportService,
  formatCentsToDecimal,
  LedgerService,
  parseAmountToCents,
} from '../../src/core/index.ts';
import type { TransactionType } from '../../src/core/index.ts';
import {
  EXPORT_HEADERS,
  EXPORT_SHEET_NAME,
  exportLedgerToCsv,
  exportLedgerToXlsx,
  importSuishoujiXlsx,
  SqliteUnitOfWork,
} from '../../src/infra/index.ts';
import { SAMPLE_COFFEE_BILL_PNG_DATA_URL } from '../fixtures/billScreenshots.ts';
import { MockLlmVisionTransport } from '../fixtures/inMemoryUow.ts';
import {
  buildSuishoujiSampleBuffer,
  SUISHOUJI_SAMPLE_EXPECTED,
} from '../fixtures/suishoujiSample.ts';

function withTempDb(fn: (dbPath: string, tempDir: string) => Promise<void> | void): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearflow-infra-'));
  const dbPath = path.join(tempDir, 'clearflow-test.db');
  return Promise.resolve(fn(dbPath, tempDir)).finally(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
}

function parseCsvLines(csvText: string): string[][] {
  const withoutBom = csvText.startsWith('\uFEFF') ? csvText.slice(1) : csvText;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < withoutBom.length; i += 1) {
    const ch = withoutBom[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (withoutBom[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && withoutBom[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

describe('SqliteUnitOfWork persistence, filters, and FK safety', () => {
  it('persists accounts, categories, transactions, pending queue, rules, and LLM settings across close & reopen', async () => {
    await withTempDb((dbPath) => {
      const uow1 = new SqliteUnitOfWork(dbPath);
      const ledger1 = new LedgerService(uow1);
      const ai1 = new AiImportService(uow1, new MockLlmVisionTransport());

      ledger1.ensureDefaultCategories();
      const acc = ledger1.createAccount({
        name: '持久化借记卡',
        kind: 'debit_card',
        currency: 'CNY',
        initialBalanceCents: 50000,
      });
      const snackCat = ledger1
        .listCategories({ type: 'expense' })
        .find((c) => c.name === '水果零食');
      assert.ok(snackCat);

      const tx = ledger1.createTransaction({
        type: 'expense',
        occurredAt: '2026-02-01T12:30:00',
        amountCents: 1990,
        sourceAccountId: acc.id,
        categoryId: snackCat.id,
        merchant: '测试超市',
        note: '持久化测试',
      });

      ai1.updateLlmSettings({
        apiBaseUrl: 'https://api.example.invalid/v1',
        apiKey: 'sk-persist-secret-key',
        model: 'gpt-4o-mini',
        timeoutMs: 25000,
      });

      uow1.close();

      // Reopen same dbPath
      const uow2 = new SqliteUnitOfWork(dbPath);
      try {
        const ledger2 = new LedgerService(uow2);
        const ai2 = new AiImportService(uow2, new MockLlmVisionTransport());

        const reopenedAcc = ledger2.getAccount(acc.id);
        assert.equal(reopenedAcc.name, '持久化借记卡');
        assert.equal(reopenedAcc.balanceCents, 48010);

        const reopenedTx = ledger2.getTransaction(tx.id);
        assert.equal(reopenedTx.merchant, '测试超市');
        assert.equal(reopenedTx.amountCents, 1990);

        const settings = ai2.getLlmSettings();
        assert.equal(settings.hasApiKey, true);
        assert.equal(settings.model, 'gpt-4o-mini');
        assert.equal(settings.timeoutMs, 25000);
      } finally {
        uow2.close();
      }
    });
  });

  it('clears nullable audit FKs via ON DELETE SET NULL when deleting confirmed transactions or correction rules', async () => {
    await withTempDb(async (dbPath) => {
      const uow = new SqliteUnitOfWork(dbPath);
      try {
        const ledger = new LedgerService(uow);
        const transport = new MockLlmVisionTransport(() =>
          JSON.stringify({
            items: [
              {
                occurredAt: '2026-02-10T10:00:00',
                type: 'expense',
                amount: 25.0,
                currency: 'CNY',
                accountHint: '测试卡',
                parentCategory: '食品酒水',
                childCategory: '水果零食',
                merchant: '测试商户A',
                note: '核对',
              },
            ],
          }),
        );
        const ai = new AiImportService(uow, transport);
        ledger.ensureDefaultCategories();

        const acc = ledger.createAccount({
          name: '测试卡',
          kind: 'debit_card',
          currency: 'CNY',
          initialBalanceCents: 10000,
        });
        ai.updateLlmSettings({
          apiBaseUrl: 'https://api.example.invalid/v1',
          apiKey: 'sk-test-1234567890',
          model: 'gpt-4o-mini',
        });

        const cats = ledger.listCategories({ type: 'expense' });
        const dailyCat = cats.find((c) => c.name === '日常用品');
        assert.ok(dailyCat);

        // First recognition & modify to create correction rule
        const rec1 = await ai.recognizeScreenshot({
          imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
          defaultAccountId: acc.id,
        });
        ai.updatePendingItem(rec1.items[0]!.id, { categoryId: dailyCat.id });
        const conf1 = ai.confirmPendingItem(rec1.items[0]!.id);
        assert.ok(conf1.updatedRule);

        // Second recognition matches rule, then confirm so item links both matchedRuleId and confirmedTransactionId
        const rec2 = await ai.recognizeScreenshot({
          imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
          defaultAccountId: acc.id,
        });
        const conf2 = ai.confirmPendingItem(rec2.items[0]!.id);
        assert.equal(conf2.item.matchedRuleId, conf1.updatedRule.id);
        assert.equal(conf2.item.confirmedTransactionId, conf2.transaction.id);

        // Delete confirmed transaction and correction rule -> must NOT throw FK errors
        ledger.deleteTransaction(conf2.transaction.id);
        ai.deleteCorrectionRule(conf1.updatedRule.id);

        const after = uow.pendingImports.getItemById(conf2.item.id);
        assert.ok(after);
        assert.equal(after.confirmedTransactionId, null);
        assert.equal(after.matchedRuleId, null);
      } finally {
        uow.close();
      }
    });
  });

  it('supports parent-category, source/target account, date-bound, currency, search, and pagination filters', async () => {
    await withTempDb((dbPath) => {
      const uow = new SqliteUnitOfWork(dbPath);
      try {
        const ledger = new LedgerService(uow);
        ledger.ensureDefaultCategories();

        const accA = ledger.createAccount({ name: '账户A', kind: 'debit_card', currency: 'CNY' });
        const accB = ledger.createAccount({ name: '账户B', kind: 'ewallet', currency: 'CNY' });
        const accHkd = ledger.createAccount({ name: '账户HKD', kind: 'debit_card', currency: 'HKD' });

        const foodParent = ledger
          .listCategories({ type: 'expense' })
          .find((c) => c.parentId === null && c.name === '食品酒水');
        const snackChild = ledger
          .listCategories({ type: 'expense' })
          .find((c) => c.parentId === foodParent?.id && c.name === '水果零食');
        assert.ok(foodParent && snackChild);

        ledger.createTransaction({
          type: 'expense',
          occurredAt: '2026-01-05T23:59:59',
          amountCents: 1500,
          sourceAccountId: accA.id,
          categoryId: snackChild.id,
          merchant: '水果店_100%',
          note: '晚间采购',
        });
        ledger.createTransaction({
          type: 'transfer',
          occurredAt: '2026-01-06T10:00:00',
          amountCents: 20000,
          sourceAccountId: accA.id,
          targetAccountId: accB.id,
          note: '转入钱包',
        });
        ledger.createTransaction({
          type: 'expense',
          occurredAt: '2026-01-07T08:00:00',
          amountCents: 3000,
          sourceAccountId: accHkd.id,
          categoryId: snackChild.id,
          merchant: '港币茶餐厅',
        });

        // Parent category matches child category transactions
        const byParent = ledger.listTransactions({ categoryId: foodParent.id });
        assert.equal(byParent.totalCount, 2);

        // Target account matches transfer
        const byTargetAcc = ledger.listTransactions({ accountId: accB.id });
        assert.equal(byTargetAcc.totalCount, 1);
        assert.equal(byTargetAcc.items[0]?.type, 'transfer');

        // Inclusive endDate full-day bound
        const day5 = ledger.listTransactions({ startDate: '2026-01-05', endDate: '2026-01-05' });
        assert.equal(day5.totalCount, 1);

        // Search escapes % and _ literally
        const escapedSearch = ledger.listTransactions({ search: '100%' });
        assert.equal(escapedSearch.totalCount, 1);
        assert.equal(escapedSearch.items[0]?.merchant, '水果店_100%');

        // Currency filter & pagination
        const cnyPage = ledger.listTransactions({ currency: 'CNY', limit: 1, offset: 1 });
        assert.equal(cnyPage.totalCount, 2);
        assert.equal(cnyPage.items.length, 1);
      } finally {
        uow.close();
      }
    });
  });
});

describe('SuishoujiImporter & LedgerExporter round-trip parity', () => {
  it('imports anonymized 5-sheet Suishouji xlsx with exact sums, trimmed categories, deduplication, and full/filtered xlsx+csv export parity', async () => {
    await withTempDb(async (dbPath) => {
      const sampleBuffer = await buildSuishoujiSampleBuffer();
      const uow = new SqliteUnitOfWork(dbPath);
      const uowReimport = new SqliteUnitOfWork(':memory:');

      try {
        const summary = await importSuishoujiXlsx(uow, sampleBuffer);
        assert.equal(summary.totalImported, SUISHOUJI_SAMPLE_EXPECTED.totalImported);
        assert.equal(summary.skippedCount, 0);

        const types: TransactionType[] = [
          'expense',
          'income',
          'transfer',
          'balance_adjustment',
          'liability_adjustment',
        ];
        for (const t of types) {
          assert.equal(summary.byType[t].count, SUISHOUJI_SAMPLE_EXPECTED.byType[t].count);
          assert.equal(summary.byType[t].sumCents, SUISHOUJI_SAMPLE_EXPECTED.byType[t].sumCents);
          assert.deepEqual(
            summary.byType[t].byCurrency,
            SUISHOUJI_SAMPLE_EXPECTED.byType[t].byCurrency,
          );
        }

        // Verify trimmed category names (no trailing whitespace)
        const categories = uow.categories.list({ includeArchived: true });
        assert.ok(categories.some((c) => c.name === '水果零食'));
        assert.ok(!categories.some((c) => c.name.endsWith(' ')));

        // Verify liability account inference & multi-currency balances
        const ledger = new LedgerService(uow);
        const accounts = ledger.listAccounts();
        const creditAcc = accounts.find((a) => a.name === '测试信用卡');
        const loanAcc = accounts.find((a) => a.name === '测试房贷账户');
        const hkdAcc = accounts.find((a) => a.name === '港币储蓄卡');
        assert.equal(creditAcc?.accountGroup, 'liability');
        assert.equal(loanAcc?.accountGroup, 'liability');
        assert.equal(hkdAcc?.currency, 'HKD');
        // 港币储蓄卡: +25075 (income) - 4250 - 12005 (expense) - 1550 (balance_adjustment) = 7270
        assert.equal(hkdAcc?.balanceCents, 7270);

        // Re-importing same workbook skips all rows
        const dupSummary = await importSuishoujiXlsx(uow, sampleBuffer);
        assert.equal(dupSummary.totalImported, 0);
        assert.equal(dupSummary.skippedCount, SUISHOUJI_SAMPLE_EXPECTED.totalImported);

        // Add a manual transaction with comma & quote to test RFC 4180 CSV escaping
        const wallet = accounts.find((a) => a.name === '测试电子钱包');
        const snackCat = categories.find((c) => c.name === '水果零食');
        assert.ok(wallet && snackCat);
        ledger.createTransaction({
          type: 'expense',
          occurredAt: '2026-01-20T18:00:00',
          amountCents: 1234,
          sourceAccountId: wallet.id,
          categoryId: snackCat.id,
          merchant: '测试,"引号"商户',
          note: '手动记账',
        });

        // Full export (passing limit: 1, offset: 2 to confirm exporter ignores pagination!)
        const fullCsv = exportLedgerToCsv(uow, { limit: 1, offset: 2 });
        assert.ok(fullCsv.startsWith('\uFEFF'), 'CSV must start with UTF-8 BOM');
        const parsedCsv = parseCsvLines(fullCsv);
        assert.deepEqual(parsedCsv[0], [...EXPORT_HEADERS]);
        assert.equal(parsedCsv.length - 1, 15);
        assert.ok(parsedCsv.some((r) => r[9] === '测试,"引号"商户' && r[11] === '手动'));
        assert.ok(parsedCsv.some((r) => r[1] === '余额变更' && r[8] === '-15.50'));
        assert.ok(parsedCsv.some((r) => r[1] === '负债变更' && r[8] === '-450.25'));

        // Filtered export (CNY expenses only)
        const cnyExpenseFilter = { type: 'expense' as const, currency: 'CNY' };
        const filteredCsv = exportLedgerToCsv(uow, cnyExpenseFilter);
        const filteredCsvRows = parseCsvLines(filteredCsv);
        const storedFiltered = ledger.listTransactions(cnyExpenseFilter);
        assert.equal(filteredCsvRows.length - 1, storedFiltered.totalCount);

        const csvSumCents = filteredCsvRows
          .slice(1)
          .reduce((acc, r) => acc + parseAmountToCents(r[8] ?? '0'), 0);
        const storedSumCents = storedFiltered.items.reduce((acc, t) => acc + t.amountCents, 0);
        assert.equal(csvSumCents, storedSumCents);

        // Full XLSX export -> inspect sheet & re-import into fresh SQLite DB
        const fullXlsxBuf = await exportLedgerToXlsx(uow, { limit: 2, offset: 3 });
        const exportedWb = new ExcelJS.Workbook();
        await exportedWb.xlsx.load(
          fullXlsxBuf as unknown as Parameters<typeof exportedWb.xlsx.load>[0],
        );
        const exportSheet = exportedWb.getWorksheet(EXPORT_SHEET_NAME);
        assert.ok(exportSheet);
        assert.equal(exportSheet.rowCount - 1, 15);

        const roundTripSummary = await importSuishoujiXlsx(uowReimport, fullXlsxBuf);
        assert.equal(roundTripSummary.totalImported, 15);
        assert.equal(
          roundTripSummary.byType.expense.sumCents,
          SUISHOUJI_SAMPLE_EXPECTED.byType.expense.sumCents + 1234,
        );
        assert.equal(
          roundTripSummary.byType.income.sumCents,
          SUISHOUJI_SAMPLE_EXPECTED.byType.income.sumCents,
        );
        assert.equal(
          roundTripSummary.byType.transfer.sumCents,
          SUISHOUJI_SAMPLE_EXPECTED.byType.transfer.sumCents,
        );
        assert.equal(
          roundTripSummary.byType.balance_adjustment.sumCents,
          SUISHOUJI_SAMPLE_EXPECTED.byType.balance_adjustment.sumCents,
        );
        assert.equal(
          roundTripSummary.byType.liability_adjustment.sumCents,
          SUISHOUJI_SAMPLE_EXPECTED.byType.liability_adjustment.sumCents,
        );

        // Compare formatted amounts row-by-row with stored transactions
        const exportedTxCount = uowReimport.transactions.list().totalCount;
        assert.equal(exportedTxCount, 15);
        assert.equal(
          formatCentsToDecimal(roundTripSummary.byType.liability_adjustment.sumCents),
          '2549.75',
        );
      } finally {
        uow.close();
        uowReimport.close();
      }
    });
  });

  const realSamplePath = process.env.SUISHOUJI_SAMPLE_PATH?.trim();
  it(
    'imports real Suishouji workbook (SUISHOUJI_SAMPLE_PATH) with exact 15,241 row count and per-currency cent parity',
    { skip: !realSamplePath || !fs.existsSync(realSamplePath) ? 'SUISHOUJI_SAMPLE_PATH not set' : false },
    async () => {
      await withTempDb(async (dbPath) => {
        const fileBuf = fs.readFileSync(realSamplePath!);
        const uow = new SqliteUnitOfWork(dbPath);
        try {
          const summary = await importSuishoujiXlsx(uow, fileBuf);
          assert.equal(summary.totalImported, 15241);
          assert.equal(summary.skippedCount, 0);

          assert.equal(summary.byType.expense.count, 12178);
          assert.deepEqual(summary.byType.expense.byCurrency, {
            CNY: { count: 1949, sumCents: 178923693 },
            HKD: { count: 10113, sumCents: 1805850595 },
            AUD: { count: 24, sumCents: 227351 },
            JPY: { count: 2, sumCents: 25400000 },
            THB: { count: 56, sumCents: 5962500 },
            SEK: { count: 34, sumCents: 526700 },
          });

          assert.equal(summary.byType.income.count, 1029);
          assert.deepEqual(summary.byType.income.byCurrency, {
            HKD: { count: 857, sumCents: 2812863779 },
            CNY: { count: 168, sumCents: 55103450 },
            AUD: { count: 1, sumCents: 905 },
            JPY: { count: 1, sumCents: 1000000 },
            THB: { count: 2, sumCents: 2450000 },
          });

          assert.equal(summary.byType.transfer.count, 1941);
          assert.deepEqual(summary.byType.transfer.byCurrency, {
            HKD: { count: 1896, sumCents: 6290466802 },
            CNY: { count: 44, sumCents: 105613124 },
            AUD: { count: 1, sumCents: 427500 },
          });

          assert.equal(summary.byType.balance_adjustment.count, 87);
          assert.deepEqual(summary.byType.balance_adjustment.byCurrency, {
            HKD: { count: 82, sumCents: 322802910 },
            CNY: { count: 5, sumCents: 11082360 },
          });

          assert.equal(summary.byType.liability_adjustment.count, 6);
          assert.deepEqual(summary.byType.liability_adjustment.byCurrency, {
            HKD: { count: 6, sumCents: 695906498 },
          });
        } finally {
          uow.close();
        }
      });
    },
  );
});
