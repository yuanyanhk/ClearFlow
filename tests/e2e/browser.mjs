import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../../src/server/app.ts';
import { SAMPLE_COFFEE_BILL_PNG_BUFFER } from '../fixtures/billScreenshots.ts';
import { MockLlmVisionTransport } from '../fixtures/inMemoryUow.ts';
import { buildSuishoujiSampleBuffer } from '../fixtures/suishoujiSample.ts';

const EDGE_PATH = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

async function assertNoHorizontalOverflow(page, label) {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    dims.scrollWidth <= dims.innerWidth,
    `Horizontal overflow detected at ${label}: scrollWidth=${dims.scrollWidth}, innerWidth=${dims.innerWidth}`,
  );
}

function attachErrorCollectors(page, errors) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  page.on('pageerror', (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearflow-e2e-'));
  const dbPath = path.join(tempDir, 'e2e-clearflow.db');
  const pngPath = path.join(tempDir, 'bill-sample.png');
  const csvPath = path.join(tempDir, 'bank-statement.csv');
  const xlsxPath = path.join(tempDir, 'suishouji-sample.xlsx');

  fs.writeFileSync(pngPath, SAMPLE_COFFEE_BILL_PNG_BUFFER);
  fs.writeFileSync(
    csvPath,
    '日期,商户,收支,金额,备注\n2026-02-15 11:00:00,星辰物业,支出,260.00,物业费\n',
    'utf8',
  );
  fs.writeFileSync(xlsxPath, await buildSuishoujiSampleBuffer());

  const mockTransport = new MockLlmVisionTransport((req) => {
    if (!req.imageBase64DataUrl && req.userPrompt === 'Reply with OK.') {
      return 'OK';
    }
    if (!req.imageBase64DataUrl) {
      return JSON.stringify({
        items: [
          {
            occurredAt: '2026-02-15T11:00:00',
            type: 'expense',
            amount: 260.0,
            currency: 'CNY',
            accountHint: '测试支付宝',
            parentCategory: '居家物业',
            childCategory: '物业管理',
            merchant: '星辰物业',
            note: '物业费',
            rawText: '2026-02-15 11:00:00,星辰物业,支出,260.00,物业费',
            confidence: 0.96,
          },
          {
            occurredAt: '2026-02-16T09:00:00',
            type: 'transfer',
            transferKind: 'repayment',
            amount: 120.0,
            currency: 'CNY',
            accountHint: '测试支付宝',
            targetAccountHint: '未知待选卡',
            merchant: '信用卡还款',
            note: '待补全目标账户',
            rawText: '2026-02-16 09:00:00,信用卡还款,转账,120.00',
            confidence: 0.9,
          },
        ],
      });
    }
    return JSON.stringify({
      items: [
        {
          occurredAt: '2026-02-12T09:30:00',
          type: 'expense',
          amount: 32.5,
          currency: 'CNY',
          accountHint: '测试支付宝',
          parentCategory: '食品酒水',
          childCategory: '早午晚餐',
          merchant: '瑞幸测试店',
          note: '生椰拿铁',
          rawText: '瑞幸测试店 32.50',
          confidence: 0.94,
        },
        {
          occurredAt: '2026-02-12T15:00:00',
          type: 'expense',
          amount: 180.0,
          currency: 'CNY',
          accountHint: '测试支付宝',
          parentCategory: '',
          childCategory: '',
          suggestedNewCategory: {
            parentName: '宠物护理',
            childName: '宠物医疗',
            type: 'expense',
          },
          merchant: '合成宠物医院',
          note: '体检',
          rawText: '合成宠物医院 180.00',
          confidence: 0.91,
        },
      ],
    });
  });

  const mockGoogleDriveTransport = {
    async uploadFile(req) {
      return {
        fileId: 'e2e-gdrive-file-1',
        name: req.fileName,
        webViewLink: 'https://drive.google.com/file/d/e2e-gdrive-file-1/view',
      };
    },
    async refreshAccessToken() {
      return { accessToken: 'ya29.e2e-refreshed', expiresInSeconds: 3600 };
    },
    async exchangeAuthCode() {
      return { accessToken: 'ya29.e2e-access', refreshToken: '1//e2e-refresh', expiresInSeconds: 3600 };
    },
  };

  const app = createApp({
    dbPath,
    port: 0,
    llmTransport: mockTransport,
    googleDriveTransport: mockGoogleDriveTransport,
  });

  const { baseUrl } = await app.start();
  let browser;
  const pageErrors = [];

  try {
    browser = await chromium.launch({
      executablePath: EDGE_PATH,
      headless: true,
    });

    // 1. Desktop 1280x800 full interactive E2E flow
    const desktopContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await desktopContext.newPage();
    attachErrorCollectors(page, pageErrors);

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.getByTestId('ledger-view').waitFor({ state: 'visible' });
    await assertNoHorizontalOverflow(page, 'desktop-ledger-initial');

    // Navigate to Settings -> save LLM config & create asset + liability accounts
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('settings-view').waitFor({ state: 'visible' });
    await assertNoHorizontalOverflow(page, 'desktop-settings');

    await page.getByTestId('llm-base-url-input').fill('https://openrouter.ai/api/v1');
    await page.getByTestId('openrouter-provider-panel').waitFor({ state: 'visible' });
    await page.getByTestId('openrouter-provider-only-input').fill('relace/prime');
    const previewJson = await page.getByTestId('openrouter-routing-preview').textContent();
    assert.ok(
      previewJson?.includes('"relace/prime"') &&
        previewJson?.includes('"allow_fallbacks": false') &&
        previewJson?.includes('"effort": "max"'),
      `Expected OpenRouter JSON preview, got "${previewJson}"`,
    );
    await page.getByTestId('llm-model-input').fill('gpt-4o-mini');
    await page.getByTestId('llm-api-key-input').fill('sk-e2e-1234567890abcd');
    await page.getByTestId('save-llm-settings-btn').click();
    await page.getByTestId('llm-settings-saved-notice').waitFor({ state: 'visible' });
    await page.getByTestId('llm-configured-badge').waitFor({ state: 'visible' });

    // Create asset account: 测试支付宝
    await page.getByTestId('new-account-name').fill('测试支付宝');
    await page.getByTestId('new-account-kind').selectOption('ewallet');
    await page.getByTestId('new-account-currency').fill('CNY');
    await page.getByTestId('new-account-initial-balance').fill('1000.00');
    await page.getByTestId('create-account-btn').click();
    await page.locator('.account-item-name', { hasText: '测试支付宝' }).waitFor({ state: 'visible' });

    // Create liability account: 测试信用卡
    await page.getByTestId('new-account-name').fill('测试信用卡');
    await page.getByTestId('new-account-kind').selectOption('credit_card');
    await page.getByTestId('new-account-currency').fill('CNY');
    await page.getByTestId('new-account-initial-balance').fill('0.00');
    await page.getByTestId('create-account-btn').click();
    await page.locator('.account-item-name', { hasText: '测试信用卡' }).waitFor({ state: 'visible' });

    // Navigate to Import & Pending -> test API key, then upload screenshot & recognize
    await page.getByTestId('nav-import').click();
    await page.getByTestId('import-pending-view').waitFor({ state: 'visible' });
    await assertNoHorizontalOverflow(page, 'desktop-import-initial');

    await page.getByTestId('test-llm-api-btn').click();
    await page.getByTestId('llm-test-result').waitFor({ state: 'visible' });
    const llmTestText = await page.getByTestId('llm-test-result').textContent();
    assert.ok(
      llmTestText?.includes('测试通过') && llmTestText?.includes('gpt-4o-mini'),
      `Expected LLM test pass banner, got "${llmTestText}"`,
    );

    await page.getByTestId('screenshot-file-input').setInputFiles(pngPath);
    await page.getByTestId('screenshot-preview').waitFor({ state: 'visible' });
    await page.getByTestId('recognize-screenshot-btn').click();

    await page.getByTestId('screenshot-success').waitFor({ state: 'visible' });
    await page.getByTestId('pending-isolation-banner').waitFor({ state: 'visible' });
    const pendingBadgeText = await page.getByTestId('pending-count-badge').textContent();
    assert.ok(pendingBadgeText?.includes('2'), `Expected pending count 2, got "${pendingBadgeText}"`);

    const newCatBadge = page.locator('[data-testid^="suggested-new-category-badge-"]').first();
    await newCatBadge.waitFor({ state: 'visible' });
    const badgeText = await newCatBadge.textContent();
    assert.ok(badgeText?.includes('宠物护理') && badgeText?.includes('宠物医疗'));

    // Verify Ledger KPIs are strictly unchanged before confirming pending queue
    await page.getByTestId('nav-ledger').click();
    await page.getByTestId('ledger-view').waitFor({ state: 'visible' });
    const preConfirmExpense = await page.getByTestId('kpi-expense').textContent();
    assert.ok(
      preConfirmExpense?.includes('0.00'),
      `Expected 0.00 expense prior to confirmation, got "${preConfirmExpense}"`,
    );

    // Return to Import & Pending -> confirm all pending items
    await page.getByTestId('nav-import').click();
    await page.getByTestId('confirm-all-pending-btn').click();
    await page.getByTestId('pending-empty').waitFor({ state: 'visible' });

    // Test CSV/text document AI import + custom AI rules saving & reuse
    await page.getByTestId('ai-import-mode-document').click();
    await page.getByTestId('document-import-panel').waitFor({ state: 'visible' });
    await page.getByTestId('document-file-input').setInputFiles(csvPath);
    await page.getByTestId('document-text-stats').waitFor({ state: 'visible' });
    const loadedDocText = await page.getByTestId('document-text-input').inputValue();
    assert.ok(loadedDocText.includes('星辰物业'), `Expected CSV text loaded, got "${loadedDocText}"`);

    const customRuleText = '这个文件是关于测试支付宝的，付款给星辰物业属于居家物业/物业管理';
    await page.getByTestId('ai-custom-prompt-input').fill(customRuleText);
    await page.getByTestId('ai-prompt-name-input').fill('测试支付宝CSV规则');
    await page.getByTestId('save-ai-prompt-btn').click();
    await page.getByTestId('ai-prompt-feedback').waitFor({ state: 'visible' });
    await page.getByTestId('ai-prompt-history-list').waitFor({ state: 'visible' });

    // Clear and re-apply saved preset from history
    await page.getByTestId('clear-ai-prompt-btn').click();
    assert.equal(await page.getByTestId('ai-custom-prompt-input').inputValue(), '');
    await page.locator('[data-testid^="use-ai-prompt-"]').first().click();
    assert.equal(await page.getByTestId('ai-custom-prompt-input').inputValue(), customRuleText);

    // Recognize CSV document with custom rule -> appears in pending queue (including 1 transfer missing targetAccountId)
    await page.getByTestId('recognize-document-btn').click();
    await page.getByTestId('screenshot-success').waitFor({ state: 'visible' });
    const docSuccessText = await page.getByTestId('screenshot-success').textContent();
    assert.ok(docSuccessText?.includes('2'), `Expected 2 doc items recognized, got "${docSuccessText}"`);

    // Incomplete transfer is highlighted; clicking confirm-all surfaces friendly Chinese error & filters to incomplete
    await page.getByTestId('pending-incomplete-badge').waitFor({ state: 'visible' });
    await page.getByTestId('confirm-all-pending-btn').click();
    await page.getByTestId('pending-action-error').waitFor({ state: 'visible' });
    const incompleteErrText = await page.getByTestId('pending-action-error').textContent();
    assert.ok(
      incompleteErrText?.includes('转入账户'),
      `Expected friendly missing targetAccountId error, got "${incompleteErrText}"`,
    );

    // Fill missing targetAccountId with 测试信用卡 -> confirm all succeeds cleanly
    const targetSelect = page.locator('[data-testid^="pending-target-account-"]').first();
    const creditOptVal = await targetSelect
      .locator('option', { hasText: '测试信用卡' })
      .getAttribute('value');
    assert.ok(creditOptVal);
    await targetSelect.selectOption(creditOptVal);
    await page.getByTestId('confirm-all-pending-btn').click();
    await page.getByTestId('pending-empty').waitFor({ state: 'visible' });

    // Confirm saved prompt preset usage count incremented
    const historyText = await page.getByTestId('ai-prompt-history-list').textContent();
    assert.ok(historyText?.includes('已用 1 次'), `Expected preset useCount 1, got "${historyText}"`);

    // Upload anonymized Suishouji 5-sheet .xlsx
    await page.getByTestId('suishouji-file-input').setInputFiles(xlsxPath);
    await page.getByTestId('suishouji-import-result').waitFor({ state: 'visible' });
    const suishoujiSummaryText = await page.getByTestId('suishouji-import-result').textContent();
    assert.ok(
      suishoujiSummaryText?.includes('14'),
      `Expected Suishouji import result to include 14 rows, got "${suishoujiSummaryText}"`,
    );
    await assertNoHorizontalOverflow(page, 'desktop-import-after');

    // Back to Ledger -> verify KPIs updated & test Quick Add repayment transfer + filters + exports
    await page.getByTestId('nav-ledger').click();
    await page.getByTestId('ledger-view').waitFor({ state: 'visible' });

    const transferBadgeText = await page.getByTestId('kpi-transfer-badge').textContent();
    assert.ok(transferBadgeText?.includes('不计入收支'));

    const postExpenseText = await page.getByTestId('kpi-expense').textContent();
    assert.ok(!postExpenseText?.includes('¥0.00'), `Expected non-zero expense KPI, got "${postExpenseText}"`);

    // Verify time-range preset selector on Ledger KPIs (当月 / 过去三个月 / 今年 / 全部)
    await page.getByTestId('summary-time-range-bar').waitFor({ state: 'visible' });
    await page.getByTestId('time-range-this_month').click();
    const thisMonthStart = await page.getByTestId('filter-start-date').inputValue();
    const thisMonthEnd = await page.getByTestId('filter-end-date').inputValue();
    assert.ok(/^\d{4}-\d{2}-01$/.test(thisMonthStart), `Expected month start date, got "${thisMonthStart}"`);
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(thisMonthEnd), `Expected month end date, got "${thisMonthEnd}"`);
    const thisMonthCaption = await page.getByTestId('summary-time-range-caption').textContent();
    assert.ok(thisMonthCaption?.includes('当月'), `Expected 当月 caption, got "${thisMonthCaption}"`);

    await page.getByTestId('time-range-last_3_months').click();
    const last3Caption = await page.getByTestId('summary-time-range-caption').textContent();
    assert.ok(last3Caption?.includes('过去三个月'), `Expected 过去三个月 caption, got "${last3Caption}"`);

    await page.getByTestId('time-range-this_year').click();
    const thisYearCaption = await page.getByTestId('summary-time-range-caption').textContent();
    assert.ok(thisYearCaption?.includes('今年'), `Expected 今年 caption, got "${thisYearCaption}"`);

    await page.getByTestId('time-range-all').click();
    assert.equal(await page.getByTestId('filter-start-date').inputValue(), '');
    assert.equal(await page.getByTestId('filter-end-date').inputValue(), '');

    // Quick Add repayment transfer: 测试支付宝 -> 测试信用卡 (100.00)
    await page.getByTestId('open-quick-add-btn').click();
    await page.getByTestId('quick-add-form').waitFor({ state: 'visible' });
    await page.getByTestId('quick-add-type-transfer').click();
    await page.getByTestId('quick-add-amount').fill('100.00');
    const sourceVal = await page
      .locator('[data-testid="quick-add-source-account"] option', { hasText: '测试支付宝' })
      .getAttribute('value');
    const targetVal = await page
      .locator('[data-testid="quick-add-target-account"] option', { hasText: '测试信用卡' })
      .getAttribute('value');
    assert.ok(sourceVal && targetVal);
    await page.getByTestId('quick-add-source-account').selectOption(sourceVal);
    await page.getByTestId('quick-add-target-account').selectOption(targetVal);
    await page.getByTestId('quick-add-note').fill('E2E信用卡还款');
    await page.getByTestId('quick-add-submit-btn').click();
    await page.getByTestId('quick-add-form').waitFor({ state: 'hidden' });

    // Filter by type=transfer and verify export URLs & per-row account balance display
    await page.getByTestId('filter-type').selectOption('transfer');
    await page.locator('[data-testid="transactions-table"] tbody tr').first().waitFor({ state: 'visible' });
    const firstTransferBalance = await page
      .locator('[data-testid^="tx-balance-"]')
      .first()
      .textContent();
    assert.ok(
      firstTransferBalance?.includes('出') && firstTransferBalance?.includes('入'),
      `Expected transfer row balance cell to show source & target post-balances, got "${firstTransferBalance}"`,
    );
    await assertNoHorizontalOverflow(page, 'desktop-ledger-filtered');

    const xlsxHref = await page.getByTestId('export-xlsx-btn').getAttribute('href');
    const csvHref = await page.getByTestId('export-csv-btn').getAttribute('href');
    assert.ok(xlsxHref && csvHref);

    const xlsxResp = await page.request.get(`${baseUrl}${xlsxHref}`);
    assert.equal(xlsxResp.status(), 200);
    assert.ok((await xlsxResp.body()).byteLength > 500);

    const csvResp = await page.request.get(`${baseUrl}${csvHref}`);
    assert.equal(csvResp.status(), 200);
    const csvBytes = Buffer.from(await csvResp.body());
    assert.deepEqual([csvBytes[0], csvBytes[1], csvBytes[2]], [0xef, 0xbb, 0xbf]);
    const csvBody = csvBytes.toString('utf8');
    assert.ok(csvBody.startsWith('\uFEFF'));
    assert.ok(csvBody.includes('E2E信用卡还款'));

    // Click account card in Settings -> jump to account-scoped Ledger with time-range stats
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('settings-view').waitFor({ state: 'visible' });

    // Record pre-adjustment KPIs via API to prove balance adjustments do not change income/expense/transfer
    const summaryBeforeAdjust = await (await page.request.get(`${baseUrl}/api/summary`)).json();

    // Test "余额调整" button on 测试支付宝 card (must not trigger card navigation)
    const alipayCard = page.locator('[data-testid^="account-card-"]', { hasText: '测试支付宝' });
    await alipayCard.locator('[data-testid^="adjust-balance-account-"]').click();
    await page.getByTestId('balance-adjust-modal').waitFor({ state: 'visible' });
    await page.getByTestId('balance-adjust-initial-input').fill('2500.00');
    await page.getByTestId('balance-adjust-submit-btn').click();
    await page.getByTestId('balance-adjust-modal').waitFor({ state: 'hidden' });
    await page.getByTestId('account-notice').waitFor({ state: 'visible' });
    const noticeAfterInitial = await page.getByTestId('account-notice').textContent();
    assert.ok(
      noticeAfterInitial?.includes('2,500.00') && noticeAfterInitial?.includes('不计入任何收支统计'),
      `Expected initial balance notice, got "${noticeAfterInitial}"`,
    );

    // Also test "记一笔余额调整" mode from header button
    await page.getByTestId('open-balance-adjust-btn').click();
    await page.getByTestId('balance-adjust-modal').waitFor({ state: 'visible' });
    const alipayOptVal = await page
      .locator('[data-testid="balance-adjust-account"] option', { hasText: '测试支付宝' })
      .getAttribute('value');
    assert.ok(alipayOptVal);
    await page.getByTestId('balance-adjust-account').selectOption(alipayOptVal);
    await page.getByTestId('balance-adjust-mode-tx').click();
    await page.getByTestId('balance-adjust-delta-input').fill('50.00');
    await page.getByTestId('balance-adjust-note').fill('E2E初始核对');
    await page.getByTestId('balance-adjust-submit-btn').click();
    await page.getByTestId('balance-adjust-modal').waitFor({ state: 'hidden' });

    const summaryAfterAdjust = await (await page.request.get(`${baseUrl}/api/summary`)).json();
    assert.equal(
      summaryAfterAdjust.totalsByCurrency.CNY.incomeCents,
      summaryBeforeAdjust.totalsByCurrency.CNY.incomeCents,
    );
    assert.equal(
      summaryAfterAdjust.totalsByCurrency.CNY.expenseCents,
      summaryBeforeAdjust.totalsByCurrency.CNY.expenseCents,
    );
    assert.equal(
      summaryAfterAdjust.totalsByCurrency.CNY.transferCents,
      summaryBeforeAdjust.totalsByCurrency.CNY.transferCents,
    );
    assert.equal(
      summaryAfterAdjust.accountTotalsByCurrency.CNY.assetCents,
      summaryBeforeAdjust.accountTotalsByCurrency.CNY.assetCents + 155000,
    );

    await alipayCard.click();
    await page.getByTestId('ledger-view').waitFor({ state: 'visible' });
    await page.getByTestId('account-context-banner').waitFor({ state: 'visible' });
    const ctxName = await page.getByTestId('account-context-name').textContent();
    assert.equal(ctxName?.trim(), '测试支付宝');
    const selectedAccountFilterVal = await page.getByTestId('filter-account').inputValue();
    assert.ok(selectedAccountFilterVal.length > 0, 'Expected filter-account to be pre-selected');
    const accountTransferFoot = await page.getByTestId('kpi-transfer').textContent();
    // Note: 测试支付宝 has 100.00 (quick-add repayment) + 120.00 (CSV repayment) = 220.00 total transfer out
    assert.ok(
      accountTransferFoot?.includes('转出') && accountTransferFoot?.includes('220.00'),
      `Expected account-scoped transfer out 220.00, got "${accountTransferFoot}"`,
    );
    // Switch time-range preset inside account-scoped ledger view
    await page.getByTestId('time-range-this_year').click();
    const accYearCaption = await page.getByTestId('summary-time-range-caption').textContent();
    assert.ok(
      accYearCaption?.includes('测试支付宝') && accYearCaption?.includes('今年'),
      `Expected account + 今年 caption, got "${accYearCaption}"`,
    );
    await assertNoHorizontalOverflow(page, 'desktop-account-scoped-ledger');
    await page.getByTestId('clear-account-scope-btn').click();
    await page.getByTestId('account-context-banner').waitFor({ state: 'hidden' });

    // Test 1-click Snapshot Backup from sidebar & Google Drive upload from Settings
    await page.getByTestId('sidebar-quick-backup-btn').click();
    await page.getByTestId('quick-backup-banner').waitFor({ state: 'visible' });

    await page.getByTestId('nav-settings').click();
    await page.getByTestId('backup-section').waitFor({ state: 'visible' });
    await page.getByTestId('backup-gdrive-folder-input').fill('https://drive.google.com/drive/folders/e2eFolder123');
    await page.getByTestId('backup-gdrive-token-input').fill('ya29.e2e-token-12345');
    await page.getByTestId('save-backup-settings-btn').click();
    await page.getByTestId('gdrive-connected-badge').waitFor({ state: 'visible' });

    await page.getByTestId('create-backup-btn').click();
    await page.getByTestId('backup-notice').waitFor({ state: 'visible' });
    const backupHistoryText = await page.getByTestId('backup-history-list').textContent();
    assert.ok(
      backupHistoryText?.includes('已上传 Google Drive'),
      `Expected uploaded Google Drive badge in backup history, got "${backupHistoryText}"`,
    );
    await assertNoHorizontalOverflow(page, 'desktop-settings-with-backups');

    await desktopContext.close();

    // 2. Mobile 390x844 responsive check across all 3 views + Quick Add modal
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const mobilePage = await mobileContext.newPage();
    attachErrorCollectors(mobilePage, pageErrors);

    await mobilePage.goto(baseUrl, { waitUntil: 'networkidle' });
    await mobilePage.getByTestId('ledger-view').waitFor({ state: 'visible' });
    await mobilePage.getByTestId('transactions-mobile-list').waitFor({ state: 'visible' });
    const firstMobileBalance = await mobilePage
      .locator('[data-testid^="mobile-tx-balance-"]')
      .first()
      .textContent();
    assert.ok(
      firstMobileBalance?.includes('账户余额'),
      `Expected mobile transaction card to show 账户余额, got "${firstMobileBalance}"`,
    );
    await assertNoHorizontalOverflow(mobilePage, 'mobile-ledger');

    // Open quick add modal on mobile and verify zero horizontal overflow
    await mobilePage.getByTestId('open-quick-add-btn').click();
    await mobilePage.getByTestId('quick-add-form').waitFor({ state: 'visible' });
    await assertNoHorizontalOverflow(mobilePage, 'mobile-quick-add-modal');
    await mobilePage.locator('.modal-header button').click();

    await mobilePage.getByTestId('nav-import').click();
    await mobilePage.getByTestId('import-pending-view').waitFor({ state: 'visible' });
    await assertNoHorizontalOverflow(mobilePage, 'mobile-import');
    await mobilePage.getByTestId('ai-import-mode-document').click();
    await mobilePage.getByTestId('document-import-panel').waitFor({ state: 'visible' });
    await assertNoHorizontalOverflow(mobilePage, 'mobile-import-document');

    await mobilePage.getByTestId('nav-settings').click();
    await mobilePage.getByTestId('settings-view').waitFor({ state: 'visible' });
    await assertNoHorizontalOverflow(mobilePage, 'mobile-settings');

    // Open balance adjustment modal on mobile and verify zero horizontal overflow
    await mobilePage.getByTestId('open-balance-adjust-btn').click();
    await mobilePage.getByTestId('balance-adjust-modal').waitFor({ state: 'visible' });
    await assertNoHorizontalOverflow(mobilePage, 'mobile-balance-adjust-modal');
    await mobilePage.locator('[data-testid="balance-adjust-modal"] .modal-header button').click();
    await mobilePage.getByTestId('balance-adjust-modal').waitFor({ state: 'hidden' });

    // Click account card on mobile -> verify account-scoped ledger & time-range bar have no overflow
    await mobilePage.locator('[data-testid^="account-card-"]', { hasText: '测试支付宝' }).click();
    await mobilePage.getByTestId('account-context-banner').waitFor({ state: 'visible' });
    await mobilePage.getByTestId('time-range-last_3_months').click();
    await assertNoHorizontalOverflow(mobilePage, 'mobile-account-scoped-ledger');

    await mobileContext.close();

    assert.deepEqual(pageErrors, [], `Unexpected browser console/page errors: ${pageErrors.join('; ')}`);
    console.log('E2E browser verification PASSED at 1280x800 and 390x844 with 0 errors.');
  } finally {
    if (browser) {
      await browser.close();
    }
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

await main();
