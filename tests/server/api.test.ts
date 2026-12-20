import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import ExcelJS from 'exceljs';
import type {
  AccountWithBalance,
  AiPromptPreset,
  BackupRecord,
  BackupSettingsPublic,
  Category,
  CategoryCorrectionRule,
  ConfirmPendingItemResult,
  CreateBackupResult,
  ImportSummary,
  LlmSettingsPublic,
  PendingImportsResult,
  RecognizeScreenshotResult,
  SummaryResult,
  TestLlmConnectionResult,
  Transaction,
  TransactionPage,
} from '../../src/core/index.ts';
import { parseAmountToCents } from '../../src/core/index.ts';
import { EXPORT_HEADERS, EXPORT_SHEET_NAME } from '../../src/infra/index.ts';
import { createApp } from '../../src/server/app.ts';
import {
  SAMPLE_COFFEE_BILL_PNG_DATA_URL,
  SAMPLE_PET_BILL_PNG_DATA_URL,
  SAMPLE_RECURRING_BILL_PNG_DATA_URL,
} from '../fixtures/billScreenshots.ts';
import { MockLlmVisionTransport } from '../fixtures/inMemoryUow.ts';
import {
  buildSuishoujiSampleBuffer,
  SUISHOUJI_SAMPLE_EXPECTED,
} from '../fixtures/suishoujiSample.ts';

async function withTempDir(fn: (tempDir: string) => Promise<void>): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearflow-server-'));
  try {
    await fn(tempDir);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function apiJson<T>(
  baseUrl: string,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  let rawBody: string | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    rawBody = JSON.stringify(body);
  }

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: rawBody,
  });

  const text = await res.text();
  const data = (text ? JSON.parse(text) : undefined) as T;
  return { status: res.status, data };
}

