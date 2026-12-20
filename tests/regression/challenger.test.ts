import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import ExcelJS from 'exceljs';
import { parseAmountToCents } from '../../src/core/index.ts';
import type {
  AccountWithBalance,
  Category,
  CategoryCorrectionRule,
  ConfirmPendingBatchResult,
  ConfirmPendingItemResult,
  ImportSummary,
  LlmSettingsPublic,
  PendingImportItem,
  RecognizeScreenshotResult,
  Transaction,
  TransactionPage,
} from '../../src/core/index.ts';
import { createApp } from '../../src/server/app.ts';
import { SAMPLE_COFFEE_BILL_PNG_DATA_URL } from '../fixtures/billScreenshots.ts';
import { MockLlmVisionTransport } from '../fixtures/inMemoryUow.ts';

async function withTempDir(fn: (tempDir: string) => Promise<void>): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearflow-regression-'));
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
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: rawBody });
  const text = await res.text();
  return { status: res.status, data: (text ? JSON.parse(text) : undefined) as T };
}

function rawHttpGet(port: number, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'GET', path: rawPath },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function parseCsvRows(csvText: string): string[][] {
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

describe('Challenger regression suite: boundaries, quoting, traversal, and concurrency', () => {
  it('enforces IEEE-754 cent boundaries, zero/negative rejections, self-transfer, and cross-currency rules via HTTP', async () => {
    assert.equal(parseAmountToCents(0.01), 1);
    assert.equal(parseAmountToCents(0.1 + 0.2), 30);
    assert.equal(parseAmountToCents(99999999.99), 9999999999);
    assert.equal(parseAmountToCents(-14893.62), -1489362);
    assert.equal(parseAmountToCents('-14893.62'), -1489362);

    const app = createApp({ dbPath: ':memory:', port: 0, llmTransport: new MockLlmVisionTransport() });
    const { baseUrl } = await app.start();

    try {
      const cny1 = (
        await apiJson<AccountWithBalance>(baseUrl, 'POST', '/api/accounts', {
          name: '回归CNY卡1',
          kind: 'debit_card',
          currency: 'CNY',
          initialBalanceCents: 0,
        })
      ).data;
      const cny2 = (
        await apiJson<AccountWithBalance>(baseUrl, 'POST', '/api/accounts', {
          name: '回归CNY卡2',
          kind: 'ewallet',
          currency: 'CNY',
          initialBalanceCents: 0,
        })
      ).data;
      const hkd1 = (
        await apiJson<AccountWithBalance>(baseUrl, 'POST', '/api/accounts', {
          name: '回归HKD卡1',
          kind: 'debit_card',
          currency: 'HKD',
          initialBalanceCents: 0,
        })
      ).data;
      const cats = (await apiJson<Category[]>(baseUrl, 'GET', '/api/categories')).data;
      const expCat = cats.find((c) => c.type === 'expense' && c.parentId !== null)!;
      const incCat = cats.find((c) => c.type === 'income' && c.parentId !== null)!;

      for (const txType of ['expense', 'income', 'transfer'] as const) {
        for (const badAmt of [0, -1, 10.5]) {
          const res = await apiJson(baseUrl, 'POST', '/api/transactions', {
            type: txType,
            occurredAt: '2026-02-01T12:00:00',
            amountCents: badAmt,
            sourceAccountId: cny1.id,
            targetAccountId: txType === 'transfer' ? cny2.id : null,
          });
          assert.equal(res.status, 400);
        }
      }

      for (const adjType of ['balance_adjustment', 'liability_adjustment'] as const) {
        const res = await apiJson(baseUrl, 'POST', '/api/transactions', {
          type: adjType,
          occurredAt: '2026-02-01T12:00:00',
          amountCents: 0,
          sourceAccountId: cny1.id,
        });
        assert.equal(res.status, 400);
      }

      const selfTransfer = await apiJson(baseUrl, 'POST', '/api/transactions', {
        type: 'transfer',
        occurredAt: '2026-02-01T12:00:00',
        amountCents: 100,
        sourceAccountId: cny1.id,
        targetAccountId: cny1.id,
      });
      assert.equal(selfTransfer.status, 400);

      const crossCurrency = await apiJson<{ error: { code: string } }>(
        baseUrl,
        'POST',
        '/api/transactions',
        {
          type: 'transfer',
          occurredAt: '2026-02-01T12:00:00',
          amountCents: 100,
          sourceAccountId: cny1.id,
          targetAccountId: hkd1.id,
        },
      );
      assert.equal(crossCurrency.status, 400);
      assert.equal(crossCurrency.data.error.code, 'CURRENCY_MISMATCH');

      // PATCH expense -> transfer enforces categoryId clearing on merged state
      const createdExp = (
        await apiJson<Transaction>(baseUrl, 'POST', '/api/transactions', {
          type: 'expense',
          occurredAt: '2026-02-01T12:00:00',
          amountCents: 2500,
          sourceAccountId: cny1.id,
          categoryId: expCat.id,
          merchant: '类型切换商户',
        })
      ).data;

      const patchWithoutClear = await apiJson(
        baseUrl,
        'PATCH',
        `/api/transactions/${createdExp.id}`,
        { type: 'transfer', targetAccountId: cny2.id },
      );
      assert.equal(patchWithoutClear.status, 400);

      const patchWithClear = await apiJson<Transaction>(
        baseUrl,
        'PATCH',
        `/api/transactions/${createdExp.id}`,
        { type: 'transfer', targetAccountId: cny2.id, categoryId: null },
      );
      assert.equal(patchWithClear.status, 200);
      assert.equal(patchWithClear.data.type, 'transfer');
      assert.equal(patchWithClear.data.categoryId, null);
      assert.equal(patchWithClear.data.transferKind, 'standard');

      // Large safe amount & negative adjustment
      const largeInc = await apiJson<Transaction>(baseUrl, 'POST', '/api/transactions', {
        type: 'income',
        occurredAt: '2026-02-02T10:00:00',
        amountCents: 9999999999,
        sourceAccountId: cny1.id,
        categoryId: incCat.id,
      });
      assert.equal(largeInc.status, 201);

      const negAdj = await apiJson<Transaction>(baseUrl, 'POST', '/api/transactions', {
        type: 'balance_adjustment',
        occurredAt: '2026-02-02T11:00:00',
        amountCents: -1489362,
        sourceAccountId: cny1.id,
      });
      assert.equal(negAdj.status, 201);
    } finally {
      await app.close();
    }
  });

  it('preserves commas, quotes, newlines, and formula-like text across CSV BOM bytes and XLSX round-trip', async () => {
    const app = createApp({ dbPath: ':memory:', port: 0, llmTransport: new MockLlmVisionTransport() });
    const { baseUrl } = await app.start();

    try {
      const acc = (
        await apiJson<AccountWithBalance>(baseUrl, 'POST', '/api/accounts', {
          name: '导出边界账户',
          kind: 'debit_card',
          currency: 'CNY',
        })
      ).data;
      const cats = (await apiJson<Category[]>(baseUrl, 'GET', '/api/categories')).data;
      const expCat = cats.find((c) => c.type === 'expense' && c.parentId !== null)!;

      const tx1 = (
        await apiJson<Transaction>(baseUrl, 'POST', '/api/transactions', {
          type: 'expense',
          occurredAt: '2026-02-05T09:00:00',
          amountCents: 1234,
          sourceAccountId: acc.id,
          categoryId: expCat.id,
          merchant: '=SUM(A1:A2)',
          note: '第一行\n第二行, "引号"',
        })
      ).data;
      const tx2 = (
        await apiJson<Transaction>(baseUrl, 'POST', '/api/transactions', {
          type: 'balance_adjustment',
          occurredAt: '2026-02-05T10:00:00',
          amountCents: -1489362,
          sourceAccountId: acc.id,
          merchant: '+cmd|calc',
          note: 'a\r\nb,"c"',
        })
      ).data;

      // Verify raw UTF-8 BOM bytes (fetch.text() strips BOM per WHATWG Fetch spec)
      const csvRes = await fetch(`${baseUrl}/api/export/csv`);
      assert.equal(csvRes.status, 200);
      const csvBuf = Buffer.from(await csvRes.arrayBuffer());
      assert.equal(csvBuf[0], 0xef);
      assert.equal(csvBuf[1], 0xbb);
      assert.equal(csvBuf[2], 0xbf);

      const parsedRows = parseCsvRows(csvBuf.toString('utf8')).slice(1);
      assert.equal(parsedRows.length, 2);
      const r1 = parsedRows.find((r) => r[0] === tx1.id)!;
      assert.equal(r1[8], '12.34');
      assert.equal(r1[9], '=SUM(A1:A2)');
      assert.equal(r1[10], '第一行\n第二行, "引号"');

      const r2 = parsedRows.find((r) => r[0] === tx2.id)!;
      assert.equal(r2[8], '-14893.62');
      assert.equal(r2[9], '+cmd|calc');
      assert.equal(r2[10], 'a\r\nb,"c"');

      // Export XLSX and round-trip into a fresh app DB
      const xlsxRes = await fetch(`${baseUrl}/api/export/xlsx`);
      assert.equal(xlsxRes.status, 200);
      const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());

      const app2 = createApp({ dbPath: ':memory:', port: 0 });
      const started2 = await app2.start();
      try {
        const rtImport = await apiJson<ImportSummary>(
          started2.baseUrl,
          'POST',
          '/api/imports/suishouji',
          { fileName: 'roundtrip.xlsx', contentBase64: xlsxBuf.toString('base64') },
        );
        assert.equal(rtImport.status, 200);
        assert.equal(rtImport.data.totalImported, 2);
        assert.equal(rtImport.data.byType.expense.sumCents, 1234);
        assert.equal(rtImport.data.byType.balance_adjustment.sumCents, -1489362);
      } finally {
        await app2.close();
      }
    } finally {
      await app.close();
    }
  });

  it('rejects malformed/unsupported/oversized imports, rolls back atomically on mid-sheet failure, and blocks static path traversal', async () => {
    await withTempDir(async (tempDir) => {
      const staticParent = path.join(tempDir, 'root');
      const staticWeb = path.join(staticParent, 'web');
      fs.mkdirSync(staticWeb, { recursive: true });
      fs.writeFileSync(path.join(staticWeb, 'index.html'), '<html><body>ClearFlow</body></html>');
      fs.writeFileSync(path.join(staticParent, 'secret.txt'), 'SENSITIVE_SECRET_DATA');

      const app = createApp({
        dbPath: path.join(tempDir, 'reg.db'),
        port: 0,
        staticDir: staticWeb,
        llmTransport: new MockLlmVisionTransport(),
      });
      const { baseUrl, port } = await app.start();

      try {
        // Malformed base64 & non-zip payload
        const badB64 = await apiJson(baseUrl, 'POST', '/api/imports/suishouji', {
          fileName: 'bad.xlsx',
          contentBase64: '!!!not-base64!!!',
        });
        assert.equal(badB64.status, 400);

        const badZip = await apiJson(baseUrl, 'POST', '/api/imports/suishouji', {
          fileName: 'notzip.xlsx',
          contentBase64: Buffer.from('not a zip archive').toString('base64'),
        });
        assert.equal(badZip.status, 400);

        // Atomic rollback on invalid row 2 after valid row 1
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('支出');
        ws.addRow(['日期', '一级分类', '二级分类', '支出账户', '账户币种', '金额']);
        ws.addRow(['2026-02-01 10:00:00', '食品酒水', '水果零食', '回滚测试卡', 'CNY', 18.0]);
        ws.addRow(['2026-02-30 10:00:00', '食品酒水', '水果零食', '回滚测试卡', 'CNY', 20.0]);
        const wbBuf = Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);

        const failRes = await apiJson(baseUrl, 'POST', '/api/imports/suishouji', {
          fileName: 'atomic.xlsx',
          contentBase64: wbBuf.toString('base64'),
        });
        assert.equal(failRes.status, 400);

        const txs = (await apiJson<TransactionPage>(baseUrl, 'GET', '/api/transactions')).data;
        assert.equal(txs.totalCount, 0);
        const accs = (await apiJson<AccountWithBalance[]>(baseUrl, 'GET', '/api/accounts')).data;
        assert.equal(accs.length, 0);

        // Oversized payload -> 413
        const bigRes = await apiJson(baseUrl, 'POST', '/api/imports/suishouji', {
          fileName: 'huge.xlsx',
          contentBase64: 'A'.repeat(16 * 1024 * 1024),
        });
        assert.equal(bigRes.status, 413);

        // Raw path traversal checks (bypassing fetch client-side normalization)
        for (const travPath of [
          '/../../package.json',
          '/../secret.txt',
          '/%2e%2e/secret.txt',
          '/..%2fsecret.txt',
          '/..%5csecret.txt',
          '/..\\secret.txt',
          '/C:/Windows/win.ini',
        ]) {
          const resp = await rawHttpGet(port, travPath);
          assert.ok(!resp.body.includes('SENSITIVE_SECRET_DATA'), `Leaked secret on ${travPath}`);
          assert.ok(!resp.body.includes('"clearflow"'), `Leaked package.json on ${travPath}`);
          assert.ok(resp.status === 403 || resp.status === 400 || resp.body.includes('ClearFlow'));
        }
      } finally {
        await app.close();
      }
    });
  });

  it('deduplicates suggestedNewCategory in batch confirm, enforces idempotent concurrent confirm, and preserves masked LLM API key', async () => {
    const transport = new MockLlmVisionTransport();
    const app = createApp({ dbPath: ':memory:', port: 0, llmTransport: transport });
    const { baseUrl } = await app.start();

    try {
      await apiJson(baseUrl, 'POST', '/api/accounts', {
        name: '并发测试卡',
        kind: 'ewallet',
        currency: 'CNY',
      });

      // Masked LLM key preservation
      const saved = (
        await apiJson<LlmSettingsPublic>(baseUrl, 'PUT', '/api/settings/llm', {
          apiBaseUrl: 'https://api.example.invalid/v1',
          apiKey: 'sk-regression-secret-5678',
          model: 'gpt-4o-mini',
        })
      ).data;
      assert.equal(saved.apiKeyMasked, 'sk-r****5678');

      const preserved = (
        await apiJson<LlmSettingsPublic>(baseUrl, 'PUT', '/api/settings/llm', {
          apiBaseUrl: 'https://api.example.invalid/v2',
          apiKey: saved.apiKeyMasked,
          model: 'gpt-4o',
        })
      ).data;
      assert.equal(preserved.hasApiKey, true);
      assert.equal(app.uow.llmSettings.get()?.apiKey, 'sk-regression-secret-5678');

      // Duplicate suggestedNewCategory in same batch
      transport.setHandler(() =>
        JSON.stringify({
          items: [
            {
              occurredAt: '2026-02-10T10:00:00',
              type: 'expense',
              amount: 35,
              currency: 'CNY',
              accountHint: '并发测试卡',
              suggestedNewCategory: { parentName: '户外运动', childName: '露营装备', type: 'expense' },
              merchant: '户外店A',
            },
            {
              occurredAt: '2026-02-10T11:00:00',
              type: 'expense',
              amount: 65,
              currency: 'CNY',
              accountHint: '并发测试卡',
              suggestedNewCategory: { parentName: '户外运动', childName: '露营装备', type: 'expense' },
              merchant: '户外店B',
            },
          ],
        }),
      );

      const batchRec = (
        await apiJson<RecognizeScreenshotResult>(baseUrl, 'POST', '/api/imports/screenshot', {
          imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
        })
      ).data;

      const batchConf = await apiJson<ConfirmPendingBatchResult>(
        baseUrl,
        'POST',
        `/api/imports/batches/${batchRec.batch.id}/confirm`,
        {},
      );
      assert.equal(batchConf.status, 200);
      assert.equal(batchConf.data.confirmedItems.length, 2);
      assert.equal(
        batchConf.data.confirmedItems[0]!.transaction.categoryId,
        batchConf.data.confirmedItems[1]!.transaction.categoryId,
      );
      assert.ok(batchConf.data.confirmedItems[0]!.createdCategory);
      assert.equal(batchConf.data.confirmedItems[1]!.createdCategory, null);

      // Concurrent double-confirm race -> exactly one 200 and one 409
      transport.setHandler(() =>
        JSON.stringify({
          items: [
            {
              occurredAt: '2026-02-12T10:00:00',
              type: 'expense',
              amount: 15,
              currency: 'CNY',
              accountHint: '并发测试卡',
              parentCategory: '食品酒水',
              childCategory: '水果零食',
              merchant: '并发幂等店',
            },
          ],
        }),
      );
      const singleRec = (
        await apiJson<RecognizeScreenshotResult>(baseUrl, 'POST', '/api/imports/screenshot', {
          imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
        })
      ).data;
      const itemId = singleRec.items[0]!.id;

      const [r1, r2] = await Promise.all([
        apiJson<ConfirmPendingItemResult>(baseUrl, 'POST', `/api/imports/pending/${itemId}/confirm`, {}),
        apiJson<ConfirmPendingItemResult>(baseUrl, 'POST', `/api/imports/pending/${itemId}/confirm`, {}),
      ]);
      assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 409]);
    } finally {
      await app.close();
    }
  });

  it('returns 400 VALIDATION_ERROR on missing sourceAccountId, non-string text fields, non-object JSON payloads, and honors per-item itemOptions in batch confirm', async () => {
    const transport = new MockLlmVisionTransport();
    const app = createApp({ dbPath: ':memory:', port: 0, llmTransport: transport });
    const { baseUrl } = await app.start();

    try {
      const acc = (
        await apiJson<AccountWithBalance>(baseUrl, 'POST', '/api/accounts', {
          name: '校验回归账户',
          kind: 'ewallet',
          currency: 'CNY',
        })
      ).data;
      const cats = (await apiJson<Category[]>(baseUrl, 'GET', '/api/categories')).data;
      const expCat = cats.find((c) => c.type === 'expense' && c.parentId !== null)!;

      // 1. Missing sourceAccountId -> 400 VALIDATION_ERROR (never 500)
      for (const badPayload of [
        {},
        { type: 'expense', occurredAt: '2026-01-01T10:00:00', amountCents: 100 },
        { type: 'expense', occurredAt: '2026-01-01T10:00:00', amountCents: 100, sourceAccountId: '   ' },
      ]) {
        const res = await apiJson<{ error: { code: string } }>(
          baseUrl,
          'POST',
          '/api/transactions',
          badPayload,
        );
        assert.equal(res.status, 400);
        assert.equal(res.data.error.code, 'VALIDATION_ERROR');
      }

      // 2. Non-string merchant / note / member on POST & PATCH /api/transactions -> 400 VALIDATION_ERROR
      for (const badField of [
        { merchant: 123 },
        { note: 456 },
        { member: ['bad'] },
      ]) {
        const postRes = await apiJson<{ error: { code: string } }>(
          baseUrl,
          'POST',
          '/api/transactions',
          {
            type: 'expense',
            occurredAt: '2026-01-01T10:00:00',
            amountCents: 100,
            sourceAccountId: acc.id,
            categoryId: expCat.id,
            ...badField,
          },
        );
        assert.equal(postRes.status, 400);
        assert.equal(postRes.data.error.code, 'VALIDATION_ERROR');
      }

      const validTx = (
        await apiJson<Transaction>(baseUrl, 'POST', '/api/transactions', {
          type: 'expense',
          occurredAt: '2026-01-01T10:00:00',
          amountCents: 500,
          sourceAccountId: acc.id,
          categoryId: expCat.id,
          merchant: '合法商户',
        })
      ).data;

      for (const badPatch of [
        { merchant: 123 },
        { note: true },
        { member: { x: 1 } },
      ]) {
        const patchRes = await apiJson<{ error: { code: string } }>(
          baseUrl,
          'PATCH',
          `/api/transactions/${validTx.id}`,
          badPatch,
        );
        assert.equal(patchRes.status, 400);
        assert.equal(patchRes.data.error.code, 'VALIDATION_ERROR');
      }

      // Non-object JSON bodies (null, []) -> 400 VALIDATION_ERROR
      for (const nonObj of ['null', '[]', '"string"']) {
        const rawRes = await fetch(`${baseUrl}/api/transactions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: nonObj,
        });
        assert.equal(rawRes.status, 400);
        const body = (await rawRes.json()) as { error: { code: string } };
        assert.equal(body.error.code, 'VALIDATION_ERROR');
      }

      // Non-string fileName on POST /api/imports/screenshot -> 400 VALIDATION_ERROR & no orphaned batch
      const badFileNameRes = await apiJson<{ error: { code: string } }>(
        baseUrl,
        'POST',
        '/api/imports/screenshot',
        {
          imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
          fileName: 123,
        },
      );
      assert.equal(badFileNameRes.status, 400);
      assert.equal(badFileNameRes.data.error.code, 'VALIDATION_ERROR');

      // Create valid batch to probe PATCH pending & per-item itemOptions in batch confirm
      transport.setHandler(() =>
        JSON.stringify({
          items: [
            {
              occurredAt: '2026-02-15T10:00:00',
              type: 'expense',
              amount: 22.5,
              currency: 'CNY',
              accountHint: '校验回归账户',
              parentCategory: '食品酒水',
              childCategory: '水果零食',
              merchant: '按项记忆店',
            },
            {
              occurredAt: '2026-02-15T11:00:00',
              type: 'expense',
              amount: 88.0,
              currency: 'CNY',
              accountHint: '校验回归账户',
              suggestedNewCategory: {
                parentName: '不应创建父',
                childName: '不应创建子',
                type: 'expense',
              },
              merchant: '拒绝建议分类店',
            },
          ],
        }),
      );

      const rec = (
        await apiJson<RecognizeScreenshotResult>(baseUrl, 'POST', '/api/imports/screenshot', {
          imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
          fileName: 'batch-options.png',
        })
      ).data;
      assert.equal(rec.items.length, 2);
      const item1 = rec.items[0]!;
      const item2 = rec.items[1]!;

      // Non-string merchant / note on PATCH /api/imports/pending/:id -> 400 VALIDATION_ERROR
      for (const badPendingPatch of [{ merchant: 123 }, { note: ['bad'] }]) {
        const res = await apiJson<{ error: { code: string } }>(
          baseUrl,
          'PATCH',
          `/api/imports/pending/${item1.id}`,
          badPendingPatch,
        );
        assert.equal(res.status, 400);
        assert.equal(res.data.error.code, 'VALIDATION_ERROR');
      }

      // Invalid itemOptions shape -> 400 VALIDATION_ERROR
      const badBatchOpts = await apiJson<{ error: { code: string } }>(
        baseUrl,
        'POST',
        `/api/imports/batches/${rec.batch.id}/confirm`,
        { itemOptions: [] },
      );
      assert.equal(badBatchOpts.status, 400);
      assert.equal(badBatchOpts.data.error.code, 'VALIDATION_ERROR');

      // 3. Per-item itemOptions overrides batch defaults
      const batchConf = await apiJson<ConfirmPendingBatchResult>(
        baseUrl,
        'POST',
        `/api/imports/batches/${rec.batch.id}/confirm`,
        {
          rememberRule: false,
          approveNewCategory: true,
          itemOptions: {
            [item1.id]: { rememberRule: true },
            [item2.id]: { approveNewCategory: false },
          },
        },
      );
      assert.equal(batchConf.status, 200);
      assert.equal(batchConf.data.confirmedItems.length, 2);

      const res1 = batchConf.data.confirmedItems.find((c) => c.item.id === item1.id)!;
      const res2 = batchConf.data.confirmedItems.find((c) => c.item.id === item2.id)!;

      assert.ok(res1.updatedRule, 'item1 should create a correction rule via itemOptions.rememberRule=true');
      assert.equal(res1.updatedRule.pattern, '按项记忆店');

      assert.equal(res2.createdCategory, null, 'item2 should NOT create suggested category when itemOptions.approveNewCategory=false');
      assert.equal(res2.transaction.categoryId, null);

      const allRules = (await apiJson<CategoryCorrectionRule[]>(baseUrl, 'GET', '/api/rules')).data;
      assert.equal(allRules.length, 1);

      const allCats = (await apiJson<Category[]>(baseUrl, 'GET', '/api/categories')).data;
      assert.ok(!allCats.some((c) => c.name === '不应创建子'));

      const pendingAfter = (
        await apiJson<{ items: PendingImportItem[] }>(baseUrl, 'GET', '/api/imports/pending?status=pending')
      ).data;
      assert.equal(pendingAfter.items.length, 0);
    } finally {
      await app.close();
    }
  });
});
