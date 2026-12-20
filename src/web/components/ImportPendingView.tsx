import { useEffect, useMemo, useState } from 'react';
import type { ChangeEvent } from 'react';
import type {
  AccountWithBalance,
  AiPromptPreset,
  Category,
  ImportSummary,
  LlmSettingsPublic,
  PendingImportBatch,
  PendingImportItem,
  TestLlmConnectionResult,
  TransactionType,
  TransferKind,
  UpdatePendingItemInput,
} from '../../core/types.ts';
import { ApiError, api } from '../api.ts';
import {
  centsToPlainDecimal,
  formatCents,
  formatDisplayDateTime,
  fromDatetimeLocalValue,
  parseDecimalToCents,
  toDatetimeLocalValue,
  txTypeLabel,
} from '../format.ts';
import { CategorySelect } from './CategorySelect.tsx';

interface ImportPendingViewProps {
  accounts: AccountWithBalance[];
  categories: Category[];
  llmSettings: LlmSettingsPublic | null;
  onDataMutated: () => Promise<void>;
  onNavigateToSettings: () => void;
  refreshNonce: number;
}

interface PendingDraft {
  type: 'expense' | 'income' | 'transfer';
  transferKind: TransferKind;
  occurredAt: string;
  amount: string;
  currency: string;
  sourceAccountId: string;
  targetAccountId: string;
  categoryId: string;
  merchant: string;
  note: string;
  rememberRule: boolean;
  approveNewCategory: boolean;
  dirty: boolean;
}

function createDraftFromItem(item: PendingImportItem): PendingDraft {
  return {
    type: item.type,
    transferKind: item.transferKind ?? 'standard',
    occurredAt: toDatetimeLocalValue(item.occurredAt),
    amount: centsToPlainDecimal(item.amountCents),
    currency: item.currency,
    sourceAccountId: item.sourceAccountId ?? '',
    targetAccountId: item.targetAccountId ?? '',
    categoryId: item.categoryId ?? '',
    merchant: item.merchant,
    note: item.note,
    rememberRule: false,
    approveNewCategory: item.categoryId === null && item.suggestedNewCategory !== null,
    dirty: false,
  };
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('无法读取文件内容'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'));
    reader.readAsDataURL(file);
  });
}

async function readTextFileWithEncodingFallback(
  file: File,
): Promise<{ text: string; encoding: string }> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let text = '';
  let encoding = 'UTF-8';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      text = new TextDecoder('gb18030').decode(bytes);
      encoding = 'GB18030';
    } catch {
      text = new TextDecoder('utf-8').decode(bytes);
    }
  }
  if (text.startsWith('\uFEFF')) {
    text = text.slice(1);
  }
  return { text, encoding };
}

const IMPORT_TYPE_ORDER: TransactionType[] = [
  'expense',
  'income',
  'transfer',
  'balance_adjustment',
  'liability_adjustment',
];