describe('HTTP REST API integration', () => {
  it('handles health, accounts, categories, internal transfer/repayment offsetting, and Suishouji import/export parity', async () => {
    await withTempDir(async (tempDir) => {
      const dbPath = path.join(tempDir, 'api-ledger.db');
      const app = createApp({ dbPath, port: 0, llmTransport: new MockLlmVisionTransport() });
      const { baseUrl } = await app.start();

      try {
        // 1. Healthcheck
        const health = await apiJson<{ ok: boolean; dbPath: string }>(baseUrl, 'GET', '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.data.ok, true);
        assert.equal(health.data.dbPath, dbPath);

        // 2. Seeded Suishouji categories (13+51 expense, 3+11 income = 78)
        const cats = await apiJson<Category[]>(baseUrl, 'GET', '/api/categories');
        assert.equal(cats.status, 200);
        assert.equal(cats.data.length, 78);

        // 3. Create accounts (asset debit card, ewallet, liability credit card, HKD card)
        const debitRes = await apiJson<AccountWithBalance>(baseUrl, 'POST', '/api/accounts', {
          name: '招商储蓄卡',
          kind: 'debit_card',
          currency: 'CNY',
          initialBalanceCents: 200000,
        });
        assert.equal(debitRes.status, 201);
        const debit = debitRes.data;

        const walletRes = await apiJson<AccountWithBalance>(baseUrl, 'POST', '/api/accounts', {
          name: '微信零钱',
          kind: 'ewallet',
          currency: 'CNY',
          initialBalanceCents: 0,
        });
        assert.equal(walletRes.status, 201);
        const wallet = walletRes.data;

        const creditRes = await apiJson<AccountWithBalance>(baseUrl, 'POST', '/api/accounts', {
          name: '招商信用卡',
          kind: 'credit_card',
          currency: 'CNY',
          initialBalanceCents: 0,
        });
        assert.equal(creditRes.status, 201);
        assert.equal(creditRes.data.accountGroup, 'liability');
        const credit = creditRes.data;

        const hkdRes = await apiJson<AccountWithBalance>(baseUrl, 'POST', '/api/accounts', {
          name: '香港银行卡',
          kind: 'debit_card',
          currency: 'HKD',
          initialBalanceCents: 10000,
        });
        assert.equal(hkdRes.status, 201);

        // 4. Credit card expense + internal transfer + repayment offsetting
        const dinnerCat = cats.data.find((c) => c.name === '早午晚餐');
        assert.ok(dinnerCat);

        const expRes = await apiJson<Transaction>(baseUrl, 'POST', '/api/transactions', {
          type: 'expense',
          occurredAt: '2026-02-01T12:00:00',
          amountCents: 50000,
          sourceAccountId: credit.id,
          categoryId: dinnerCat.id,
          merchant: '合成餐厅',
          note: '午餐',
        });
        assert.equal(expRes.status, 201);

        const stdTransferRes = await apiJson<Transaction>(baseUrl, 'POST', '/api/transactions', {
          type: 'transfer',
          occurredAt: '2026-02-02T09:00:00',
          amountCents: 20000,
          sourceAccountId: debit.id,
          targetAccountId: wallet.id,
          note: '充值零钱',
        });
        assert.equal(stdTransferRes.status, 201);
        assert.equal(stdTransferRes.data.transferKind, 'standard');

        const repayRes = await apiJson<Transaction>(baseUrl, 'POST', '/api/transactions', {
          type: 'transfer',
          occurredAt: '2026-02-03T10:00:00',
          amountCents: 50000,
          sourceAccountId: debit.id,
          targetAccountId: credit.id,
          note: '信用卡还款',
        });
        assert.equal(repayRes.status, 201);
        assert.equal(repayRes.data.transferKind, 'repayment');

        // Cross-currency manual transfer -> 400 CURRENCY_MISMATCH
        const mismatchRes = await apiJson<{ error: { code: string } }>(
          baseUrl,
          'POST',
          '/api/transactions',
          {
            type: 'transfer',
            occurredAt: '2026-02-03T11:00:00',
            amountCents: 1000,
            sourceAccountId: debit.id,
            targetAccountId: hkdRes.data.id,
          },
        );
        assert.equal(mismatchRes.status, 400);
        assert.equal(mismatchRes.data.error.code, 'CURRENCY_MISMATCH');

        // Verify balances and summary exclusion
        const accList = await apiJson<AccountWithBalance[]>(baseUrl, 'GET', '/api/accounts');
        const debitAfter = accList.data.find((a) => a.id === debit.id);
        const creditAfter = accList.data.find((a) => a.id === credit.id);
        const walletAfter = accList.data.find((a) => a.id === wallet.id);
        assert.equal(debitAfter?.balanceCents, 130000);
        assert.equal(creditAfter?.balanceCents, 0);
        assert.equal(walletAfter?.balanceCents, 20000);

        const summaryRes = await apiJson<SummaryResult>(baseUrl, 'GET', '/api/summary');
        assert.equal(summaryRes.status, 200);
        assert.equal(summaryRes.data.totalsByCurrency.CNY?.incomeCents, 0);
        assert.equal(summaryRes.data.totalsByCurrency.CNY?.expenseCents, 50000);
        assert.equal(summaryRes.data.totalsByCurrency.CNY?.transferCents, 70000);

        // Account-scoped & date-ranged summary via HTTP
        const debitSummaryRes = await apiJson<SummaryResult>(
          baseUrl,
          'GET',
          `/api/summary?accountId=${encodeURIComponent(debit.id)}&startDate=2026-02-01&endDate=2026-02-28`,
        );
        assert.equal(debitSummaryRes.status, 200);
        assert.equal(debitSummaryRes.data.totalsByCurrency.CNY?.incomeCents, 0);
        assert.equal(debitSummaryRes.data.totalsByCurrency.CNY?.expenseCents, 0);
        assert.equal(debitSummaryRes.data.totalsByCurrency.CNY?.transferCents, 70000);
        assert.equal(debitSummaryRes.data.totalsByCurrency.CNY?.transferOutCents, 70000);
        assert.equal(debitSummaryRes.data.totalsByCurrency.CNY?.transferInCents, 0);
        assert.equal(debitSummaryRes.data.accountTotalsByCurrency.CNY?.assetCents, 130000);

        const creditSummaryRes = await apiJson<SummaryResult>(
          baseUrl,
          'GET',
          `/api/summary?accountId=${encodeURIComponent(credit.id)}&startDate=2026-02-01&endDate=2026-02-02`,
        );
        assert.equal(creditSummaryRes.status, 200);
        assert.equal(creditSummaryRes.data.totalsByCurrency.CNY?.expenseCents, 50000);
        assert.equal(creditSummaryRes.data.totalsByCurrency.CNY?.transferCents, 0);

        // Verify GET /api/transactions returns per-row post-transaction account balances
        const txPageWithBal = await apiJson<TransactionPage>(
          baseUrl,
          'GET',
          `/api/transactions?accountId=${encodeURIComponent(debit.id)}`,
        );
        assert.equal(txPageWithBal.status, 200);
        assert.equal(
          txPageWithBal.data.balancesAfterByTxId?.[stdTransferRes.data.id]?.sourceBalanceAfterCents,
          180000,
        );
        assert.equal(
          txPageWithBal.data.balancesAfterByTxId?.[stdTransferRes.data.id]?.targetBalanceAfterCents,
          20000,
        );
        assert.equal(
          txPageWithBal.data.balancesAfterByTxId?.[repayRes.data.id]?.sourceBalanceAfterCents,
          130000,
        );
        assert.equal(
          txPageWithBal.data.balancesAfterByTxId?.[repayRes.data.id]?.targetBalanceAfterCents,
          0,
        );

        // 5. Suishouji import via HTTP + dedup + 400/413 edge cases
        const sampleBuf = await buildSuishoujiSampleBuffer();
        const importRes = await apiJson<ImportSummary>(baseUrl, 'POST', '/api/imports/suishouji', {
          fileName: 'synthetic-suishouji.xlsx',
          contentBase64: sampleBuf.toString('base64'),
        });
        assert.equal(importRes.status, 200);
        assert.equal(importRes.data.totalImported, SUISHOUJI_SAMPLE_EXPECTED.totalImported);
        assert.equal(importRes.data.skippedCount, 0);

        const dupImportRes = await apiJson<ImportSummary>(baseUrl, 'POST', '/api/imports/suishouji', {
          fileName: 'synthetic-suishouji.xlsx',
          contentBase64: sampleBuf.toString('base64'),
        });
        assert.equal(dupImportRes.status, 200);
        assert.equal(dupImportRes.data.totalImported, 0);
        assert.equal(dupImportRes.data.skippedCount, SUISHOUJI_SAMPLE_EXPECTED.totalImported);

        const badBase64 = await apiJson<{ error: { code: string } }>(
          baseUrl,
          'POST',
          '/api/imports/suishouji',
          { fileName: 'bad.xlsx', contentBase64: '!!!not-base64!!!' },
        );
        assert.equal(badBase64.status, 400);

        const hugePayload = 'A'.repeat(16 * 1024 * 1024);
        const hugeRes = await apiJson<{ error: { code: string } }>(
          baseUrl,
          'POST',
          '/api/imports/suishouji',
          { fileName: 'huge.xlsx', contentBase64: hugePayload },
        );
        assert.equal(hugeRes.status, 413);
        assert.equal(hugeRes.data.error.code, 'PAYLOAD_TOO_LARGE');

        // 6. Export CSV & XLSX parity (with filter & ignoring pagination limit/offset)
        const filteredQuery = 'type=expense&currency=CNY&limit=1&offset=2';
        const filteredList = await apiJson<TransactionPage>(
          baseUrl,
          'GET',
          '/api/transactions?type=expense&currency=CNY',
        );
        assert.equal(filteredList.status, 200);

        const csvRes = await fetch(`${baseUrl}/api/export/csv?${filteredQuery}`);
        assert.equal(csvRes.status, 200);
        const csvBytes = Buffer.from(await csvRes.arrayBuffer());
        assert.ok(
          csvBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])),
          'CSV HTTP response must begin with UTF-8 BOM bytes',
        );
        const csvText = csvBytes.subarray(3).toString('utf8');
        const csvLines = csvText.trim().split(/\r?\n/);
        assert.equal(csvLines[0], EXPORT_HEADERS.join(','));
        assert.equal(csvLines.length - 1, filteredList.data.totalCount);

        const xlsxRes = await fetch(`${baseUrl}/api/export/xlsx?${filteredQuery}`);
        assert.equal(xlsxRes.status, 200);
        const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(xlsxBuf as unknown as Parameters<typeof wb.xlsx.load>[0]);
        const sheet = wb.getWorksheet(EXPORT_SHEET_NAME);
        assert.ok(sheet);
        assert.equal(sheet.rowCount - 1, filteredList.data.totalCount);

        let exportedSum = 0;
        for (let r = 2; r <= sheet.rowCount; r += 1) {
          exportedSum += parseAmountToCents(String(sheet.getRow(r).getCell(9).value ?? '0'));
        }
        const storedSum = filteredList.data.items.reduce((s, t) => s + t.amountCents, 0);
        assert.equal(exportedSum, storedSum);
      } finally {
        await app.close();
      }
    });
  });

  it('supports AI screenshot queue isolation, restart durability, category creation, correction memory override, FK-safe deletion, and LLM settings', async () => {
    await withTempDir(async (tempDir) => {
      const dbPath = path.join(tempDir, 'ai-flow.db');
      const transport = new MockLlmVisionTransport();

      const app1 = createApp({ dbPath, port: 0, llmTransport: transport });
      const started1 = await app1.start();

      let walletId = '';
      let item1Id = '';
      let item2Id = '';
      let item3Id = '';
      let dailyCatId = '';
      let internetCatId = '';
      let snackCatId = '';

      try {
        const walletRes = await apiJson<AccountWithBalance>(started1.baseUrl, 'POST', '/api/accounts', {
          name: '支付宝',
          kind: 'ewallet',
          currency: 'CNY',
          initialBalanceCents: 500000,
        });
        assert.equal(walletRes.status, 201);
        walletId = walletRes.data.id;

        const catsRes = await apiJson<Category[]>(started1.baseUrl, 'GET', '/api/categories');
        const dailyCat = catsRes.data.find((c) => c.name === '日常用品');
        const internetCat = catsRes.data.find((c) => c.name === '上网费');
        const snackCat = catsRes.data.find((c) => c.name === '水果零食');
        assert.ok(dailyCat && internetCat && snackCat);
        dailyCatId = dailyCat.id;
        internetCatId = internetCat.id;
        snackCatId = snackCat.id;

        // LLM settings save, masking, preserving key, clearing
        const putLlm1 = await apiJson<LlmSettingsPublic>(started1.baseUrl, 'PUT', '/api/settings/llm', {
          apiBaseUrl: 'https://api.example.invalid/v1',
          apiKey: 'sk-api-secret-9876543210',
          model: 'gpt-4o-mini',
          timeoutMs: 20000,
        });
        assert.equal(putLlm1.status, 200);
        assert.equal(putLlm1.data.hasApiKey, true);
        assert.equal(putLlm1.data.apiKeyMasked, 'sk-a****3210');

        const putLlmPreserve = await apiJson<LlmSettingsPublic>(
          started1.baseUrl,
          'PUT',
          '/api/settings/llm',
          {
            apiBaseUrl: 'https://api.example.invalid/v2',
            apiKey: putLlm1.data.apiKeyMasked,
            model: 'gpt-4o',
          },
        );
        assert.equal(putLlmPreserve.status, 200);
        assert.equal(putLlmPreserve.data.hasApiKey, true);
        assert.equal(putLlmPreserve.data.apiKeyMasked, 'sk-a****3210');

        // Upload screenshot 1 with 3 items: existing, suggestedNewCategory, and recurring empty-merchant
        transport.setHandler(() =>
          JSON.stringify({
            items: [
              {
                occurredAt: '2026-02-10T09:00:00',
                type: 'expense',
                amount: 18.5,
                currency: 'CNY',
                accountHint: '支付宝',
                parentCategory: '食品酒水',
                childCategory: '水果零食',
                merchant: '合成便利屋',
                note: '纸巾',
                rawText: '合成便利屋 18.50',
              },
              {
                occurredAt: '2026-02-10T11:00:00',
                type: 'expense',
                amount: 99.0,
                currency: 'CNY',
                accountHint: '支付宝',
                parentCategory: '',
                childCategory: '',
                suggestedNewCategory: {
                  parentName: '宠物护理',
                  childName: '宠物洗护',
                  type: 'expense',
                },
                merchant: '合成萌宠店',
                note: '洗澡',
                rawText: '合成萌宠店 99.00',
              },
              {
                occurredAt: '2026-02-01T10:00:00',
                type: 'expense',
                amount: 129.0,
                currency: 'CNY',
                accountHint: '支付宝',
                parentCategory: '食品酒水',
                childCategory: '水果零食',
                merchant: '',
                note: '宽带月租',
                rawText: '2026-02-01 10:00:00 CNY 129.00 城市宽带自动扣款',
              },
            ],
          }),
        );

        const rec1 = await apiJson<RecognizeScreenshotResult>(
          started1.baseUrl,
          'POST',
          '/api/imports/screenshot',
          {
            imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
            fileName: 'bill-1.png',
          },
        );
        assert.equal(rec1.status, 201);
        assert.equal(rec1.data.items.length, 3);
        item1Id = rec1.data.items[0]!.id;
        item2Id = rec1.data.items[1]!.id;
        item3Id = rec1.data.items[2]!.id;
        assert.equal(rec1.data.items[1]!.categoryResolution, 'suggested_new_category');

        // Formal ledger & summary MUST stay empty before confirmation
        const preTx = await apiJson<TransactionPage>(started1.baseUrl, 'GET', '/api/transactions');
        assert.equal(preTx.data.totalCount, 0);
        const preSummary = await apiJson<SummaryResult>(started1.baseUrl, 'GET', '/api/summary');
        assert.deepEqual(preSummary.data.totalsByCurrency, {});
      } finally {
        await app1.close();
      }

      // Restart durability: open new app on same dbPath
      const app2 = createApp({ dbPath, port: 0, llmTransport: transport });
      const started2 = await app2.start();
      try {
        const pendingAfterRestart = await apiJson<PendingImportsResult>(
          started2.baseUrl,
          'GET',
          '/api/imports/pending?status=pending',
        );
        assert.equal(pendingAfterRestart.status, 200);
        assert.equal(pendingAfterRestart.data.items.length, 3);

        // Edit item 1 -> 日常用品 and confirm -> creates exact_merchant rule
        const patch1 = await apiJson(started2.baseUrl, 'PATCH', `/api/imports/pending/${item1Id}`, {
          categoryId: dailyCatId,
        });
        assert.equal(patch1.status, 200);
        const conf1 = await apiJson<ConfirmPendingItemResult>(
          started2.baseUrl,
          'POST',
          `/api/imports/pending/${item1Id}/confirm`,
          { rememberRule: true },
        );
        assert.equal(conf1.status, 200);
        assert.equal(conf1.data.updatedRule?.matchType, 'exact_merchant');

        // Confirm item 2 -> creates 宠物护理 > 宠物洗护
        const conf2 = await apiJson<ConfirmPendingItemResult>(
          started2.baseUrl,
          'POST',
          `/api/imports/pending/${item2Id}/confirm`,
          { approveNewCategory: true },
        );
        assert.equal(conf2.status, 200);
        assert.equal(conf2.data.createdCategory?.name, '宠物洗护');
        assert.equal(conf2.data.createdCategory?.source, 'ai_suggested');

        // Edit item 3 -> 上网费 and confirm -> creates feature_signature rule
        const patch3 = await apiJson(started2.baseUrl, 'PATCH', `/api/imports/pending/${item3Id}`, {
          categoryId: internetCatId,
        });
        assert.equal(patch3.status, 200);
        const conf3 = await apiJson<ConfirmPendingItemResult>(
          started2.baseUrl,
          'POST',
          `/api/imports/pending/${item3Id}/confirm`,
          {},
        );
        assert.equal(conf3.status, 200);
        assert.equal(conf3.data.updatedRule?.matchType, 'feature_signature');

        // Verify formal transactions and summary now include all 3 (1850 + 9900 + 12900 = 24650)
        const postSummary = await apiJson<SummaryResult>(started2.baseUrl, 'GET', '/api/summary');
        assert.equal(postSummary.data.totalsByCurrency.CNY?.expenseCents, 24650);

        // Upload screenshot 2 where LLM guesses 水果零食 again for same merchant AND recurring bill (diff date & amount)
        transport.setHandler(() =>
          JSON.stringify({
            items: [
              {
                occurredAt: '2026-03-01T10:00:00',
                type: 'expense',
                amount: 32.0,
                currency: 'CNY',
                accountHint: '支付宝',
                parentCategory: '食品酒水',
                childCategory: '水果零食',
                merchant: '合成便利屋',
                note: '牙刷',
                rawText: '合成便利屋 32.00',
              },
              {
                occurredAt: '2026-03-01T11:20:00',
                type: 'expense',
                amount: 139.0,
                currency: 'CNY',
                accountHint: '支付宝',
                parentCategory: '食品酒水',
                childCategory: '水果零食',
                merchant: '',
                note: '宽带月租',
                rawText: '2026-03-01 11:20:00 ¥ 139.00 城市宽带自动扣款',
              },
            ],
          }),
        );

        const rec2 = await apiJson<RecognizeScreenshotResult>(
          started2.baseUrl,
          'POST',
          '/api/imports/screenshot',
          {
            imageBase64DataUrl: SAMPLE_RECURRING_BILL_PNG_DATA_URL,
            fileName: 'bill-2.png',
            defaultAccountId: walletId,
          },
        );
        assert.equal(rec2.status, 201);
        assert.equal(rec2.data.items[0]?.categoryResolution, 'correction_memory');
        assert.equal(rec2.data.items[0]?.categoryId, dailyCatId);
        assert.notEqual(rec2.data.items[0]?.categoryId, snackCatId);
        assert.equal(rec2.data.items[1]?.categoryResolution, 'correction_memory');
        assert.equal(rec2.data.items[1]?.categoryId, internetCatId);

        // Verify rules endpoint & FK-safe deletion of transaction and rule
        const rulesRes = await apiJson<CategoryCorrectionRule[]>(started2.baseUrl, 'GET', '/api/rules');
        assert.equal(rulesRes.status, 200);
        assert.equal(rulesRes.data.length, 2);

        const delTxRes = await fetch(`${started2.baseUrl}/api/transactions/${conf1.data.transaction.id}`, {
          method: 'DELETE',
        });
        assert.equal(delTxRes.status, 204);

        const delRuleRes = await fetch(`${started2.baseUrl}/api/rules/${conf1.data.updatedRule!.id}`, {
          method: 'DELETE',
        });
        assert.equal(delRuleRes.status, 204);

        // Verify CSV/text document import + custom AI prompt preset persistence & deletion
        const savedPresetRes = await apiJson<AiPromptPreset>(
          started2.baseUrl,
          'POST',
          '/api/imports/prompts',
          {
            name: '支付宝CSV规则',
            content: '这个文件是支付宝账单，付款给星辰物业属于居家物业/物业管理',
          },
        );
        assert.equal(savedPresetRes.status, 201);
        assert.equal(savedPresetRes.data.name, '支付宝CSV规则');

        transport.setHandler((req) => {
          assert.equal(req.imageBase64DataUrl, undefined);
          assert.ok(req.userPrompt.includes('付款给星辰物业属于居家物业'));
          return JSON.stringify({
            items: [
              {
                occurredAt: '2026-03-05T10:00:00',
                type: 'expense',
                amount: 210.0,
                currency: 'CNY',
                accountHint: '支付宝',
                parentCategory: '居家物业',
                childCategory: '物业管理',
                merchant: '星辰物业',
                note: '物业费',
                rawText: '2026-03-05,星辰物业,支出,210.00',
              },
            ],
          });
        });

        const docRecRes = await apiJson<RecognizeScreenshotResult>(
          started2.baseUrl,
          'POST',
          '/api/imports/document',
          {
            fileName: 'alipay-march.csv',
            content: '日期,商户,类型,金额\n2026-03-05,星辰物业,支出,210.00',
            defaultAccountId: walletId,
            customPrompt: savedPresetRes.data.content,
          },
        );
        assert.equal(docRecRes.status, 201);
        assert.equal(docRecRes.data.items.length, 1);
        assert.equal(docRecRes.data.items[0]?.amountCents, 21000);

        const promptsListRes = await apiJson<AiPromptPreset[]>(
          started2.baseUrl,
          'GET',
          '/api/imports/prompts',
        );
        assert.equal(promptsListRes.status, 200);
        const usedPreset = promptsListRes.data.find((p) => p.id === savedPresetRes.data.id);
        assert.equal(usedPreset?.useCount, 1);

        const delPresetRes = await fetch(
          `${started2.baseUrl}/api/imports/prompts/${savedPresetRes.data.id}`,
          { method: 'DELETE' },
        );
        assert.equal(delPresetRes.status, 204);

        // Verify POST /api/settings/llm/test works with configured API key
        transport.setHandler(() => 'OK');
        const testLlmRes = await apiJson<TestLlmConnectionResult>(
          started2.baseUrl,
          'POST',
          '/api/settings/llm/test',
          {},
        );
        assert.equal(testLlmRes.status, 200);
        assert.equal(testLlmRes.data.ok, true);
        assert.equal(testLlmRes.data.model, 'gpt-4o');
        assert.equal(testLlmRes.data.replyPreview, 'OK');

        // Verify OpenRouter provider routing settings persist via PUT / GET /api/settings/llm
        const orPutRes = await apiJson<LlmSettingsPublic>(
          started2.baseUrl,
          'PUT',
          '/api/settings/llm',
          {
            apiBaseUrl: 'https://openrouter.ai/api/v1',
            model: 'deepseek/deepseek-r1',
            timeoutMs: 90000,
            openRouterProviderOnly: ['relace/prime'],
            openRouterAllowFallbacks: false,
          },
        );
        assert.equal(orPutRes.status, 200);
        assert.deepEqual(orPutRes.data.openRouterProviderOnly, ['relace/prime']);
        assert.equal(orPutRes.data.openRouterAllowFallbacks, false);

        transport.setHandler((req) => {
          assert.deepEqual(req.openRouterProvider, {
            only: ['relace/prime'],
            allowFallbacks: false,
          });
          return 'OK';
        });
        const orTestRes = await apiJson<TestLlmConnectionResult>(
          started2.baseUrl,
          'POST',
          '/api/settings/llm/test',
          {},
        );
        assert.equal(orTestRes.status, 200);
        assert.equal(orTestRes.data.ok, true);

        // Verify local snapshot backup API + download + delete
        const putBackupRes = await apiJson<BackupSettingsPublic>(
          started2.baseUrl,
          'PUT',
          '/api/settings/backup',
          {
            autoUploadGdrive: false,
            gdriveFolderId: 'https://drive.google.com/drive/folders/testFolderId123',
          },
        );
        assert.equal(putBackupRes.status, 200);
        assert.equal(putBackupRes.data.gdriveFolderId, 'testFolderId123');

        const snapRes = await apiJson<CreateBackupResult>(
          started2.baseUrl,
          'POST',
          '/api/backups/snapshot',
          {},
        );
        assert.equal(snapRes.status, 201);
        assert.equal(snapRes.data.backup.gdriveStatus, 'local_only');
        assert.ok(snapRes.data.backup.sizeBytes > 0);

        const downloadRes = await fetch(`${started2.baseUrl}${snapRes.data.downloadUrl}`);
        assert.equal(downloadRes.status, 200);
        const snapBytes = Buffer.from(await downloadRes.arrayBuffer());
        assert.equal(snapBytes.subarray(0, 15).toString('utf8'), 'SQLite format 3');

        const listBackupsRes = await apiJson<BackupRecord[]>(started2.baseUrl, 'GET', '/api/backups');
        assert.equal(listBackupsRes.status, 200);
        assert.equal(listBackupsRes.data.length, 1);

        const delBackupRes = await fetch(
          `${started2.baseUrl}/api/backups/${snapRes.data.backup.id}`,
          { method: 'DELETE' },
        );
        assert.equal(delBackupRes.status, 204);
      } finally {
        await app2.close();
      }
    });
  });

  it('returns 400 LLM_NOT_CONFIGURED when requireLlmConfig is active and settings are missing', async () => {
    const app = createApp({ dbPath: ':memory:', port: 0 });
    const { baseUrl } = await app.start();
    try {
      const res = await apiJson<{ error: { code: string } }>(
        baseUrl,
        'POST',
        '/api/imports/screenshot',
        { imageBase64DataUrl: SAMPLE_PET_BILL_PNG_DATA_URL },
      );
      assert.equal(res.status, 400);
      assert.equal(res.data.error.code, 'LLM_NOT_CONFIGURED');

      const testRes = await apiJson<{ error: { code: string } }>(
        baseUrl,
        'POST',
        '/api/settings/llm/test',
        {},
      );
      assert.equal(testRes.status, 400);
      assert.equal(testRes.data.error.code, 'LLM_NOT_CONFIGURED');
    } finally {
      await app.close();
    }
  });
});
