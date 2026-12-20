import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AiImportService,
  ClearFlowError,
  LedgerService,
  maskApiKey,
  matchCorrectionRule,
  normalizeFeatureSignature,
} from '../../src/core/index.ts';
import type { CategoryCorrectionRule } from '../../src/core/index.ts';
import {
  SAMPLE_COFFEE_BILL_PNG_DATA_URL,
  SAMPLE_PET_BILL_PNG_DATA_URL,
  SAMPLE_RECURRING_BILL_PNG_DATA_URL,
} from '../fixtures/billScreenshots.ts';
import {
  FixedClock,
  InMemoryStorageUnitOfWork,
  MockLlmVisionTransport,
  SequentialIdGenerator,
} from '../fixtures/inMemoryUow.ts';

function setupServices(options?: { requireLlmConfig?: boolean }) {
  const uow = new InMemoryStorageUnitOfWork();
  const clock = new FixedClock('2026-02-10T10:00:00');
  const idGenerator = new SequentialIdGenerator('id');
  const transport = new MockLlmVisionTransport();
  const ledger = new LedgerService(uow, { idGenerator, clock });
  const aiImport = new AiImportService(uow, transport, {
    idGenerator,
    clock,
    requireLlmConfig: options?.requireLlmConfig ?? true,
  });

  ledger.ensureDefaultCategories();
  const wallet = ledger.createAccount({
    name: '支付宝',
    kind: 'ewallet',
    currency: 'CNY',
    initialBalanceCents: 100000,
  });
  const debit = ledger.createAccount({
    name: '招商借记卡',
    kind: 'debit_card',
    currency: 'CNY',
    initialBalanceCents: 200000,
  });

  if (options?.requireLlmConfig ?? true) {
    aiImport.updateLlmSettings({
      apiBaseUrl: 'https://api.example.invalid/v1',
      apiKey: 'sk-test-1234567890abcd',
      model: 'gpt-4o-mini',
      timeoutMs: 15000,
    });
  }

  return { uow, clock, transport, ledger, aiImport, wallet, debit };
}

describe('correctionMatcher.ts', () => {
  it('normalizes recurring bill feature signatures consistently across different dates and amounts', () => {
    const sig1 = normalizeFeatureSignature('', '月度物业水电代扣', '2026-01-15 08:12:00 CNY 188.50 自动扣款');
    const sig2 = normalizeFeatureSignature('', '月度物业水电代扣', '2026-02-15 09:45:11 ¥ 215.80 自动扣款');
    assert.equal(sig1, sig2);
    assert.equal(sig1, '月度物业水电代扣 自动扣款');
  });

  it('applies precedence exact_merchant > feature_signature > contains_keyword', () => {
    const rules: CategoryCorrectionRule[] = [
      {
        id: 'r-kw',
        matchType: 'contains_keyword',
        pattern: '拿铁',
        txType: 'expense',
        targetCategoryId: 'cat-kw',
        priority: 50,
        hitCount: 10,
        createdAt: '2026-01-01T00:00:00',
        updatedAt: '2026-01-01T00:00:00',
      },
      {
        id: 'r-sig',
        matchType: 'feature_signature',
        pattern: '测试咖啡馆 生椰拿铁',
        txType: 'expense',
        targetCategoryId: 'cat-sig',
        priority: 80,
        hitCount: 1,
        createdAt: '2026-01-01T00:00:00',
        updatedAt: '2026-01-01T00:00:00',
      },
      {
        id: 'r-exact',
        matchType: 'exact_merchant',
        pattern: '测试咖啡馆',
        txType: 'expense',
        targetCategoryId: 'cat-exact',
        priority: 100,
        hitCount: 1,
        createdAt: '2026-01-01T00:00:00',
        updatedAt: '2026-01-01T00:00:00',
      },
    ];

    const matchedExact = matchCorrectionRule(rules, 'expense', '测试咖啡馆', '生椰拿铁', '');
    assert.equal(matchedExact?.id, 'r-exact');

    const matchedSig = matchCorrectionRule(
      rules.filter((r) => r.matchType !== 'exact_merchant'),
      'expense',
      '测试咖啡馆',
      '生椰拿铁',
      '2026-02-01 38.50',
    );
    assert.equal(matchedSig?.id, 'r-sig');

    const matchedKw = matchCorrectionRule(
      rules.filter((r) => r.matchType === 'contains_keyword'),
      'expense',
      '其他店',
      '冰拿铁',
      '',
    );
    assert.equal(matchedKw?.id, 'r-kw');
  });
});