export function ImportPendingView({
  accounts,
  categories,
  llmSettings,
  onDataMutated,
  onNavigateToSettings,
  refreshNonce,
}: ImportPendingViewProps) {
  const activeAccounts = useMemo(() => accounts.filter((a) => !a.archived), [accounts]);
  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  // AI Import Mode & Upload State
  const [aiImportMode, setAiImportMode] = useState<'screenshot' | 'document'>('screenshot');
  const [imageDataUrl, setImageDataUrl] = useState<string>('');
  const [imageFileName, setImageFileName] = useState<string>('');
  const [documentText, setDocumentText] = useState<string>('');
  const [documentFileName, setDocumentFileName] = useState<string>('');
  const [documentEncoding, setDocumentEncoding] = useState<string>('');
  const [defaultAccountId, setDefaultAccountId] = useState<string>('');
  const [recognizing, setRecognizing] = useState(false);
  const [screenshotError, setScreenshotError] = useState<string | null>(null);
  const [screenshotSuccess, setScreenshotSuccess] = useState<string | null>(null);
  const [testingLlm, setTestingLlm] = useState(false);
  const [llmTestResult, setLlmTestResult] = useState<TestLlmConnectionResult | null>(null);
  const [llmTestError, setLlmTestError] = useState<string | null>(null);

  // Custom AI Prompt / Rules & Saved History State
  const [customPrompt, setCustomPrompt] = useState<string>('');
  const [promptPresetName, setPromptPresetName] = useState<string>('');
  const [savePromptOnRecognize, setSavePromptOnRecognize] = useState<boolean>(true);
  const [promptPresets, setPromptPresets] = useState<AiPromptPreset[]>([]);
  const [promptSaving, setPromptSaving] = useState<boolean>(false);
  const [promptFeedback, setPromptFeedback] = useState<string | null>(null);

  // Pending Queue State
  const [batches, setBatches] = useState<PendingImportBatch[]>([]);
  const [pendingItems, setPendingItems] = useState<PendingImportItem[]>([]);
  const [drafts, setDrafts] = useState<Record<string, PendingDraft>>({});
  const [pendingLoading, setPendingLoading] = useState(false);
  const [pendingActionError, setPendingActionError] = useState<string | null>(null);
  const [pendingActionNotice, setPendingActionNotice] = useState<string | null>(null);
  const [pendingFilterMode, setPendingFilterMode] = useState<'all' | 'incomplete'>('all');
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [busyBatchId, setBusyBatchId] = useState<string | null>(null);

  // Suishouji Import State
  const [suishoujiImporting, setSuishoujiImporting] = useState(false);
  const [suishoujiFileName, setSuishoujiFileName] = useState('');
  const [suishoujiError, setSuishoujiError] = useState<string | null>(null);
  const [suishoujiSummary, setSuishoujiSummary] = useState<ImportSummary | null>(null);

  const loadPending = async () => {
    setPendingLoading(true);
    try {
      const data = await api.listPendingImports('pending');
      setBatches(data.batches);
      setPendingItems(data.items);
      setDrafts((prev) => {
        const next: Record<string, PendingDraft> = {};
        for (const item of data.items) {
          const existing = prev[item.id];
          next[item.id] = existing?.dirty ? existing : createDraftFromItem(item);
        }
        return next;
      });
    } catch (err) {
      setPendingActionError(err instanceof ApiError ? err.message : '加载待确认清单失败');
    } finally {
      setPendingLoading(false);
    }
  };

  const loadPromptPresets = async () => {
    try {
      const list = await api.listPromptPresets();
      setPromptPresets(list);
    } catch {
      // Non-blocking: prompt history can be empty on first load or transient failure
    }
  };

  useEffect(() => {
    void loadPending();
    void loadPromptPresets();
  }, [refreshNonce]);

  const llmConfigured = Boolean(
    llmSettings && llmSettings.apiBaseUrl.trim() && llmSettings.hasApiKey && llmSettings.model.trim(),
  );

  const handleImageFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    setScreenshotError(null);
    setScreenshotSuccess(null);
    if (!file) {
      setImageDataUrl('');
      setImageFileName('');
      return;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      setImageDataUrl(dataUrl);
      setImageFileName(file.name);
    } catch (err) {
      setScreenshotError(err instanceof Error ? err.message : '读取截图失败');
    }
  };

  const handleDocumentFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    setScreenshotError(null);
    setScreenshotSuccess(null);
    if (!file) {
      setDocumentFileName('');
      setDocumentEncoding('');
      return;
    }
    try {
      const { text, encoding } = await readTextFileWithEncodingFallback(file);
      setDocumentText(text);
      setDocumentFileName(file.name);
      setDocumentEncoding(encoding);
    } catch (err) {
      setScreenshotError(err instanceof Error ? err.message : '读取文本文档失败');
    }
  };

  const handleSavePromptPreset = async () => {
    setPromptFeedback(null);
    setScreenshotError(null);
    const trimmed = customPrompt.trim();
    if (!trimmed) {
      setScreenshotError('请先填写需要保存给 AI 的规则或备注内容');
      return;
    }
    setPromptSaving(true);
    try {
      const saved = await api.savePromptPreset({
        name: promptPresetName.trim() || undefined,
        content: trimmed,
      });
      setPromptPresetName(saved.name);
      setPromptFeedback(`已保存规则「${saved.name}」，后续可直接点击复用。`);
      await loadPromptPresets();
    } catch (err) {
      setScreenshotError(err instanceof ApiError ? err.message : '保存自定义规则失败');
    } finally {
      setPromptSaving(false);
    }
  };

  const handleUsePromptPreset = (preset: AiPromptPreset, mode: 'replace' | 'append') => {
    setPromptFeedback(null);
    if (mode === 'replace') {
      setCustomPrompt(preset.content);
      setPromptPresetName(preset.name);
    } else {
      setCustomPrompt((prev) => {
        const trimmed = prev.trim();
        return trimmed ? `${trimmed}\n${preset.content}` : preset.content;
      });
    }
  };

  const handleDeletePromptPreset = async (id: string) => {
    setPromptFeedback(null);
    try {
      await api.deletePromptPreset(id);
      await loadPromptPresets();
    } catch (err) {
      setScreenshotError(err instanceof ApiError ? err.message : '删除历史规则失败');
    }
  };

  const handleTestLlmApi = async () => {
    setLlmTestResult(null);
    setLlmTestError(null);
    setTestingLlm(true);
    try {
      const result = await api.testLlmConnection();
      setLlmTestResult(result);
    } catch (err) {
      setLlmTestError(err instanceof ApiError ? err.message : 'API Key 测试失败');
    } finally {
      setTestingLlm(false);
    }
  };

  const handleRecognizeScreenshot = async () => {
    setScreenshotError(null);
    setScreenshotSuccess(null);
    setPromptFeedback(null);
    if (!imageDataUrl) {
      setScreenshotError('请先选择 PNG、JPEG 或 WebP 格式的账单截图');
      return;
    }

    setRecognizing(true);
    try {
      const res = await api.recognizeScreenshot({
        imageBase64DataUrl: imageDataUrl,
        fileName: imageFileName || 'screenshot.png',
        defaultAccountId: defaultAccountId || null,
        customPrompt: customPrompt.trim() || undefined,
        savePromptToHistory: savePromptOnRecognize,
        promptPresetName: promptPresetName.trim() || undefined,
      });
      setScreenshotSuccess(
        `已识别 ${res.items.length} 条记录，已加入下方「待确认清单」（确认入账前不会影响正式账本）。`,
      );
      await Promise.all([loadPending(), loadPromptPresets()]);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'LLM_NOT_CONFIGURED') {
        setScreenshotError(
          '尚未配置大模型识图 API（Base URL / API Key / 模型名），请先前往「分类、账户与 AI 设置」完成配置。',
        );
      } else {
        setScreenshotError(err instanceof ApiError ? err.message : '截图识别失败');
      }
    } finally {
      setRecognizing(false);
    }
  };

  const handleRecognizeDocument = async () => {
    setScreenshotError(null);
    setScreenshotSuccess(null);
    setPromptFeedback(null);
    const trimmed = documentText.trim();
    if (!trimmed) {
      setScreenshotError('请先选择 CSV/文本文档，或在文本框中粘贴账单内容');
      return;
    }

    setRecognizing(true);
    try {
      const res = await api.recognizeDocument({
        content: trimmed,
        fileName: documentFileName || 'text-statement.csv',
        defaultAccountId: defaultAccountId || null,
        customPrompt: customPrompt.trim() || undefined,
        savePromptToHistory: savePromptOnRecognize,
        promptPresetName: promptPresetName.trim() || undefined,
      });
      const chunkNote =
        res.chunkCount && res.chunkCount > 1 ? `分 ${res.chunkCount} 批` : '';
      setScreenshotSuccess(
        `已${chunkNote}从文档识别 ${res.items.length} 条记录，已加入下方「待确认清单」（确认入账前不会影响正式账本）。`,
      );
      await Promise.all([loadPending(), loadPromptPresets()]);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'LLM_NOT_CONFIGURED') {
        setScreenshotError(
          '尚未配置大模型 API（Base URL / API Key / 模型名），请先前往「分类、账户与 AI 设置」完成配置。',
        );
      } else {
        setScreenshotError(err instanceof ApiError ? err.message : '文档识别失败');
      }
    } finally {
      setRecognizing(false);
    }
  };

  const updateDraft = (itemId: string, patch: Partial<PendingDraft>) => {
    setDrafts((prev) => {
      const current = prev[itemId];
      if (!current) return prev;
      return {
        ...prev,
        [itemId]: {
          ...current,
          ...patch,
          dirty: true,
        },
      };
    });
  };

  const flushDraftPatch = async (item: PendingImportItem, draft: PendingDraft) => {
    const amountCents = parseDecimalToCents(draft.amount);
    if (amountCents === null || amountCents <= 0) {
      throw new Error(`「${draft.merchant || item.id}」的金额必须大于 0`);
    }

    const patch: UpdatePendingItemInput = {
      type: draft.type,
      transferKind: draft.type === 'transfer' ? draft.transferKind : null,
      occurredAt: fromDatetimeLocalValue(draft.occurredAt),
      amountCents,
      currency: draft.currency.trim().toUpperCase() || 'CNY',
      sourceAccountId: draft.sourceAccountId || null,
      targetAccountId: draft.type === 'transfer' ? draft.targetAccountId || null : null,
      categoryId: draft.type === 'transfer' ? null : draft.categoryId || null,
      merchant: draft.merchant,
      note: draft.note,
    };

    const updated = await api.updatePendingItem(item.id, patch);
    setDrafts((prev) => ({
      ...prev,
      [item.id]: {
        ...draft,
        dirty: false,
      },
    }));
    return updated;
  };

  const getPendingItemIssue = (item: PendingImportItem, draft: PendingDraft): string | null => {
    const amountCents = parseDecimalToCents(draft.amount);
    if (amountCents === null || amountCents <= 0) {
      return '金额必须大于 0';
    }
    if (!draft.sourceAccountId) {
      return draft.type === 'transfer' ? '缺少转出账户' : '缺少账户';
    }
    if (draft.type === 'transfer') {
      if (!draft.targetAccountId) {
        return '转账缺少转入账户（请选择转入账户，或改为支出/收入）';
      }
      if (draft.targetAccountId === draft.sourceAccountId) {
        return '转出账户与转入账户不能相同';
      }
      const sourceAcc = accountById.get(draft.sourceAccountId);
      const targetAcc = accountById.get(draft.targetAccountId);
      if (sourceAcc && targetAcc && sourceAcc.currency !== targetAcc.currency) {
        return `转账两端账户币种不一致（${sourceAcc.currency} → ${targetAcc.currency}）`;
      }
    }
    return null;
  };

  const incompleteItemIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of pendingItems) {
      const draft = drafts[item.id] ?? createDraftFromItem(item);
      if (getPendingItemIssue(item, draft) !== null) {
        set.add(item.id);
      }
    }
    return set;
  }, [pendingItems, drafts, accountById]);

  useEffect(() => {
    if (pendingFilterMode === 'incomplete' && incompleteItemIds.size === 0) {
      setPendingFilterMode('all');
    }
  }, [pendingFilterMode, incompleteItemIds]);

  const handleConfirmItem = async (item: PendingImportItem) => {
    const draft = drafts[item.id] ?? createDraftFromItem(item);
    setPendingActionError(null);
    setPendingActionNotice(null);

    const issue = getPendingItemIssue(item, draft);
    if (issue) {
      setPendingActionError(`无法确认入账：${issue}。`);
      return;
    }

    setBusyItemId(item.id);
    try {
      if (draft.dirty) {
        await flushDraftPatch(item, draft);
      }
      const res = await api.confirmPendingItem(item.id, {
        rememberRule: draft.rememberRule,
        approveNewCategory: draft.categoryId ? false : draft.approveNewCategory,
      });

      const extras: string[] = [];
      if (res.createdCategory) {
        extras.push(`已自动创建新分类「${res.createdCategory.name}」`);
      }
      if (res.updatedRule) {
        extras.push(`已记录分类纠偏规则`);
      }
      setPendingActionNotice(
        `已确认入账 1 条流水${extras.length > 0 ? `（${extras.join('，')}）` : ''}。`,
      );
      await onDataMutated();
      await loadPending();
    } catch (err) {
      setPendingActionError(err instanceof Error ? err.message : '确认入账失败');
    } finally {
      setBusyItemId(null);
    }
  };

  const handleRejectItem = async (itemId: string) => {
    setPendingActionError(null);
    setPendingActionNotice(null);
    setBusyItemId(itemId);
    try {
      await api.rejectPendingItem(itemId);
      setPendingActionNotice('已忽略并移除该条待确认记录。');
      await loadPending();
    } catch (err) {
      setPendingActionError(err instanceof ApiError ? err.message : '移除待确认记录失败');
    } finally {
      setBusyItemId(null);
    }
  };

  const handleConfirmBatch = async (batchId: string): Promise<boolean> => {
    setPendingActionError(null);
    setPendingActionNotice(null);
    const batchItems = pendingItems.filter((item) => item.batchId === batchId);
    if (batchItems.length === 0) return true;

    const problematic: Array<{ item: PendingImportItem; draft: PendingDraft; issue: string }> = [];
    for (const item of batchItems) {
      const draft = drafts[item.id] ?? createDraftFromItem(item);
      const issue = getPendingItemIssue(item, draft);
      if (issue) {
        problematic.push({ item, draft, issue });
      }
    }

    if (problematic.length > 0) {
      const first = problematic[0]!;
      const label =
        first.draft.merchant.trim() ||
        first.draft.note.trim() ||
        formatDisplayDateTime(first.item.occurredAt);
      setPendingFilterMode('incomplete');
      setPendingActionError(
        `有 ${problematic.length} 条记录需补全后再入账（例如「${label}」：${first.issue}）。已自动筛选出需补全的记录，请补全转入账户或调整交易类型后重试。`,
      );
      return false;
    }

    setBusyBatchId(batchId);
    try {
      const itemOptions: Record<string, { rememberRule?: boolean; approveNewCategory?: boolean }> =
        {};
      for (const item of batchItems) {
        const draft = drafts[item.id] ?? createDraftFromItem(item);
        if (draft.dirty) {
          await flushDraftPatch(item, draft);
        }
        itemOptions[item.id] = {
          rememberRule: draft.rememberRule,
          approveNewCategory: draft.categoryId ? false : draft.approveNewCategory,
        };
      }
      const res = await api.confirmPendingBatch(batchId, { itemOptions });
      setPendingActionNotice(`已批量确认入账 ${res.confirmedItems.length} 条流水。`);
      await onDataMutated();
      await loadPending();
      return true;
    } catch (err) {
      setPendingActionError(err instanceof Error ? err.message : '批量确认失败');
      return false;
    } finally {
      setBusyBatchId(null);
    }
  };

  const handleConfirmAllPending = async () => {
    const batchIds = Array.from(new Set(pendingItems.map((i) => i.batchId)));
    for (const bid of batchIds) {
      const ok = await handleConfirmBatch(bid);
      if (!ok) {
        break;
      }
    }
  };

  const handleSuishoujiFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setSuishoujiError(null);
    setSuishoujiSummary(null);
    setSuishoujiFileName(file.name);
    setSuishoujiImporting(true);

    try {
      const dataUrl = await readFileAsDataUrl(file);
      const commaIndex = dataUrl.indexOf(',');
      const contentBase64 = commaIndex >= 0 ? dataUrl.slice(commaIndex + 1) : dataUrl;
      const summary = await api.importSuishouji({
        fileName: file.name,
        contentBase64,
        skipDuplicates: true,
      });
      setSuishoujiSummary(summary);
      await onDataMutated();
    } catch (err) {
      setSuishoujiError(err instanceof ApiError ? err.message : '随手记账本导入失败');
    } finally {
      setSuishoujiImporting(false);
      e.target.value = '';
    }
  };

  const batchById = useMemo(() => new Map(batches.map((b) => [b.id, b])), [batches]);
  const displayedPendingItems = useMemo(
    () =>
      pendingFilterMode === 'incomplete'
        ? pendingItems.filter((item) => incompleteItemIds.has(item.id))
        : pendingItems,
    [pendingItems, pendingFilterMode, incompleteItemIds],
  );
  const groupedByBatch = useMemo(() => {
    const map = new Map<string, PendingImportItem[]>();
    for (const item of displayedPendingItems) {
      const list = map.get(item.batchId) ?? [];
      list.push(item);
      map.set(item.batchId, list);
    }
    return Array.from(map.entries());
  }, [displayedPendingItems]);

  return (
    <div className="view-stack" data-testid="import-pending-view">
      <div className="page-header">
        <div>
          <h1 className="page-title">智能识图与导入</h1>
          <p className="page-subtitle">
            支持 AI 解析账单截图、CSV 及各类文本流水（支持自定义规则与历史复用），也支持随手记 Excel 一键导入，先核对再入账。
          </p>
        </div>
      </div>

      {/* Section 1: AI Bill Import (Screenshot & CSV/Text Document) */}
      <section className="card section-card" data-testid="ai-screenshot-section">
        <div className="section-header">
          <div>
            <h2 className="section-title">AI 智能账单导入</h2>
            <p className="section-desc">
              上传账单截图（PNG / JPEG / WebP）或银行/支付平台导出的 CSV、TXT、TSV、Markdown、JSON 等文本文档，可附加自定义规则给 AI 精准归类。
            </p>
          </div>
          <div className="section-header-actions">
            <button
              type="button"
              data-testid="test-llm-api-btn"
              className="btn btn-secondary btn-sm"
              disabled={testingLlm}
              onClick={handleTestLlmApi}
            >
              {testingLlm ? '测试中...' : '测试 API Key'}
            </button>
            <div className="segmented-tabs segmented-tabs-sm" role="tablist" aria-label="AI导入输入方式">
              <button
                type="button"
                data-testid="ai-import-mode-screenshot"
                className={`segmented-tab ${aiImportMode === 'screenshot' ? 'is-active' : ''}`}
                onClick={() => {
                  setAiImportMode('screenshot');
                  setScreenshotError(null);
                }}
              >
                账单截图
              </button>
              <button
                type="button"
                data-testid="ai-import-mode-document"
                className={`segmented-tab ${aiImportMode === 'document' ? 'is-active' : ''}`}
                onClick={() => {
                  setAiImportMode('document');
                  setScreenshotError(null);
                }}
              >
                CSV / 文本
              </button>
            </div>
          </div>
        </div>

        {llmTestResult && (
          <div className="alert alert-success" data-testid="llm-test-result">
            <strong>API Key 测试通过：</strong>
            模型 <code>{llmTestResult.model}</code> 连通正常（耗时{' '}
            <span className="tabular-nums">{llmTestResult.latencyMs} ms</span>
            {llmTestResult.replyPreview ? ` · 响应：${llmTestResult.replyPreview}` : ''}）。
          </div>
        )}

        {llmTestError && (
          <div className="alert alert-error" data-testid="llm-test-error" role="alert">
            <div className="alert-row">
              <div>
                <strong>API Key 测试失败：</strong>
                {llmTestError}
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={onNavigateToSettings}
              >
                前往检查配置
              </button>
            </div>
          </div>
        )}

        {!llmConfigured && (
          <div className="alert alert-warning" data-testid="llm-not-configured-banner">
            <div className="alert-row">
              <div>
                <strong>尚未配置大模型 API：</strong>
                请先在设置中填写 API Base URL、API Key 与模型名称（如{' '}
                <code>gpt-4o-mini</code> / <code>qwen-vl-max</code>）。
              </div>
              <button
                type="button"
                data-testid="goto-llm-settings-btn"
                className="btn btn-secondary btn-sm"
                onClick={onNavigateToSettings}
              >
                前往配置 API
              </button>
            </div>
          </div>
        )}

        {aiImportMode === 'screenshot' ? (
          <div className="upload-grid">
            <div className="upload-controls">
              <div className="field-group">
                <label htmlFor="screenshot-file-input" className="field-label">
                  选择账单截图
                </label>
                <input
                  id="screenshot-file-input"
                  data-testid="screenshot-file-input"
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="file-input-control"
                  onChange={handleImageFileChange}
                />
              </div>

              <div className="field-group">
                <label htmlFor="screenshot-default-account" className="field-label">
                  默认匹配账户（可选兜底）
                </label>
                <select
                  id="screenshot-default-account"
                  data-testid="screenshot-default-account"
                  className="input-control"
                  value={defaultAccountId}
                  onChange={(e) => setDefaultAccountId(e.target.value)}
                >
                  <option value="">自动根据账单或自定义规则匹配</option>
                  {activeAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.name} ({acc.currency})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {imageDataUrl && (
              <div className="screenshot-preview-box">
                <img
                  src={imageDataUrl}
                  alt="待识别账单截图预览"
                  data-testid="screenshot-preview"
                  className="screenshot-preview-img"
                />
              </div>
            )}
          </div>
        ) : (
          <div className="document-upload-stack" data-testid="document-import-panel">
            <div className="form-grid-2">
              <div className="field-group">
                <label htmlFor="document-file-input" className="field-label">
                  选择 CSV 或文本文档（自动识别 UTF-8 / GBK 编码）
                </label>
                <input
                  id="document-file-input"
                  data-testid="document-file-input"
                  type="file"
                  accept=".csv,.tsv,.txt,.md,.json,.log,text/csv,text/plain,text/markdown,application/json"
                  className="file-input-control"
                  onChange={handleDocumentFileChange}
                />
              </div>

              <div className="field-group">
                <label htmlFor="screenshot-default-account" className="field-label">
                  默认匹配账户（可选兜底）
                </label>
                <select
                  id="screenshot-default-account"
                  data-testid="screenshot-default-account"
                  className="input-control"
                  value={defaultAccountId}
                  onChange={(e) => setDefaultAccountId(e.target.value)}
                >
                  <option value="">自动根据文档或自定义规则匹配</option>
                  {activeAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.name} ({acc.currency})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="field-group">
              <div className="field-label-row">
                <label htmlFor="document-text-input" className="field-label">
                  账单文本内容（上传文件后自动填入，也可直接粘贴 CSV / 文本）
                </label>
                {documentText && (
                  <span className="cell-sub tabular-nums" data-testid="document-text-stats">
                    {documentFileName ? `${documentFileName}` : '手动粘贴'}
                    {documentEncoding ? ` · ${documentEncoding}` : ''} ·{' '}
                    {documentText.split(/\r?\n/).length} 行 / {documentText.length} 字符
                    {documentText.split(/\r?\n/).length > 16 ? ' · 自动分批防截断' : ''}
                  </span>
                )}
              </div>
              <textarea
                id="document-text-input"
                data-testid="document-text-input"
                rows={6}
                className="input-control textarea-control textarea-mono"
                placeholder={'日期,交易对方,收支,金额,备注\n2026-02-10 12:30,星巴克,支出,38.00,拿铁'}
                value={documentText}
                onChange={(e) => setDocumentText(e.target.value)}
              />
            </div>
          </div>
        )}

        {/* Custom AI Prompt / Rules & Saved History */}
        <div className="ai-prompt-box" data-testid="ai-custom-prompt-panel">
          <div className="field-label-row">
            <label htmlFor="ai-custom-prompt-input" className="field-label">
              给 AI 的自定义规则 / 备注（可选，识别时优先遵循）
            </label>
            <label className="checkbox-label checkbox-label-compact">
              <input
                type="checkbox"
                data-testid="save-prompt-on-recognize"
                checked={savePromptOnRecognize}
                onChange={(e) => setSavePromptOnRecognize(e.target.checked)}
              />
              <span>识别时自动保存到历史规则</span>
            </label>
          </div>

          <textarea
            id="ai-custom-prompt-input"
            data-testid="ai-custom-prompt-input"
            rows={3}
            className="input-control textarea-control"
            placeholder="例如：这个文件是关于招商银行储蓄卡的；付款给星辰物业属于居家物业/物业费；向本人支付宝转账属于内部转账。"
            value={customPrompt}
            onChange={(e) => setCustomPrompt(e.target.value)}
          />

          <div className="ai-prompt-save-row">
            <input
              type="text"
              data-testid="ai-prompt-name-input"
              className="input-control ai-prompt-name-input"
              placeholder="规则名称（选填，留空自动从内容生成）"
              value={promptPresetName}
              onChange={(e) => setPromptPresetName(e.target.value)}
            />
            <button
              type="button"
              data-testid="save-ai-prompt-btn"
              className="btn btn-secondary btn-sm"
              disabled={promptSaving || !customPrompt.trim()}
              onClick={handleSavePromptPreset}
            >
              {promptSaving ? '保存中...' : '保存为常用规则'}
            </button>
            {customPrompt && (
              <button
                type="button"
                data-testid="clear-ai-prompt-btn"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setCustomPrompt('');
                  setPromptPresetName('');
                  setPromptFeedback(null);
                }}
              >
                清空规则
              </button>
            )}
          </div>

          {promptFeedback && (
            <div className="alert alert-success" data-testid="ai-prompt-feedback">
              {promptFeedback}
            </div>
          )}

          {promptPresets.length > 0 && (
            <div className="ai-prompt-history" data-testid="ai-prompt-history-list">
              <div className="field-label">历史与已保存规则（点击复用）</div>
              <div className="prompt-preset-list">
                {promptPresets.map((preset) => (
                  <div
                    key={preset.id}
                    className="prompt-preset-card"
                    data-testid={`ai-prompt-preset-${preset.id}`}
                  >
                    <div className="prompt-preset-body">
                      <div className="prompt-preset-head">
                        <strong className="prompt-preset-name">{preset.name}</strong>
                        {preset.useCount > 0 && (
                          <span className="badge badge-neutral tabular-nums">
                            已用 {preset.useCount} 次
                          </span>
                        )}
                      </div>
                      <div className="prompt-preset-preview">{preset.content}</div>
                    </div>
                    <div className="prompt-preset-actions">
                      <button
                        type="button"
                        data-testid={`use-ai-prompt-${preset.id}`}
                        className="btn btn-xs btn-secondary"
                        onClick={() => handleUsePromptPreset(preset, 'replace')}
                      >
                        选用
                      </button>
                      <button
                        type="button"
                        data-testid={`append-ai-prompt-${preset.id}`}
                        className="btn btn-xs btn-ghost"
                        onClick={() => handleUsePromptPreset(preset, 'append')}
                      >
                        追加
                      </button>
                      <button
                        type="button"
                        data-testid={`delete-ai-prompt-${preset.id}`}
                        className="btn btn-xs btn-danger-ghost"
                        onClick={() => handleDeletePromptPreset(preset.id)}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="upload-action-row">
          {aiImportMode === 'screenshot' ? (
            <>
              <button
                type="button"
                data-testid="recognize-screenshot-btn"
                className="btn btn-primary"
                disabled={recognizing || !imageDataUrl}
                onClick={handleRecognizeScreenshot}
              >
                {recognizing ? '正在识别账单...' : '开始识别'}
              </button>
              {imageFileName ? <span className="cell-sub">{imageFileName}</span> : null}
            </>
          ) : (
            <>
              <button
                type="button"
                data-testid="recognize-document-btn"
                className="btn btn-primary"
                disabled={recognizing || !documentText.trim()}
                onClick={handleRecognizeDocument}
              >
                {recognizing ? '正在分批识别文档...' : '开始识别文档'}
              </button>
              {documentText && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setDocumentText('');
                    setDocumentFileName('');
                    setDocumentEncoding('');
                  }}
                >
                  清空文档
                </button>
              )}
            </>
          )}
        </div>

        {screenshotError && (
          <div className="alert alert-error" data-testid="screenshot-error" role="alert">
            {screenshotError}
          </div>
        )}
        {screenshotSuccess && (
          <div className="alert alert-success" data-testid="screenshot-success">
            {screenshotSuccess}
          </div>
        )}
      </section>

      {/* Section 2: Pending Queue */}
      <section className="card section-card" data-testid="pending-queue-section">
        <div className="section-header">
          <div className="pending-title-wrap">
            <h2 className="section-title">待确认清单</h2>
            <span className="badge badge-ai tabular-nums" data-testid="pending-count-badge">
              待确认 {pendingItems.length} 笔
            </span>
            {incompleteItemIds.size > 0 && (
              <span
                className="badge badge-memory tabular-nums"
                data-testid="pending-incomplete-badge"
              >
                需补全 {incompleteItemIds.size} 笔
              </span>
            )}
          </div>
          {pendingItems.length > 0 && (
            <div className="section-header-actions">
              {incompleteItemIds.size > 0 && (
                <div className="segmented-tabs segmented-tabs-sm" role="tablist" aria-label="待确认筛选">
                  <button
                    type="button"
                    data-testid="pending-filter-all"
                    className={`segmented-tab ${pendingFilterMode === 'all' ? 'is-active' : ''}`}
                    onClick={() => setPendingFilterMode('all')}
                  >
                    全部 ({pendingItems.length})
                  </button>
                  <button
                    type="button"
                    data-testid="pending-filter-incomplete"
                    className={`segmented-tab ${
                      pendingFilterMode === 'incomplete' ? 'is-active' : ''
                    }`}
                    onClick={() => setPendingFilterMode('incomplete')}
                  >
                    仅看需补全 ({incompleteItemIds.size})
                  </button>
                </div>
              )}
              <button
                type="button"
                data-testid="confirm-all-pending-btn"
                className="btn btn-primary btn-sm"
                disabled={busyBatchId !== null}
                onClick={handleConfirmAllPending}
              >
                {busyBatchId ? '批量入账中...' : '全部确认入账'}
              </button>
            </div>
          )}
        </div>

        <div className="isolation-banner" data-testid="pending-isolation-banner">
          <strong>隔离保护提示：</strong>确认入账前不会影响正式账本与收支统计。您可以核对金额、修改分类或批准 AI 建议的新分类。
        </div>

        {pendingActionError && (
          <div className="alert alert-error" data-testid="pending-action-error" role="alert">
            {pendingActionError}
          </div>
        )}
        {pendingActionNotice && (
          <div className="alert alert-success">{pendingActionNotice}</div>
        )}

        {pendingLoading && pendingItems.length === 0 ? (
          <p className="muted-text">正在加载待确认清单...</p>
        ) : pendingItems.length === 0 ? (
          <div className="empty-state" data-testid="pending-empty">
            <p className="empty-title">暂无待确认流水</p>
            <p className="empty-desc">上传账单截图点击「开始识别」后，识别结果会出现在此处等待您的核对。</p>
          </div>
        ) : (
          <div className="pending-batches-stack">
            {groupedByBatch.map(([batchId, items]) => {
              const batch = batchById.get(batchId);
              const totalBatchCount = pendingItems.filter((i) => i.batchId === batchId).length;
              return (
                <div key={batchId} className="pending-batch-group">
                  <div className="pending-batch-header">
                    <div className="pending-batch-meta">
                      <span className="batch-label">{batch?.sourceLabel ?? '截图识别批次'}</span>
                      <span className="cell-sub tabular-nums">
                        {batch?.modelUsed ? `模型：${batch.modelUsed} · ` : ''}
                        {batch?.createdAt ? formatDisplayDateTime(batch.createdAt) : ''}
                      </span>
                    </div>
                    <button
                      type="button"
                      data-testid={`confirm-batch-${batchId}`}
                      className="btn btn-secondary btn-sm"
                      disabled={busyBatchId === batchId}
                      onClick={() => handleConfirmBatch(batchId)}
                    >
                      {busyBatchId === batchId
                        ? '确认中...'
                        : `本批全部确认入账 (${totalBatchCount})`}
                    </button>
                  </div>

                  <div className="pending-items-list">
                    {items.map((item) => {
                      const draft = drafts[item.id] ?? createDraftFromItem(item);
                      const isBusy = busyItemId === item.id || busyBatchId === batchId;
                      const itemIssue = getPendingItemIssue(item, draft);

                      return (
                        <article
                          key={item.id}
                          className={`pending-item-card ${itemIssue ? 'is-incomplete' : ''}`}
                          data-testid={`pending-item-${item.id}`}
                        >
                          <div className="pending-item-badges">
                            <span className={`badge badge-tx-${draft.type}`}>
                              {txTypeLabel(draft.type, draft.transferKind)}
                            </span>

                            {itemIssue && (
                              <span
                                className="badge badge-expense"
                                data-testid={`pending-item-issue-${item.id}`}
                              >
                                需补全：{itemIssue}
                              </span>
                            )}

                            {item.categoryResolution === 'correction_memory' && (
                              <span
                                className="badge badge-memory"
                                data-testid={`correction-memory-badge-${item.id}`}
                              >
                                已命中纠偏记忆
                              </span>
                            )}

                            {item.suggestedNewCategory && (
                              <span
                                className="badge badge-new-category"
                                data-testid={`suggested-new-category-badge-${item.id}`}
                              >
                                建议新增分类：{item.suggestedNewCategory.parentName} &gt;{' '}
                                {item.suggestedNewCategory.childName}
                              </span>
                            )}

                            {item.confidence !== null && (
                              <span className="badge badge-neutral tabular-nums">
                                置信度 {Math.round(item.confidence * 100)}%
                              </span>
                            )}

                            {(item.accountHint || item.targetAccountHint) && (
                              <span className="cell-sub">
                                识别账户提示：{item.accountHint || '无'}
                                {item.targetAccountHint ? ` → ${item.targetAccountHint}` : ''}
                              </span>
                            )}
                          </div>

                          <div className="pending-edit-grid">
                            <div className="field-group">
                              <label className="field-label">交易类型</label>
                              <select
                                data-testid={`pending-type-${item.id}`}
                                className="input-control"
                                value={draft.type}
                                onChange={(e) => {
                                  const nextType = e.target.value as 'expense' | 'income' | 'transfer';
                                  updateDraft(item.id, {
                                    type: nextType,
                                    categoryId: nextType === 'transfer' ? '' : draft.categoryId,
                                  });
                                }}
                              >
                                <option value="expense">支出</option>
                                <option value="income">收入</option>
                                <option value="transfer">内部转账 / 还款</option>
                              </select>
                            </div>

                            <div className="field-group">
                              <label className="field-label">金额 ({draft.currency})</label>
                              <input
                                data-testid={`pending-amount-${item.id}`}
                                type="text"
                                inputMode="decimal"
                                className="input-control tabular-nums"
                                value={draft.amount}
                                onChange={(e) => updateDraft(item.id, { amount: e.target.value })}
                              />
                            </div>

                            <div className="field-group">
                              <label className="field-label">日期时间</label>
                              <input
                                data-testid={`pending-occurred-at-${item.id}`}
                                type="datetime-local"
                                className="input-control tabular-nums"
                                value={draft.occurredAt}
                                onChange={(e) =>
                                  updateDraft(item.id, { occurredAt: e.target.value })
                                }
                              />
                            </div>

                            <div className="field-group">
                              <label className="field-label">
                                {draft.type === 'transfer' ? '转出账户' : '账户'}
                              </label>
                              <select
                                data-testid={`pending-source-account-${item.id}`}
                                className={`input-control ${!draft.sourceAccountId ? 'is-missing' : ''}`}
                                value={draft.sourceAccountId}
                                onChange={(e) =>
                                  updateDraft(item.id, { sourceAccountId: e.target.value })
                                }
                              >
                                <option value="">请选择账户（必填）</option>
                                {activeAccounts.map((acc) => (
                                  <option key={acc.id} value={acc.id}>
                                    {acc.name} ({acc.currency})
                                  </option>
                                ))}
                              </select>
                            </div>

                            {draft.type === 'transfer' ? (
                              <>
                                <div className="field-group">
                                  <label className="field-label">转入账户（必填）</label>
                                  <select
                                    data-testid={`pending-target-account-${item.id}`}
                                    className={`input-control ${
                                      !draft.targetAccountId ||
                                      draft.targetAccountId === draft.sourceAccountId
                                        ? 'is-missing'
                                        : ''
                                    }`}
                                    value={draft.targetAccountId}
                                    onChange={(e) => {
                                      const targetId = e.target.value;
                                      const targetAcc = accountById.get(targetId);
                                      updateDraft(item.id, {
                                        targetAccountId: targetId,
                                        transferKind:
                                          targetAcc?.accountGroup === 'liability'
                                            ? 'repayment'
                                            : 'standard',
                                      });
                                    }}
                                  >
                                    <option value="">请选择目标账户</option>
                                    {activeAccounts
                                      .filter((a) => a.id !== draft.sourceAccountId)
                                      .map((acc) => (
                                        <option key={acc.id} value={acc.id}>
                                          {acc.name} ({acc.currency})
                                        </option>
                                      ))}
                                  </select>
                                </div>
                                <div className="field-group">
                                  <label className="field-label">转账性质</label>
                                  <select
                                    data-testid={`pending-transfer-kind-${item.id}`}
                                    className="input-control"
                                    value={draft.transferKind}
                                    onChange={(e) =>
                                      updateDraft(item.id, {
                                        transferKind: e.target.value as TransferKind,
                                      })
                                    }
                                  >
                                    <option value="standard">标准账户互转</option>
                                    <option value="repayment">还款转账</option>
                                  </select>
                                </div>
                              </>
                            ) : (
                              <div className="field-group">
                                <label className="field-label">分类</label>
                                <CategorySelect
                                  testId={`pending-category-${item.id}`}
                                  className="input-control"
                                  value={draft.categoryId}
                                  onChange={(catId) =>
                                    updateDraft(item.id, {
                                      categoryId: catId,
                                      approveNewCategory:
                                        catId === '' && item.suggestedNewCategory !== null,
                                    })
                                  }
                                  categories={categories}
                                  txType={draft.type}
                                  emptyLabel={
                                    item.suggestedNewCategory
                                      ? `采纳新分类：${item.suggestedNewCategory.parentName} > ${item.suggestedNewCategory.childName}`
                                      : '未分类'
                                  }
                                />
                              </div>
                            )}

                            <div className="field-group">
                              <label className="field-label">商家</label>
                              <input
                                data-testid={`pending-merchant-${item.id}`}
                                type="text"
                                className="input-control"
                                value={draft.merchant}
                                onChange={(e) => updateDraft(item.id, { merchant: e.target.value })}
                              />
                            </div>

                            <div className="field-group">
                              <label className="field-label">备注</label>
                              <input
                                data-testid={`pending-note-${item.id}`}
                                type="text"
                                className="input-control"
                                value={draft.note}
                                onChange={(e) => updateDraft(item.id, { note: e.target.value })}
                              />
                            </div>
                          </div>

                          {item.rawText && (
                            <div className="pending-raw-text">
                              <span className="cell-sub">OCR 原始文本：{item.rawText}</span>
                            </div>
                          )}

                          <div className="pending-item-footer">
                            <div className="pending-toggles">
                              {draft.type !== 'transfer' && (
                                <label className="checkbox-label">
                                  <input
                                    type="checkbox"
                                    data-testid={`remember-rule-${item.id}`}
                                    checked={draft.rememberRule}
                                    onChange={(e) =>
                                      updateDraft(item.id, { rememberRule: e.target.checked })
                                    }
                                  />
                                  <span>记住此分类纠偏</span>
                                </label>
                              )}

                              {draft.type !== 'transfer' &&
                                item.suggestedNewCategory &&
                                !draft.categoryId && (
                                  <label className="checkbox-label">
                                    <input
                                      type="checkbox"
                                      data-testid={`approve-new-category-${item.id}`}
                                      checked={draft.approveNewCategory}
                                      onChange={(e) =>
                                        updateDraft(item.id, {
                                          approveNewCategory: e.target.checked,
                                        })
                                      }
                                    />
                                    <span>
                                      确认时自动创建分类「{item.suggestedNewCategory.parentName} &gt;{' '}
                                      {item.suggestedNewCategory.childName}」
                                    </span>
                                  </label>
                                )}
                            </div>

                            <div className="pending-item-actions">
                              <button
                                type="button"
                                data-testid={`reject-pending-${item.id}`}
                                className="btn btn-danger-ghost btn-sm"
                                disabled={isBusy}
                                onClick={() => handleRejectItem(item.id)}
                              >
                                忽略删除
                              </button>
                              <button
                                type="button"
                                data-testid={`confirm-pending-${item.id}`}
                                className="btn btn-primary btn-sm"
                                disabled={isBusy}
                                onClick={() => handleConfirmItem(item)}
                              >
                                {busyItemId === item.id ? '入账中...' : '确认入账'}
                              </button>
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 3: Suishouji Historical Excel Import */}
      <section className="card section-card" data-testid="suishouji-import-section">
        <div className="section-header">
          <div>
            <h2 className="section-title">随手记历史账本导入</h2>
            <p className="section-desc">
              支持随手记 5 Sheet 导出文件（支出、收入、转账、余额变更、负债变更）及 ClearFlow 导出文件（.xlsx），自动去重并精确保留多币种及分值。
            </p>
          </div>
        </div>

        <div className="suishouji-upload-row">
          <label htmlFor="suishouji-file-input" className="field-label sr-only">
            选择随手记 Excel 文件
          </label>
          <input
            id="suishouji-file-input"
            data-testid="suishouji-file-input"
            type="file"
            accept=".xlsx"
            className="file-input-control"
            disabled={suishoujiImporting}
            onChange={handleSuishoujiFileChange}
          />
          {suishoujiImporting && (
            <span className="badge badge-transfer" data-testid="suishouji-importing-status">
              正在解析并导入 {suishoujiFileName}...
            </span>
          )}
        </div>

        {suishoujiError && (
          <div className="alert alert-error" data-testid="suishouji-import-error" role="alert">
            {suishoujiError}
          </div>
        )}

        {suishoujiSummary && (
          <div className="import-summary-box" data-testid="suishouji-import-result">
            <div className="import-summary-head">
              <strong>导入完成（{suishoujiFileName}）</strong>
              <span className="tabular-nums">
                新增入账 <strong>{suishoujiSummary.totalImported}</strong> 笔 · 跳过重复{' '}
                <strong>{suishoujiSummary.skippedCount}</strong> 笔
              </span>
            </div>
            <div className="import-type-grid">
              {IMPORT_TYPE_ORDER.map((typeKey) => {
                const stat = suishoujiSummary.byType[typeKey];
                const currencies = Object.entries(stat.byCurrency);
                return (
                  <div key={typeKey} className="import-type-card">
                    <div className="import-type-top">
                      <span className={`badge badge-tx-${typeKey}`}>
                        {txTypeLabel(typeKey)}
                      </span>
                      <span className="tabular-nums font-semibold">{stat.count} 笔</span>
                    </div>
                    <div className="import-type-currencies tabular-nums">
                      {currencies.length === 0 ? (
                        <span className="cell-sub">0.00</span>
                      ) : (
                        currencies.map(([cur, curStat]) => (
                          <div key={cur} className="currency-line">
                            <span>{cur}</span>
                            <span>
                              {formatCents(curStat.sumCents, cur)} ({curStat.count}笔)
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