describe('AiImportService', () => {
  it('masks LLM API key and preserves existing key when masked placeholder is submitted', () => {
    const { aiImport } = setupServices({ requireLlmConfig: false });
    const initial = aiImport.updateLlmSettings({
      apiBaseUrl: 'https://api.example.invalid/v1',
      apiKey: 'sk-1234567890abcdef',
      model: 'vision-v1',
    });
    assert.equal(initial.hasApiKey, true);
    assert.equal(initial.apiKeyMasked, maskApiKey('sk-1234567890abcdef'));
    assert.equal(initial.apiKeyMasked, 'sk-1****cdef');

    const preserved = aiImport.updateLlmSettings({
      apiBaseUrl: 'https://api.example.invalid/v2',
      apiKey: initial.apiKeyMasked,
      model: 'vision-v2',
    });
    assert.equal(preserved.hasApiKey, true);
    assert.equal(preserved.apiKeyMasked, 'sk-1****cdef');

    const cleared = aiImport.updateLlmSettings({
      apiBaseUrl: 'https://api.example.invalid/v2',
      clearApiKey: true,
      model: 'vision-v2',
    });
    assert.equal(cleared.hasApiKey, false);
    assert.equal(cleared.apiKeyMasked, '');
  });

  it('keeps formal transactions and summary isolated before pending confirmation, and posts on confirm', async () => {
    const { transport, ledger, aiImport, wallet } = setupServices();

    transport.setHandler(() =>
      [
        '```json',
        JSON.stringify({
          items: [
            {
              occurredAt: '2026-02-09T08:45:00',
              type: 'expense',
              transferKind: null,
              amount: 38.5,
              currency: 'CNY',
              accountHint: '支付宝',
              targetAccountHint: '',
              parentCategory: '食品酒水',
              childCategory: '早午晚餐',
              suggestedNewCategory: null,
              merchant: '合成咖啡店',
              note: '美式咖啡',
              rawText: '合成咖啡店 -38.50',
              confidence: 0.95,
            },
          ],
        }),
        '```',
      ].join('\n'),
    );

    const result = await aiImport.recognizeScreenshot({
      imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
      fileName: 'coffee.png',
    });

    assert.equal(result.items.length, 1);
    const pendingItem = result.items[0]!;
    assert.equal(pendingItem.status, 'pending');
    assert.equal(pendingItem.amountCents, 3850);
    assert.equal(pendingItem.sourceAccountId, wallet.id);
    assert.equal(pendingItem.categoryResolution, 'existing_category');

    // Formal ledger & summary MUST remain unchanged prior to confirmation
    assert.equal(ledger.listTransactions().totalCount, 0);
    assert.deepEqual(ledger.getSummary().totalsByCurrency, {});
    assert.equal(ledger.getAccount(wallet.id).balanceCents, 100000);

    // Confirm item
    const confirmed = aiImport.confirmPendingItem(pendingItem.id);
    assert.equal(confirmed.item.status, 'confirmed');
    assert.equal(confirmed.transaction.amountCents, 3850);
    assert.equal(confirmed.transaction.source, 'ai_screenshot');

    // Now formal ledger, summary, and account balance reflect the confirmed transaction
    assert.equal(ledger.listTransactions().totalCount, 1);
    assert.equal(ledger.getSummary().totalsByCurrency.CNY?.expenseCents, 3850);
    assert.equal(ledger.getAccount(wallet.id).balanceCents, 96150);
  });

  it('flags uncovered categories as suggested_new_category and creates/reuses them cleanly across a batch', async () => {
    const { transport, ledger, aiImport, wallet } = setupServices();

    transport.setHandler(() =>
      JSON.stringify({
        items: [
          {
            occurredAt: '2026-02-09T11:00:00',
            type: 'expense',
            amount: 120.0,
            currency: 'CNY',
            accountHint: '支付宝',
            parentCategory: '',
            childCategory: '',
            suggestedNewCategory: {
              parentName: '宠物护理',
              childName: '宠物洗护',
              type: 'expense',
            },
            merchant: '合成宠物店',
            note: '洗澡美容',
            rawText: '合成宠物店 120.00',
            confidence: 0.9,
          },
          {
            occurredAt: '2026-02-09T11:30:00',
            type: 'expense',
            amount: 55.0,
            currency: 'CNY',
            accountHint: '支付宝',
            parentCategory: '',
            childCategory: '',
            suggestedNewCategory: {
              parentName: '宠物护理',
              childName: '宠物洗护',
              type: 'expense',
            },
            merchant: '合成宠物店B',
            note: '驱虫',
            rawText: '合成宠物店B 55.00',
            confidence: 0.88,
          },
        ],
      }),
    );

    const rec = await aiImport.recognizeScreenshot({
      imageBase64DataUrl: SAMPLE_PET_BILL_PNG_DATA_URL,
      defaultAccountId: wallet.id,
    });

    assert.equal(rec.items.length, 2);
    assert.equal(rec.items[0]?.categoryResolution, 'suggested_new_category');
    assert.equal(rec.items[0]?.suggestedNewCategory?.childName, '宠物洗护');

    const batchRes = aiImport.confirmPendingBatch(rec.batch.id, { approveNewCategory: true });
    assert.equal(batchRes.confirmedItems.length, 2);
    // First item creates the category; second item reuses it without duplicating
    assert.ok(batchRes.confirmedItems[0]?.createdCategory);
    assert.equal(batchRes.confirmedItems[1]?.createdCategory, null);
    assert.equal(
      batchRes.confirmedItems[0]?.transaction.categoryId,
      batchRes.confirmedItems[1]?.transaction.categoryId,
    );

    const petChildren = ledger
      .listCategories({ type: 'expense' })
      .filter((c) => c.name === '宠物洗护');
    assert.equal(petChildren.length, 1);
    assert.equal(petChildren[0]?.source, 'ai_suggested');
  });

  it('learns correction rules on user modification and overrides LLM guesses on future merchant or recurring bill matches', async () => {
    const { transport, ledger, aiImport, wallet } = setupServices();

    const cats = ledger.listCategories({ type: 'expense' });
    const snackCat = cats.find((c) => c.name === '水果零食');
    const dailyCat = cats.find((c) => c.name === '日常用品');
    const utilityCat = cats.find((c) => c.name === '水电煤气');
    assert.ok(snackCat && dailyCat && utilityCat);

    // Scenario A: exact_merchant correction memory
    transport.setHandler(() =>
      JSON.stringify({
        items: [
          {
            occurredAt: '2026-02-01T10:00:00',
            type: 'expense',
            amount: 45.0,
            currency: 'CNY',
            accountHint: '支付宝',
            parentCategory: '食品酒水',
            childCategory: '水果零食',
            merchant: '合成精选超市',
            note: '纸巾洗衣液',
            rawText: '合成精选超市 45.00',
          },
        ],
      }),
    );

    const firstRec = await aiImport.recognizeScreenshot({
      imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
      defaultAccountId: wallet.id,
    });
    const firstItem = firstRec.items[0]!;
    assert.equal(firstItem.categoryId, snackCat.id);

    // User corrects category from 水果零食 -> 日常用品 and confirms
    aiImport.updatePendingItem(firstItem.id, { categoryId: dailyCat.id });
    const firstConfirmed = aiImport.confirmPendingItem(firstItem.id);
    assert.equal(firstConfirmed.updatedRule?.matchType, 'exact_merchant');
    assert.equal(firstConfirmed.updatedRule?.targetCategoryId, dailyCat.id);

    // Subsequent recognition: LLM guesses 水果零食 again, but learned rule overrides to 日常用品
    const secondRec = await aiImport.recognizeScreenshot({
      imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
      defaultAccountId: wallet.id,
    });
    const secondItem = secondRec.items[0]!;
    assert.equal(secondItem.categoryResolution, 'correction_memory');
    assert.equal(secondItem.categoryId, dailyCat.id);
    assert.equal(secondItem.matchedRuleId, firstConfirmed.updatedRule?.id);

    const secondConfirmed = aiImport.confirmPendingItem(secondItem.id);
    assert.equal(secondConfirmed.updatedRule?.hitCount, 2);

    // Scenario B: recurring bill with empty merchant -> feature_signature across different date & amount
    transport.setHandler(() =>
      JSON.stringify({
        items: [
          {
            occurredAt: '2026-01-15T08:00:00',
            type: 'expense',
            amount: 188.5,
            currency: 'CNY',
            accountHint: '支付宝',
            parentCategory: '食品酒水',
            childCategory: '水果零食',
            merchant: '',
            note: '自动缴费',
            rawText: '2026-01-15 08:00:00 CNY 188.50 城市供电局代扣',
          },
        ],
      }),
    );

    const billRec1 = await aiImport.recognizeScreenshot({
      imageBase64DataUrl: SAMPLE_RECURRING_BILL_PNG_DATA_URL,
      defaultAccountId: wallet.id,
    });
    const billItem1 = billRec1.items[0]!;
    aiImport.updatePendingItem(billItem1.id, { categoryId: utilityCat.id });
    const billConf1 = aiImport.confirmPendingItem(billItem1.id);
    assert.equal(billConf1.updatedRule?.matchType, 'feature_signature');

    // Next month's bill: different date & amount, LLM still guesses wrong (or even suggests new category)
    transport.setHandler(() =>
      JSON.stringify({
        items: [
          {
            occurredAt: '2026-02-15T09:30:00',
            type: 'expense',
            amount: 242.1,
            currency: 'CNY',
            accountHint: '支付宝',
            parentCategory: '',
            childCategory: '',
            suggestedNewCategory: {
              parentName: '其他杂项',
              childName: '未知代扣',
              type: 'expense',
            },
            merchant: '',
            note: '自动缴费',
            rawText: '2026-02-15 09:30:00 ¥ 242.10 城市供电局代扣',
          },
        ],
      }),
    );

    const billRec2 = await aiImport.recognizeScreenshot({
      imageBase64DataUrl: SAMPLE_RECURRING_BILL_PNG_DATA_URL,
      defaultAccountId: wallet.id,
    });
    const billItem2 = billRec2.items[0]!;
    assert.equal(billItem2.categoryResolution, 'correction_memory');
    assert.equal(billItem2.categoryId, utilityCat.id);
    assert.equal(billItem2.suggestedNewCategory, null);
  });

  it('does not create orphaned pending_import_batch on LLM upstream, timeout, parse, or validation failures', async () => {
    const { uow, transport, aiImport } = setupServices();

    // 1. Upstream failure
    transport.setHandler(() => {
      throw new Error('503 Service Unavailable');
    });
    await assert.rejects(
      () => aiImport.recognizeScreenshot({ imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL }),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'LLM_UPSTREAM_ERROR',
    );
    assert.equal(uow.pendingImports.listBatches().length, 0);

    // 2. Timeout failure
    transport.setHandler(() => {
      const err = new Error('Request timed out');
      err.name = 'TimeoutError';
      throw err;
    });
    await assert.rejects(
      () => aiImport.recognizeScreenshot({ imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL }),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'LLM_TIMEOUT',
    );
    assert.equal(uow.pendingImports.listBatches().length, 0);

    // 3. Invalid JSON / empty items
    transport.setHandler(() => 'not valid json');
    await assert.rejects(
      () => aiImport.recognizeScreenshot({ imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL }),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'LLM_PARSE_ERROR',
    );
    assert.equal(uow.pendingImports.listBatches().length, 0);

    // 4. Invalid image data URL
    await assert.rejects(
      () => aiImport.recognizeScreenshot({ imageBase64DataUrl: 'data:text/plain;base64,aGVsbG8=' }),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'INVALID_IMAGE',
    );
    assert.equal(uow.pendingImports.listBatches().length, 0);

    // 5. Missing LLM config when requireLlmConfig = true
    const unconfigured = setupServices({ requireLlmConfig: false });
    await assert.rejects(
      () =>
        new AiImportService(unconfigured.uow, unconfigured.transport, {
          requireLlmConfig: true,
        }).recognizeScreenshot({ imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL }),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'LLM_NOT_CONFIGURED',
    );
  });

  it('recognizes CSV/text documents with custom AI rules and saves/reuses prompt preset history', async () => {
    const { ledger, transport, aiImport } = setupServices();
    const cmbAcc = ledger.createAccount({
      name: '招商银行储蓄卡',
      kind: 'debit_card',
      currency: 'CNY',
      initialBalanceCents: 100000,
    });

    const csvDoc = [
      '交易时间,对方户名,收支方向,金额,摘要',
      '2026-02-14 10:15:00,星辰物业有限公司,支出,260.00,2月物业费',
    ].join('\n');

    const customRuleText =
      '这个文件是关于招商银行储蓄卡的；付款给星辰物业有限公司属于居家物业/物业管理。';

    transport.setHandler((req) => {
      assert.equal(req.imageBase64DataUrl, undefined);
      assert.ok(req.userPrompt.includes('星辰物业有限公司'));
      assert.ok(req.userPrompt.includes(customRuleText));
      return JSON.stringify({
        items: [
          {
            occurredAt: '2026-02-14T10:15:00',
            type: 'expense',
            amount: 260,
            currency: 'CNY',
            accountHint: '招商银行储蓄卡',
            parentCategory: '居家物业',
            childCategory: '物业管理',
            merchant: '星辰物业有限公司',
            note: '2月物业费',
            rawText: '2026-02-14 10:15:00,星辰物业有限公司,支出,260.00,2月物业费',
            confidence: 0.96,
          },
        ],
      });
    });

    const rec1 = await aiImport.recognizeDocument({
      content: csvDoc,
      fileName: 'cmb-2026-02.csv',
      customPrompt: customRuleText,
      promptPresetName: '招行储蓄卡规则',
    });

    assert.equal(rec1.batch.sourceLabel, 'cmb-2026-02.csv');
    assert.equal(rec1.items.length, 1);
    assert.equal(rec1.items[0]?.sourceAccountId, cmbAcc.id);
    assert.equal(rec1.items[0]?.amountCents, 26000);

    // Custom rule was automatically saved to history with useCount = 1
    let presets = aiImport.listPromptPresets();
    assert.equal(presets.length, 1);
    assert.equal(presets[0]?.name, '招行储蓄卡规则');
    assert.equal(presets[0]?.content, customRuleText);
    assert.equal(presets[0]?.useCount, 1);

    // Reusing the same rule deduplicates and increments useCount to 2
    await aiImport.recognizeDocument({
      content: csvDoc,
      fileName: 'cmb-2026-03.csv',
      customPrompt: customRuleText,
    });
    presets = aiImport.listPromptPresets();
    assert.equal(presets.length, 1);
    assert.equal(presets[0]?.useCount, 2);

    // Manual save + delete
    const manualPreset = aiImport.savePromptPreset({
      content: '微信零钱对账单：所有美团外卖归入早午晚餐',
    });
    assert.ok(manualPreset.name.startsWith('微信零钱对账单'));
    assert.equal(aiImport.listPromptPresets().length, 2);

    aiImport.deletePromptPreset(manualPreset.id);
    assert.equal(aiImport.listPromptPresets().length, 1);

    // Empty document content rejected cleanly
    await assert.rejects(
      () => aiImport.recognizeDocument({ content: '   ' }),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'VALIDATION_ERROR',
    );
  });

  it('tests LLM API key connectivity and surfaces configuration or upstream failures', async () => {
    const { transport, aiImport } = setupServices({ requireLlmConfig: false });

    // Unconfigured settings -> LLM_NOT_CONFIGURED
    await assert.rejects(
      () => aiImport.testLlmConnection(),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'LLM_NOT_CONFIGURED',
    );

    aiImport.updateLlmSettings({
      apiBaseUrl: 'https://api.example.invalid/v1',
      apiKey: 'sk-test-connectivity-1234',
      model: 'gpt-4o-mini',
      timeoutMs: 10000,
    });

    transport.setHandler((req) => {
      assert.equal(req.imageBase64DataUrl, undefined);
      assert.equal(req.apiKey, 'sk-test-connectivity-1234');
      assert.equal(req.model, 'gpt-4o-mini');
      assert.equal(req.timeoutMs, 10000);
      return 'OK';
    });

    const okRes = await aiImport.testLlmConnection();
    assert.equal(okRes.ok, true);
    assert.equal(okRes.model, 'gpt-4o-mini');
    assert.equal(okRes.replyPreview, 'OK');
    assert.ok(okRes.latencyMs >= 0);

    // Honors longer user-configured timeouts (e.g. 90s for OpenRouter/DeepSeek) instead of capping at 15s
    aiImport.updateLlmSettings({
      apiBaseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-test-90s',
      model: 'deepseek/deepseek-r1',
      timeoutMs: 90000,
      openRouterProviderOnly: ['relace/prime'],
      openRouterAllowFallbacks: false,
    });
    const publicOrSettings = aiImport.getLlmSettings();
    assert.deepEqual(publicOrSettings.openRouterProviderOnly, ['relace/prime']);
    assert.equal(publicOrSettings.openRouterAllowFallbacks, false);

    transport.setHandler((req) => {
      assert.equal(req.timeoutMs, 90000);
      assert.deepEqual(req.openRouterProvider, {
        only: ['relace/prime'],
        allowFallbacks: false,
      });
      return '<think>checking connectivity</think>\nOK';
    });
    const slowModelRes = await aiImport.testLlmConnection();
    assert.equal(slowModelRes.ok, true);

    // Parses JSON cleanly even when reasoning model prepends <think>...</think>
    transport.setHandler((req) => {
      assert.deepEqual(req.openRouterProvider, {
        only: ['relace/prime'],
        allowFallbacks: false,
      });
      return '<think>Analyzing CSV row...</think>\n{"items":[{"occurredAt":"2026-02-20T10:00:00","type":"expense","amount":15.5,"currency":"CNY","merchant":"测试商户","note":"测试"}]}';
    });
    const thinkDoc = await aiImport.recognizeDocument({
      content: '2026-02-20,测试商户,15.50',
      fileName: 'think-test.csv',
    });
    assert.equal(thinkDoc.items.length, 1);
    assert.equal(thinkDoc.items[0]?.amountCents, 1550);

    // Upstream 401 failure propagated clearly
    transport.setHandler(() => {
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', 'LLM upstream returned HTTP 401: Invalid key');
    });
    await assert.rejects(
      () => aiImport.testLlmConnection(),
      (err: unknown) =>
        err instanceof ClearFlowError &&
        err.code === 'LLM_UPSTREAM_ERROR' &&
        err.message.includes('401'),
    );
  });

  it('automatically chunks large CSV documents preserving headers and bisects chunks on LLM_OUTPUT_TRUNCATED', async () => {
    const { uow, ledger, transport } = setupServices();
    const acc = ledger.createAccount({
      name: '招商银行储蓄卡',
      kind: 'debit_card',
      currency: 'CNY',
      initialBalanceCents: 1000000,
    });

    const chunkedService = new AiImportService(uow, transport, {
      requireLlmConfig: true,
      maxDocumentRecordsPerChunk: 10,
    });

    // Build a 22-row CSV with bank preamble, header, and a multi-line quoted note
    const rows: string[] = [
      '账户：招商银行储蓄卡 尾号8888',
      '交易时间,交易对方,收支,金额,备注',
    ];
    for (let i = 1; i <= 22; i += 1) {
      const day = String(i).padStart(2, '0');
      const note = i === 5 ? '"跨行备注第一行\n跨行备注第二行"' : `消费备注${i}`;
      rows.push(`2026-01-${day} 12:00:00,商户${i},支出,${(10 + i).toFixed(2)},${note}`);
    }
    const largeCsv = rows.join('\n');

    // Simulate a model that truncates (finish_reason=length) whenever a chunk contains > 5 data rows
    transport.setHandler((req) => {
      assert.ok(
        req.userPrompt.includes('账户：招商银行储蓄卡') &&
          req.userPrompt.includes('交易时间,交易对方,收支,金额,备注'),
        'Every chunk must preserve preamble and tabular header',
      );
      const docMatch = /--- BEGIN BILL DOCUMENT ---\n([\s\S]*?)\n--- END BILL DOCUMENT ---/.exec(
        req.userPrompt,
      );
      assert.ok(docMatch && docMatch[1]);
      const dataMatches = [...docMatch[1].matchAll(/2026-01-(\d{2}) 12:00:00,商户(\d+),支出,(\d+\.\d{2})/g)];
      if (dataMatches.length > 5) {
        throw new ClearFlowError(
          'LLM_OUTPUT_TRUNCATED',
          'LLM output was truncated (finish_reason=length)',
        );
      }
      return JSON.stringify({
        items: dataMatches.map((m) => ({
          occurredAt: `2026-01-${m[1]}T12:00:00`,
          type: 'expense',
          amount: Number(m[3]),
          currency: 'CNY',
          accountHint: '招商银行储蓄卡',
          parentCategory: '食品酒水',
          childCategory: '早午晚餐',
          merchant: `商户${m[2]}`,
          note: `备注${m[2]}`,
          rawText: m[0],
          confidence: 0.95,
        })),
      });
    });

    const result = await chunkedService.recognizeDocument({
      content: largeCsv,
      fileName: 'cmb-large-22rows.csv',
      defaultAccountId: acc.id,
    });

    // All 22 rows recovered via chunking + adaptive halving into ONE single batch
    assert.equal(result.items.length, 22);
    assert.ok((result.chunkCount ?? 0) >= 5);
    assert.equal(uow.pendingImports.listBatches().length, 1);
    assert.equal(result.items[0]?.merchant, '商户1');
    assert.equal(result.items[21]?.merchant, '商户22');
  });
});
