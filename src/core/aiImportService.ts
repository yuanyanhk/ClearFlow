import {
  CORRECTION_PRIORITY,
  matchCorrectionRule,
  normalizeFeatureSignature,
  normalizeMerchant,
} from './correctionMatcher.ts';
import { chunkDocumentContent, splitDocumentChunkInHalf } from './documentChunker.ts';
import type { DocumentChunk } from './documentChunker.ts';
import { normalizeCurrency, normalizeDateTime, parseAmountToCents } from './money.ts';
import { isOpenRouterBaseUrl } from './openRouter.ts';
import { SystemClock, UuidGenerator } from './ports.ts';
import type {
  Clock,
  IdGenerator,
  LedgerStores,
  LlmVisionTransport,
  OpenRouterProviderRouting,
  StorageUnitOfWork,
} from './ports.ts';
import { ClearFlowError } from './types.ts';
import type {
  Account,
  AiPromptPreset,
  Category,
  CategoryCorrectionRule,
  CategoryResolution,
  CategoryType,
  ConfirmPendingBatchResult,
  ConfirmPendingItemInput,
  ConfirmPendingItemResult,
  CorrectionMatchType,
  LlmSettings,
  LlmSettingsPublic,
  PendingImportBatch,
  PendingImportItem,
  PendingImportsResult,
  PendingItemStatus,
  RecognizeDocumentInput,
  RecognizeScreenshotInput,
  RecognizeScreenshotResult,
  SaveAiPromptPresetInput,
  SuggestedNewCategory,
  TestLlmConnectionResult,
  Transaction,
  TransferKind,
  UpdateLlmSettingsInput,
  UpdatePendingItemInput,
} from './types.ts';
import {
  assertOptionalNullableId,
  assertOptionalString,
  assertRequiredNonEmptyString,
  validateTransactionState,
} from './validation.ts';

const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CUSTOM_PROMPT_CHARS = 8_000;
const DEFAULT_LLM_TIMEOUT_MS = 90_000;

function derivePromptPresetName(content: string): string {
  const firstLine = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? content.trim();
  if (firstLine.length <= 24) {
    return firstLine;
  }
  return `${firstLine.slice(0, 24)}…`;
}

export interface AiImportServiceOptions {
  idGenerator?: IdGenerator;
  clock?: Clock;
  requireLlmConfig?: boolean;
  maxImageBytes?: number;
  maxDocumentRecordsPerChunk?: number;
  maxDocumentCharsPerChunk?: number;
}

interface RawLlmItem {
  occurredAt?: unknown;
  type?: unknown;
  transferKind?: unknown;
  amount?: unknown;
  currency?: unknown;
  accountHint?: unknown;
  targetAccountHint?: unknown;
  parentCategory?: unknown;
  childCategory?: unknown;
  suggestedNewCategory?: unknown;
  merchant?: unknown;
  note?: unknown;
  rawText?: unknown;
  confidence?: unknown;
}

interface ParsedLlmItem {
  occurredAt: string;
  type: 'expense' | 'income' | 'transfer';
  transferKind: TransferKind | null;
  amountCents: number;
  currency: string;
  accountHint: string;
  targetAccountHint: string;
  parentCategory: string;
  childCategory: string;
  suggestedNewCategory: SuggestedNewCategory | null;
  merchant: string;
  note: string;
  rawText: string;
  confidence: number | null;
}

export function maskApiKey(apiKey: string): string {
  const trimmed = (apiKey ?? '').trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.length <= 8) {
    return '****';
  }
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

function normalizeProviderOnlyList(raw: unknown): string[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new ClearFlowError(
      'VALIDATION_ERROR',
      'openRouterProviderOnly must be an array of provider slugs',
    );
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        'openRouterProviderOnly entries must be strings',
      );
    }
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

function validateImageDataUrl(dataUrl: string, maxImageBytes: number): void {
  if (typeof dataUrl !== 'string') {
    throw new ClearFlowError('INVALID_IMAGE', 'imageBase64DataUrl must be a string');
  }
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    dataUrl.trim(),
  );
  if (!match) {
    throw new ClearFlowError(
      'INVALID_IMAGE',
      'Invalid image data URL; expected data:image/(png|jpeg|jpg|webp);base64,...',
    );
  }
  const cleanBase64 = (match[2] ?? '').replace(/\s+/g, '');
  if (cleanBase64.length === 0 || cleanBase64.length % 4 !== 0) {
    throw new ClearFlowError('INVALID_IMAGE', 'Invalid base64 payload in image data URL');
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)) {
    throw new ClearFlowError('INVALID_IMAGE', 'Malformed base64 characters in image data URL');
  }
  let padding = 0;
  if (cleanBase64.endsWith('==')) {
    padding = 2;
  } else if (cleanBase64.endsWith('=')) {
    padding = 1;
  }
  const decodedBytes = Math.floor((cleanBase64.length * 3) / 4) - padding;
  if (decodedBytes <= 0) {
    throw new ClearFlowError('INVALID_IMAGE', 'Image payload is empty');
  }
  if (decodedBytes > maxImageBytes) {
    throw new ClearFlowError(
      'INVALID_IMAGE',
      `Image exceeds maximum allowed size of ${maxImageBytes} bytes`,
    );
  }
}

function stripMarkdownJsonFence(raw: string): string {
  // Strip DeepSeek / reasoning model <think>...</think> blocks if present
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fullFence = /^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(withoutThink);
  if (fullFence && fullFence[1] !== undefined) {
    return fullFence[1].trim();
  }
  const embeddedFence = /```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```/i.exec(withoutThink);
  if (embeddedFence && embeddedFence[1] !== undefined) {
    return embeddedFence[1].trim();
  }
  if (!withoutThink.startsWith('{')) {
    const firstBrace = withoutThink.indexOf('{');
    const lastBrace = withoutThink.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return withoutThink.slice(firstBrace, lastBrace + 1).trim();
    }
  }
  return withoutThink;
}

function parseSuggestedNewCategory(
  raw: unknown,
  itemType: 'expense' | 'income' | 'transfer',
): SuggestedNewCategory | null {
  if (itemType === 'transfer' || !raw || typeof raw !== 'object') {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const childName = typeof obj.childName === 'string' ? obj.childName.trim() : '';
  if (!childName) {
    return null;
  }
  const parentName =
    typeof obj.parentName === 'string' && obj.parentName.trim()
      ? obj.parentName.trim()
      : itemType === 'expense'
        ? '其他杂项'
        : '其他收入';
  return {
    parentName,
    childName,
    type: itemType,
  };
}

function parseLlmResponseJson(
  rawContent: string,
  fallbackNowIso: string,
  options?: { allowEmptyItems?: boolean },
): ParsedLlmItem[] {
  if (typeof rawContent !== 'string' || !rawContent.trim()) {
    throw new ClearFlowError('LLM_PARSE_ERROR', 'LLM returned an empty response');
  }

  const candidate = stripMarkdownJsonFence(rawContent);
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    throw new ClearFlowError('LLM_PARSE_ERROR', 'LLM response was not valid JSON');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ClearFlowError('LLM_PARSE_ERROR', 'LLM JSON root must be an object with items[]');
  }

  const root = parsed as Record<string, unknown>;
  if (!Array.isArray(root.items)) {
    throw new ClearFlowError('LLM_PARSE_ERROR', 'LLM JSON must contain an "items" array');
  }
  if (root.items.length === 0) {
    if (options?.allowEmptyItems) {
      return [];
    }
    throw new ClearFlowError('LLM_PARSE_ERROR', 'LLM recognized 0 bill items from bill input');
  }

  const results: ParsedLlmItem[] = [];

  for (let i = 0; i < root.items.length; i += 1) {
    const rawItem = root.items[i] as RawLlmItem;
    if (!rawItem || typeof rawItem !== 'object') {
      throw new ClearFlowError('LLM_PARSE_ERROR', `Item at index ${i} is not an object`);
    }

    const type = rawItem.type;
    if (type !== 'expense' && type !== 'income' && type !== 'transfer') {
      throw new ClearFlowError(
        'LLM_PARSE_ERROR',
        `Item ${i} has invalid type "${String(type)}"`,
      );
    }

    if (typeof rawItem.amount !== 'number' && typeof rawItem.amount !== 'string') {
      throw new ClearFlowError('LLM_PARSE_ERROR', `Item ${i} is missing a valid numeric amount`);
    }

    let amountCents: number;
    try {
      amountCents = parseAmountToCents(rawItem.amount);
    } catch {
      throw new ClearFlowError('LLM_PARSE_ERROR', `Item ${i} has invalid amount`);
    }
    if (amountCents <= 0) {
      throw new ClearFlowError('LLM_PARSE_ERROR', `Item ${i} amount must be positive`);
    }

    let occurredAt = fallbackNowIso;
    if (typeof rawItem.occurredAt === 'string' && rawItem.occurredAt.trim()) {
      try {
        occurredAt = normalizeDateTime(rawItem.occurredAt);
      } catch {
        throw new ClearFlowError(
          'LLM_PARSE_ERROR',
          `Item ${i} has invalid occurredAt "${rawItem.occurredAt}"`,
        );
      }
    }

    let transferKind: TransferKind | null = null;
    if (type === 'transfer') {
      transferKind = rawItem.transferKind === 'repayment' ? 'repayment' : 'standard';
    }

    const currency = normalizeCurrency(
      typeof rawItem.currency === 'string' ? rawItem.currency : undefined,
      'CNY',
    );

    const confidence =
      typeof rawItem.confidence === 'number' && Number.isFinite(rawItem.confidence)
        ? Math.max(0, Math.min(1, rawItem.confidence))
        : null;

    results.push({
      occurredAt,
      type,
      transferKind,
      amountCents,
      currency,
      accountHint: typeof rawItem.accountHint === 'string' ? rawItem.accountHint.trim() : '',
      targetAccountHint:
        typeof rawItem.targetAccountHint === 'string' ? rawItem.targetAccountHint.trim() : '',
      parentCategory:
        typeof rawItem.parentCategory === 'string' ? rawItem.parentCategory.trim() : '',
      childCategory:
        typeof rawItem.childCategory === 'string' ? rawItem.childCategory.trim() : '',
      suggestedNewCategory: parseSuggestedNewCategory(rawItem.suggestedNewCategory, type),
      merchant: typeof rawItem.merchant === 'string' ? rawItem.merchant.trim() : '',
      note: typeof rawItem.note === 'string' ? rawItem.note.trim() : '',
      rawText: typeof rawItem.rawText === 'string' ? rawItem.rawText.trim() : '',
      confidence,
    });
  }

  return results;
}

function matchAccountByHint(hint: string, accounts: readonly Account[]): Account | null {
  const trimmed = hint.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }

  for (const acc of accounts) {
    if (acc.name.trim().toLowerCase() === trimmed) {
      return acc;
    }
  }

  for (const acc of accounts) {
    const accName = acc.name.trim().toLowerCase();
    if (accName.includes(trimmed) || trimmed.includes(accName)) {
      return acc;
    }
  }

  return null;
}

function findExistingCategoryForHint(
  categories: readonly Category[],
  txType: CategoryType,
  parentName: string,
  childName: string,
): Category | null {
  const typeCats = categories.filter((c) => c.type === txType && !c.archived);
  const normParent = parentName.trim().toLowerCase();
  const normChild = childName.trim().toLowerCase();

  if (normChild) {
    if (normParent) {
      const parent = typeCats.find(
        (c) => c.parentId === null && c.name.trim().toLowerCase() === normParent,
      );
      if (parent) {
        const exactChild = typeCats.find(
          (c) => c.parentId === parent.id && c.name.trim().toLowerCase() === normChild,
        );
        if (exactChild) {
          return exactChild;
        }
      }
    }

    const anyChild = typeCats.find(
      (c) => c.parentId !== null && c.name.trim().toLowerCase() === normChild,
    );
    if (anyChild) {
      return anyChild;
    }

    // Also allow matching a 1st-level category if childName wasn't separated
    const asParent = typeCats.find(
      (c) => c.parentId === null && c.name.trim().toLowerCase() === normChild,
    );
    if (asParent) {
      return asParent;
    }
  }

  if (!normChild && normParent) {
    const parent = typeCats.find(
      (c) => c.parentId === null && c.name.trim().toLowerCase() === normParent,
    );
    if (parent) {
      return parent;
    }
  }

  return null;
}

function buildCategoryTreePrompt(categories: readonly Category[]): string {
  const active = categories.filter((c) => !c.archived);
  const formatType = (type: CategoryType): string => {
    const parents = active.filter((c) => c.type === type && c.parentId === null);
    return parents
      .map((p) => {
        const children = active
          .filter((c) => c.parentId === p.id)
          .map((c) => c.name)
          .join(', ');
        return children ? `- ${p.name}: ${children}` : `- ${p.name}`;
      })
      .join('\n');
  };

  return [
    'Expense categories (一级分类: 二级分类):',
    formatType('expense') || '(none)',
    '',
    'Income categories (一级分类: 二级分类):',
    formatType('income') || '(none)',
  ].join('\n');
}

export class AiImportService {
  private readonly uow: StorageUnitOfWork;
  private readonly llmTransport: LlmVisionTransport;
  private readonly idGen: IdGenerator;
  private readonly clock: Clock;
  private readonly requireLlmConfig: boolean;
  private readonly maxImageBytes: number;
  private readonly maxDocumentRecordsPerChunk?: number;
  private readonly maxDocumentCharsPerChunk?: number;

  constructor(
    uow: StorageUnitOfWork,
    llmTransport: LlmVisionTransport,
    options?: AiImportServiceOptions,
  ) {
    this.uow = uow;
    this.llmTransport = llmTransport;
    this.idGen = options?.idGenerator ?? new UuidGenerator();
    this.clock = options?.clock ?? new SystemClock();
    this.requireLlmConfig = options?.requireLlmConfig ?? true;
    this.maxImageBytes = options?.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    this.maxDocumentRecordsPerChunk = options?.maxDocumentRecordsPerChunk;
    this.maxDocumentCharsPerChunk = options?.maxDocumentCharsPerChunk;
  }

  getLlmSettings(): LlmSettingsPublic {
    const existing = this.uow.llmSettings.get();
    if (!existing) {
      return {
        apiBaseUrl: '',
        hasApiKey: false,
        apiKeyMasked: '',
        model: '',
        timeoutMs: DEFAULT_LLM_TIMEOUT_MS,
        openRouterProviderOnly: [],
        openRouterAllowFallbacks: true,
        updatedAt: '',
      };
    }
    return {
      apiBaseUrl: existing.apiBaseUrl,
      hasApiKey: existing.apiKey.trim().length > 0,
      apiKeyMasked: maskApiKey(existing.apiKey),
      model: existing.model,
      timeoutMs: existing.timeoutMs,
      openRouterProviderOnly: [...(existing.openRouterProviderOnly ?? [])],
      openRouterAllowFallbacks: existing.openRouterAllowFallbacks !== false,
      updatedAt: existing.updatedAt,
    };
  }

  updateLlmSettings(input: UpdateLlmSettingsInput): LlmSettingsPublic {
    if (!input || typeof input !== 'object') {
      throw new ClearFlowError('VALIDATION_ERROR', 'LLM settings payload must be an object');
    }
    if (input.apiBaseUrl !== undefined && typeof input.apiBaseUrl !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'apiBaseUrl must be a string');
    }
    if (input.model !== undefined && typeof input.model !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'model must be a string');
    }
    if (input.apiKey !== undefined && input.apiKey !== null && typeof input.apiKey !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'apiKey must be a string');
    }
    if (
      input.openRouterAllowFallbacks !== undefined &&
      typeof input.openRouterAllowFallbacks !== 'boolean'
    ) {
      throw new ClearFlowError('VALIDATION_ERROR', 'openRouterAllowFallbacks must be a boolean');
    }

    const existing = this.uow.llmSettings.get();
    const apiBaseUrl = typeof input.apiBaseUrl === 'string' ? input.apiBaseUrl.trim() : '';
    const model = typeof input.model === 'string' ? input.model.trim() : '';

    const timeoutMs =
      input.timeoutMs !== undefined ? input.timeoutMs : (existing?.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new ClearFlowError('VALIDATION_ERROR', 'timeoutMs must be a positive integer');
    }

    const openRouterProviderOnly =
      input.openRouterProviderOnly !== undefined
        ? normalizeProviderOnlyList(input.openRouterProviderOnly)
        : [...(existing?.openRouterProviderOnly ?? [])];

    const openRouterAllowFallbacks =
      input.openRouterAllowFallbacks !== undefined
        ? input.openRouterAllowFallbacks
        : (existing?.openRouterAllowFallbacks ?? true);

    const existingKey = existing?.apiKey ?? '';
    let nextApiKey = existingKey;
    if (input.clearApiKey === true) {
      nextApiKey = '';
    } else if (typeof input.apiKey === 'string') {
      const candidateKey = input.apiKey.trim();
      if (candidateKey.length > 0 && candidateKey !== maskApiKey(existingKey)) {
        nextApiKey = candidateKey;
      }
    }

    const saved: LlmSettings = this.uow.llmSettings.save({
      apiBaseUrl,
      apiKey: nextApiKey,
      model,
      timeoutMs,
      openRouterProviderOnly,
      openRouterAllowFallbacks,
      updatedAt: this.clock.nowIso(),
    });

    return {
      apiBaseUrl: saved.apiBaseUrl,
      hasApiKey: saved.apiKey.trim().length > 0,
      apiKeyMasked: maskApiKey(saved.apiKey),
      model: saved.model,
      timeoutMs: saved.timeoutMs,
      openRouterProviderOnly: [...saved.openRouterProviderOnly],
      openRouterAllowFallbacks: saved.openRouterAllowFallbacks,
      updatedAt: saved.updatedAt,
    };
  }

  private resolveOpenRouterProvider(
    apiBaseUrl: string,
    settings: LlmSettings | null,
  ): OpenRouterProviderRouting | undefined {
    if (!settings || !isOpenRouterBaseUrl(apiBaseUrl)) {
      return undefined;
    }
    const only = (settings.openRouterProviderOnly ?? [])
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (only.length === 0) {
      return undefined;
    }
    return {
      only,
      allowFallbacks: settings.openRouterAllowFallbacks !== false,
    };
  }

  async testLlmConnection(): Promise<TestLlmConnectionResult> {
    const settings = this.uow.llmSettings.get();
    const apiBaseUrl = settings?.apiBaseUrl.trim() ?? '';
    const apiKey = settings?.apiKey.trim() ?? '';
    const model = settings?.model.trim() ?? '';
    const timeoutMs = settings?.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    const openRouterProvider = this.resolveOpenRouterProvider(apiBaseUrl, settings);

    if (!apiBaseUrl || !apiKey || !model) {
      throw new ClearFlowError(
        'LLM_NOT_CONFIGURED',
        '尚未完整配置大模型 API（请检查 API Base URL、API Key 与模型名称）',
      );
    }

    const startedAt = Date.now();
    let rawReply: string;
    try {
      rawReply = await this.llmTransport.recognizeBill({
        apiBaseUrl,
        apiKey,
        model,
        timeoutMs,
        systemPrompt: 'You are a connectivity check endpoint. Reply briefly with OK.',
        userPrompt: 'Reply with OK.',
        openRouterProvider,
      });
    } catch (err) {
      if (err instanceof ClearFlowError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const errName = err instanceof Error ? err.name : '';
      if (
        errName === 'AbortError' ||
        errName === 'TimeoutError' ||
        /timeout|timed out/i.test(message)
      ) {
        throw new ClearFlowError('LLM_TIMEOUT', `API 连接测试超时：${message}`);
      }
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', `API 连接测试失败：${message}`);
    }

    return {
      ok: true,
      model,
      apiBaseUrl,
      latencyMs: Math.max(0, Date.now() - startedAt),
      replyPreview: rawReply.trim().slice(0, 80),
    };
  }

  listPromptPresets(): AiPromptPreset[] {
    return this.uow.aiPromptPresets.list();
  }

  savePromptPreset(input: SaveAiPromptPresetInput): AiPromptPreset {
    if (!input || typeof input !== 'object') {
      throw new ClearFlowError('VALIDATION_ERROR', 'Prompt preset payload must be an object');
    }
    const content = assertRequiredNonEmptyString(input.content, 'content');
    if (content.length > DEFAULT_MAX_CUSTOM_PROMPT_CHARS) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Custom prompt exceeds maximum length of ${DEFAULT_MAX_CUSTOM_PROMPT_CHARS} characters`,
      );
    }
    const customName = assertOptionalString(input.name, 'name');
    const now = this.clock.nowIso();

    const existing = this.uow.aiPromptPresets.findByContent(content);
    if (existing) {
      const updated = this.uow.aiPromptPresets.update(existing.id, {
        name: customName || existing.name,
        content,
        updatedAt: now,
      });
      if (!updated) {
        throw new ClearFlowError('NOT_FOUND', `Prompt preset not found: "${existing.id}"`);
      }
      return updated;
    }

    return this.uow.aiPromptPresets.create({
      id: this.idGen.nextId(),
      name: customName || derivePromptPresetName(content),
      content,
      useCount: 0,
      lastUsedAt: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  deletePromptPreset(id: string): void {
    const presetId = assertRequiredNonEmptyString(id, 'promptPresetId');
    const deleted = this.uow.aiPromptPresets.delete(presetId);
    if (!deleted) {
      throw new ClearFlowError('NOT_FOUND', `Prompt preset not found: "${presetId}"`);
    }
  }

  async recognizeScreenshot(input: RecognizeScreenshotInput): Promise<RecognizeScreenshotResult> {
    if (!input || typeof input !== 'object') {
      throw new ClearFlowError('VALIDATION_ERROR', 'Screenshot payload must be an object');
    }
    validateImageDataUrl(input.imageBase64DataUrl, this.maxImageBytes);

    return this.recognizeWithLlm({
      mode: 'screenshot',
      imageBase64DataUrl: input.imageBase64DataUrl,
      fileName: input.fileName,
      defaultAccountId: input.defaultAccountId,
      customPrompt: input.customPrompt,
      savePromptToHistory: input.savePromptToHistory,
      promptPresetName: input.promptPresetName,
    });
  }

  async recognizeDocument(input: RecognizeDocumentInput): Promise<RecognizeScreenshotResult> {
    if (!input || typeof input !== 'object') {
      throw new ClearFlowError('VALIDATION_ERROR', 'Document payload must be an object');
    }
    if (typeof input.content !== 'string' || !input.content.trim()) {
      throw new ClearFlowError('VALIDATION_ERROR', 'Document content must be a non-empty string');
    }
    const contentBytes = Buffer.byteLength(input.content, 'utf8');
    if (contentBytes > DEFAULT_MAX_DOCUMENT_BYTES) {
      throw new ClearFlowError(
        'PAYLOAD_TOO_LARGE',
        `Document content exceeds maximum allowed size of ${DEFAULT_MAX_DOCUMENT_BYTES} bytes`,
      );
    }

    return this.recognizeWithLlm({
      mode: 'document',
      documentContent: input.content,
      fileName: input.fileName,
      defaultAccountId: input.defaultAccountId,
      customPrompt: input.customPrompt,
      savePromptToHistory: input.savePromptToHistory,
      promptPresetName: input.promptPresetName,
    });
  }

  private async recognizeWithLlm(params: {
    mode: 'screenshot' | 'document';
    imageBase64DataUrl?: string;
    documentContent?: string;
    fileName?: string;
    defaultAccountId?: string | null;
    customPrompt?: string;
    savePromptToHistory?: boolean;
    promptPresetName?: string;
  }): Promise<RecognizeScreenshotResult> {
    if (params.fileName !== undefined && params.fileName !== null && typeof params.fileName !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'fileName must be a string');
    }
    if (
      params.savePromptToHistory !== undefined &&
      typeof params.savePromptToHistory !== 'boolean'
    ) {
      throw new ClearFlowError('VALIDATION_ERROR', 'savePromptToHistory must be a boolean');
    }
    const customPrompt = assertOptionalString(params.customPrompt, 'customPrompt');
    if (customPrompt.length > DEFAULT_MAX_CUSTOM_PROMPT_CHARS) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `customPrompt exceeds maximum length of ${DEFAULT_MAX_CUSTOM_PROMPT_CHARS} characters`,
      );
    }
    const promptPresetName = assertOptionalString(params.promptPresetName, 'promptPresetName');

    const defaultAccountId = assertOptionalNullableId(params.defaultAccountId, 'defaultAccountId');
    if (defaultAccountId !== null && defaultAccountId.length > 0) {
      const defaultAcc = this.uow.accounts.getById(defaultAccountId);
      if (!defaultAcc) {
        throw new ClearFlowError(
          'VALIDATION_ERROR',
          `Default account not found: "${defaultAccountId}"`,
        );
      }
    }

    const settings = this.uow.llmSettings.get();
    const apiBaseUrl = settings?.apiBaseUrl.trim() ?? '';
    const apiKey = settings?.apiKey.trim() ?? '';
    const model = settings?.model.trim() ?? '';
    const timeoutMs = settings?.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    const openRouterProvider = this.resolveOpenRouterProvider(apiBaseUrl, settings);

    if (this.requireLlmConfig && (!apiBaseUrl || !apiKey || !model)) {
      throw new ClearFlowError(
        'LLM_NOT_CONFIGURED',
        'LLM API settings (apiBaseUrl, apiKey, model) must be configured before recognizing bills',
      );
    }

    const activeCategories = this.uow.categories.list({ includeArchived: false });
    const activeAccounts = this.uow.accounts.list({ includeArchived: false });
    const rules = this.uow.correctionRules.list();

    const categoryById = new Map(activeCategories.map((c) => [c.id, c]));
    const topRuleHints = [...rules]
      .sort((a, b) => b.hitCount - a.hitCount)
      .slice(0, 30)
      .map((r) => {
        const cat = categoryById.get(r.targetCategoryId);
        return cat ? `- [${r.txType}] "${r.pattern}" => ${cat.name}` : null;
      })
      .filter((line): line is string => Boolean(line));

    const sourceDescription =
      params.mode === 'screenshot'
        ? 'the provided payment or bank bill screenshot'
        : 'the provided CSV or text bank/payment statement document';

    const systemPrompt = [
      'You are a personal bookkeeping bill extraction assistant.',
      `Extract every transaction from ${sourceDescription} and return ONLY valid JSON matching:`,
      '{ "items": [ { "occurredAt": "YYYY-MM-DDTHH:mm:ss", "type": "expense|income|transfer", "transferKind": "standard|repayment|null", "amount": 12.34, "currency": "CNY", "accountHint": "", "targetAccountHint": "", "parentCategory": "", "childCategory": "", "suggestedNewCategory": null | { "parentName": "", "childName": "", "type": "expense|income" }, "merchant": "", "note": "", "rawText": "", "confidence": 0.95 } ] }',
      'Rules:',
      '1. Use positive numbers for amount.',
      '2. Prefer matching an existing category from the provided taxonomy. Only provide suggestedNewCategory when no existing category fits.',
      '3. Follow any User Custom Instructions / Rules strictly (they take priority for account assignment, transaction type, and categorization).',
      '4. Only use type="transfer" for internal transfers or repayments between TWO of the user\'s Known Accounts (and set accountHint + targetAccountHint to those Known Account names). Transfers or payments to external people/merchants must be type="expense" or type="income", NOT "transfer".',
      '5. Ignore header rows, summary/total rows, and non-transaction metadata in CSV or text documents. If a chunk has no real transactions, return { "items": [] }.',
      '6. Keep rawText concise (<= 80 chars) and return compact JSON only without extra commentary.',
    ].join('\n');

    const baseUserPromptParts: string[] = [
      buildCategoryTreePrompt(activeCategories),
      '',
      'Known accounts:',
      activeAccounts.map((a) => `- ${a.name} (${a.currency}, ${a.kind})`).join('\n') || '(none)',
    ];

    if (topRuleHints.length > 0) {
      baseUserPromptParts.push('', 'User correction hints:', ...topRuleHints);
    }

    if (customPrompt) {
      baseUserPromptParts.push(
        '',
        'User custom instructions / rules (HIGH PRIORITY — follow strictly):',
        customPrompt,
      );
    }

    const effectiveModel = model || (params.mode === 'screenshot' ? 'mock-vision' : 'mock-text');
    const callLlm = async (userPrompt: string): Promise<string> => {
      try {
        return await this.llmTransport.recognizeBill({
          apiBaseUrl,
          apiKey,
          model: effectiveModel,
          timeoutMs,
          systemPrompt,
          userPrompt,
          imageBase64DataUrl: params.imageBase64DataUrl,
          openRouterProvider,
        });
      } catch (err) {
        if (err instanceof ClearFlowError) {
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        const errName = err instanceof Error ? err.name : '';
        if (
          errName === 'AbortError' ||
          errName === 'TimeoutError' ||
          /timeout|timed out/i.test(message)
        ) {
          throw new ClearFlowError('LLM_TIMEOUT', `LLM request timed out: ${message}`);
        }
        throw new ClearFlowError('LLM_UPSTREAM_ERROR', `LLM request failed: ${message}`);
      }
    };

    const now = this.clock.nowIso();
    let parsedItems: ParsedLlmItem[];
    let chunkCount = 1;

    if (params.mode === 'document' && params.documentContent) {
      const docLabel = assertOptionalString(params.fileName, 'fileName') || 'pasted-text';
      const initialChunks = chunkDocumentContent(params.documentContent, {
        maxRecordsPerChunk: this.maxDocumentRecordsPerChunk,
        maxCharsPerChunk: this.maxDocumentCharsPerChunk,
      });
      if (initialChunks.length === 0) {
        throw new ClearFlowError('VALIDATION_ERROR', 'Document content must be a non-empty string');
      }

      const maxSplitDepth = 5;
      let executedChunks = 0;

      const processChunk = async (
        chunk: DocumentChunk,
        labelSuffix: string,
        allowEmpty: boolean,
        depth: number,
      ): Promise<ParsedLlmItem[]> => {
        const chunkPrompt = [
          ...baseUserPromptParts,
          '',
          `Bill document (${docLabel}${labelSuffix}):`,
          '--- BEGIN BILL DOCUMENT ---',
          chunk.text,
          '--- END BILL DOCUMENT ---',
        ].join('\n');

        try {
          const rawText = await callLlm(chunkPrompt);
          executedChunks += 1;
          return parseLlmResponseJson(rawText, now, { allowEmptyItems: allowEmpty });
        } catch (err) {
          const canRetrySplit =
            err instanceof ClearFlowError &&
            (err.code === 'LLM_OUTPUT_TRUNCATED' || err.code === 'LLM_PARSE_ERROR') &&
            chunk.records.length > 1 &&
            depth < maxSplitDepth;
          if (!canRetrySplit) {
            throw err;
          }
          const halves = splitDocumentChunkInHalf(chunk);
          if (!halves) {
            throw err;
          }
          const leftItems = await processChunk(
            halves[0],
            `${labelSuffix} [part 1/2]`,
            true,
            depth + 1,
          );
          const rightItems = await processChunk(
            halves[1],
            `${labelSuffix} [part 2/2]`,
            true,
            depth + 1,
          );
          return [...leftItems, ...rightItems];
        }
      };

      const aggregated: ParsedLlmItem[] = [];
      const isMultiChunk = initialChunks.length > 1;
      for (let idx = 0; idx < initialChunks.length; idx += 1) {
        const chunk = initialChunks[idx]!;
        const suffix = isMultiChunk ? ` - chunk ${idx + 1}/${initialChunks.length}` : '';
        const chunkItems = await processChunk(chunk, suffix, isMultiChunk, 0);
        aggregated.push(...chunkItems);
      }

      if (aggregated.length === 0) {
        throw new ClearFlowError('LLM_PARSE_ERROR', 'LLM recognized 0 bill items from document');
      }
      parsedItems = aggregated;
      chunkCount = executedChunks;
    } else {
      const userPrompt = baseUserPromptParts.join('\n');
      const rawLlmText = await callLlm(userPrompt);
      parsedItems = parseLlmResponseJson(rawLlmText, now);
    }

    return this.uow.runInTransaction((stores) => {
      const txAccounts = stores.accounts.list({ includeArchived: false });
      const txCategories = stores.categories.list({ includeArchived: false });
      const txCategoryMap = new Map(stores.categories.list({ includeArchived: true }).map((c) => [c.id, c]));
      const txRules = stores.correctionRules.list();

      if (customPrompt) {
        const existingPreset = stores.aiPromptPresets.findByContent(customPrompt);
        if (existingPreset) {
          stores.aiPromptPresets.update(existingPreset.id, {
            name: promptPresetName || existingPreset.name,
            useCount: existingPreset.useCount + 1,
            lastUsedAt: now,
            updatedAt: now,
          });
        } else if (params.savePromptToHistory !== false) {
          stores.aiPromptPresets.create({
            id: this.idGen.nextId(),
            name: promptPresetName || derivePromptPresetName(customPrompt),
            content: customPrompt,
            useCount: 1,
            lastUsedAt: now,
            createdAt: now,
            updatedAt: now,
          });
        }
      }

      const defaultLabel = params.mode === 'screenshot' ? 'screenshot-upload' : 'document-upload';
      const sourceLabel = assertOptionalString(params.fileName, 'fileName') || defaultLabel;
      const batch: PendingImportBatch = stores.pendingImports.createBatch({
        id: this.idGen.nextId(),
        sourceLabel,
        modelUsed: model || (params.mode === 'screenshot' ? 'mock-vision' : 'mock-text'),
        createdAt: now,
      });

      const pendingItems: PendingImportItem[] = parsedItems.map((parsed) => {
        const matchedSource =
          matchAccountByHint(parsed.accountHint, txAccounts) ??
          (defaultAccountId ? stores.accounts.getById(defaultAccountId) : null);

        let matchedTarget: Account | null = null;
        let transferKind = parsed.transferKind;
        if (parsed.type === 'transfer') {
          const candidateTarget = matchAccountByHint(parsed.targetAccountHint, txAccounts);
          if (candidateTarget && candidateTarget.id !== matchedSource?.id) {
            matchedTarget = candidateTarget;
            if (candidateTarget.accountGroup === 'liability') {
              transferKind = 'repayment';
            }
          }
        }

        let categoryId: string | null = null;
        let originalSuggestedCategoryId: string | null = null;
        let categoryResolution: CategoryResolution = 'unassigned';
        let suggestedNewCategory: SuggestedNewCategory | null = null;
        let matchedRuleId: string | null = null;

        if (parsed.type === 'expense' || parsed.type === 'income') {
          const matchedRule = matchCorrectionRule(
            txRules,
            parsed.type,
            parsed.merchant,
            parsed.note,
            parsed.rawText,
          );

          const ruleCategory = matchedRule ? txCategoryMap.get(matchedRule.targetCategoryId) : null;
          if (matchedRule && ruleCategory && ruleCategory.type === parsed.type) {
            categoryId = ruleCategory.id;
            originalSuggestedCategoryId = ruleCategory.id;
            categoryResolution = 'correction_memory';
            suggestedNewCategory = null;
            matchedRuleId = matchedRule.id;
          } else {
            const existingCat = findExistingCategoryForHint(
              txCategories,
              parsed.type,
              parsed.parentCategory,
              parsed.childCategory,
            );

            if (existingCat) {
              categoryId = existingCat.id;
              originalSuggestedCategoryId = existingCat.id;
              categoryResolution = 'existing_category';
            } else if (parsed.suggestedNewCategory) {
              const alreadyExists = findExistingCategoryForHint(
                txCategories,
                parsed.type,
                parsed.suggestedNewCategory.parentName,
                parsed.suggestedNewCategory.childName,
              );
              if (alreadyExists) {
                categoryId = alreadyExists.id;
                originalSuggestedCategoryId = alreadyExists.id;
                categoryResolution = 'existing_category';
              } else {
                categoryResolution = 'suggested_new_category';
                suggestedNewCategory = {
                  parentName: parsed.suggestedNewCategory.parentName,
                  childName: parsed.suggestedNewCategory.childName,
                  type: parsed.type,
                };
              }
            } else if (parsed.childCategory) {
              const parentName =
                parsed.parentCategory || (parsed.type === 'expense' ? '其他杂项' : '其他收入');
              categoryResolution = 'suggested_new_category';
              suggestedNewCategory = {
                parentName,
                childName: parsed.childCategory,
                type: parsed.type,
              };
            }
          }
        }

        return {
          id: this.idGen.nextId(),
          batchId: batch.id,
          status: 'pending',
          occurredAt: parsed.occurredAt,
          type: parsed.type,
          transferKind,
          amountCents: parsed.amountCents,
          currency: parsed.currency,
          sourceAccountId: matchedSource?.id ?? null,
          targetAccountId: matchedTarget?.id ?? null,
          accountHint: parsed.accountHint,
          targetAccountHint: parsed.targetAccountHint,
          categoryId,
          originalSuggestedCategoryId,
          categoryResolution,
          suggestedNewCategory,
          matchedRuleId,
          merchant: parsed.merchant,
          note: parsed.note,
          rawText: parsed.rawText,
          confidence: parsed.confidence,
          confirmedTransactionId: null,
          createdAt: now,
          updatedAt: now,
        };
      });

      const createdItems = stores.pendingImports.createItems(pendingItems);
      return {
        batch,
        items: createdItems,
        chunkCount,
      };
    });
  }

  listPendingImports(options?: {
    status?: PendingItemStatus | 'all';
    batchId?: string;
  }): PendingImportsResult {
    const status = options?.status ?? 'pending';
    const items = this.uow.pendingImports.listItems({
      status,
      batchId: options?.batchId,
    });
    const batches = this.uow.pendingImports.listBatches();
    return { batches, items };
  }

  updatePendingItem(id: string, patch: UpdatePendingItemInput): PendingImportItem {
    const itemId = assertRequiredNonEmptyString(id, 'pendingItemId');
    if (!patch || typeof patch !== 'object') {
      throw new ClearFlowError('VALIDATION_ERROR', 'Pending item update payload must be an object');
    }

    const existing = this.uow.pendingImports.getItemById(itemId);
    if (!existing) {
      throw new ClearFlowError('NOT_FOUND', `Pending import item not found: "${itemId}"`);
    }
    if (existing.status !== 'pending') {
      throw new ClearFlowError('CONFLICT', 'Only pending items can be edited');
    }

    const extraFields = patch as Record<string, unknown>;
    const nextAccountHint =
      extraFields.accountHint !== undefined
        ? assertOptionalString(extraFields.accountHint, 'accountHint')
        : existing.accountHint;
    const nextTargetAccountHint =
      extraFields.targetAccountHint !== undefined
        ? assertOptionalString(extraFields.targetAccountHint, 'targetAccountHint')
        : existing.targetAccountHint;
    const nextRawText =
      extraFields.rawText !== undefined
        ? assertOptionalString(extraFields.rawText, 'rawText')
        : existing.rawText;

    if (patch.merchant !== undefined && typeof patch.merchant !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'merchant must be a string');
    }
    if (patch.note !== undefined && typeof patch.note !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'note must be a string');
    }
    if (patch.currency !== undefined && typeof patch.currency !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'currency must be a string');
    }

    const nextType = patch.type !== undefined ? patch.type : existing.type;
    if (nextType !== 'expense' && nextType !== 'income' && nextType !== 'transfer') {
      throw new ClearFlowError('VALIDATION_ERROR', `Invalid pending item type: "${String(nextType)}"`);
    }

    const nextOccurredAt =
      patch.occurredAt !== undefined ? normalizeDateTime(patch.occurredAt) : existing.occurredAt;

    const nextAmountCents =
      patch.amountCents !== undefined ? patch.amountCents : existing.amountCents;
    if (!Number.isSafeInteger(nextAmountCents) || nextAmountCents <= 0) {
      throw new ClearFlowError('VALIDATION_ERROR', 'amountCents must be a positive safe integer');
    }

    const nextCurrency =
      patch.currency !== undefined ? normalizeCurrency(patch.currency, '') : existing.currency;
    if (!nextCurrency) {
      throw new ClearFlowError('VALIDATION_ERROR', 'currency must not be empty');
    }

    let nextSourceAccountId =
      patch.sourceAccountId !== undefined
        ? assertOptionalNullableId(patch.sourceAccountId, 'sourceAccountId')
        : existing.sourceAccountId;
    if (nextSourceAccountId !== null) {
      if (!nextSourceAccountId || !this.uow.accounts.getById(nextSourceAccountId)) {
        throw new ClearFlowError(
          'VALIDATION_ERROR',
          `Source account not found: "${nextSourceAccountId}"`,
        );
      }
    }

    let nextTargetAccountId =
      patch.targetAccountId !== undefined
        ? assertOptionalNullableId(patch.targetAccountId, 'targetAccountId')
        : existing.targetAccountId;
    if (nextType !== 'transfer') {
      nextTargetAccountId = null;
    } else if (nextTargetAccountId !== null) {
      if (!nextTargetAccountId || !this.uow.accounts.getById(nextTargetAccountId)) {
        throw new ClearFlowError(
          'VALIDATION_ERROR',
          `Target account not found: "${nextTargetAccountId}"`,
        );
      }
      if (nextSourceAccountId && nextTargetAccountId === nextSourceAccountId) {
        throw new ClearFlowError(
          'VALIDATION_ERROR',
          'Transfer targetAccountId must differ from sourceAccountId',
        );
      }
    }

    let nextTransferKind =
      patch.transferKind !== undefined ? patch.transferKind : existing.transferKind;
    if (nextType !== 'transfer') {
      nextTransferKind = null;
    } else if (!nextTransferKind) {
      const targetAcc = nextTargetAccountId ? this.uow.accounts.getById(nextTargetAccountId) : null;
      nextTransferKind = targetAcc?.accountGroup === 'liability' ? 'repayment' : 'standard';
    } else if (nextTransferKind !== 'standard' && nextTransferKind !== 'repayment') {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Invalid transferKind: "${String(nextTransferKind)}"`,
      );
    }

    let nextCategoryId =
      patch.categoryId !== undefined
        ? assertOptionalNullableId(patch.categoryId, 'categoryId')
        : existing.categoryId;
    let nextSuggestedNewCategory =
      patch.suggestedNewCategory !== undefined
        ? patch.suggestedNewCategory
        : existing.suggestedNewCategory;
    let nextResolution = existing.categoryResolution;

    if (nextType === 'transfer') {
      nextCategoryId = null;
      nextSuggestedNewCategory = null;
      nextResolution = 'unassigned';
    } else {
      if (nextCategoryId !== null) {
        const cat = nextCategoryId ? this.uow.categories.getById(nextCategoryId) : null;
        if (!cat) {
          throw new ClearFlowError('VALIDATION_ERROR', `Category not found: "${nextCategoryId}"`);
        }
        if (cat.type !== nextType) {
          throw new ClearFlowError(
            'VALIDATION_ERROR',
            `Category type "${cat.type}" does not match item type "${nextType}"`,
          );
        }
        if (patch.suggestedNewCategory === undefined) {
          nextSuggestedNewCategory = null;
        }
        nextResolution =
          existing.matchedRuleId && nextCategoryId === existing.originalSuggestedCategoryId
            ? 'correction_memory'
            : 'existing_category';
      } else if (nextSuggestedNewCategory !== null) {
        if (typeof nextSuggestedNewCategory !== 'object') {
          throw new ClearFlowError(
            'VALIDATION_ERROR',
            'suggestedNewCategory must be an object or null',
          );
        }
        const rawParent = nextSuggestedNewCategory.parentName;
        const rawChild = nextSuggestedNewCategory.childName;
        if (rawParent !== undefined && typeof rawParent !== 'string') {
          throw new ClearFlowError(
            'VALIDATION_ERROR',
            'suggestedNewCategory.parentName must be a string',
          );
        }
        const childName = assertRequiredNonEmptyString(
          rawChild,
          'suggestedNewCategory.childName',
        );
        const parentName =
          (typeof rawParent === 'string' ? rawParent.trim() : '') ||
          (nextType === 'expense' ? '其他杂项' : '其他收入');
        nextSuggestedNewCategory = {
          parentName,
          childName,
          type: nextType,
        };
        nextResolution = 'suggested_new_category';
      } else {
        nextResolution = 'unassigned';
      }
    }

    const updated = this.uow.pendingImports.updateItem(itemId, {
      occurredAt: nextOccurredAt,
      type: nextType,
      transferKind: nextTransferKind,
      amountCents: nextAmountCents,
      currency: nextCurrency,
      sourceAccountId: nextSourceAccountId,
      targetAccountId: nextTargetAccountId,
      accountHint: nextAccountHint,
      targetAccountHint: nextTargetAccountHint,
      categoryId: nextCategoryId,
      suggestedNewCategory: nextSuggestedNewCategory,
      categoryResolution: nextResolution,
      merchant: patch.merchant !== undefined ? patch.merchant.trim() : existing.merchant,
      note: patch.note !== undefined ? patch.note.trim() : existing.note,
      rawText: nextRawText,
      updatedAt: this.clock.nowIso(),
    });

    if (!updated) {
      throw new ClearFlowError('NOT_FOUND', `Pending import item not found: "${itemId}"`);
    }
    return updated;
  }

  rejectPendingItem(id: string): void {
    const itemId = assertRequiredNonEmptyString(id, 'pendingItemId');
    const existing = this.uow.pendingImports.getItemById(itemId);
    if (!existing) {
      throw new ClearFlowError('NOT_FOUND', `Pending import item not found: "${itemId}"`);
    }
    if (existing.status === 'confirmed') {
      throw new ClearFlowError('CONFLICT', 'Cannot reject an already confirmed item');
    }
    this.uow.pendingImports.deleteItem(itemId);
  }

  confirmPendingItem(id: string, input?: ConfirmPendingItemInput): ConfirmPendingItemResult {
    const itemId = assertRequiredNonEmptyString(id, 'pendingItemId');
    return this.uow.runInTransaction((stores) => {
      return this.confirmItemInStores(stores, itemId, input);
    });
  }

  confirmPendingBatch(
    batchId: string,
    options: ConfirmPendingItemInput = {},
    itemOptions?: Record<string, ConfirmPendingItemInput>,
  ): ConfirmPendingBatchResult {
    const validBatchId = assertRequiredNonEmptyString(batchId, 'batchId');
    return this.uow.runInTransaction((stores) => {
      const batch = stores.pendingImports.getBatchById(validBatchId);
      if (!batch) {
        throw new ClearFlowError('NOT_FOUND', `Pending import batch not found: "${validBatchId}"`);
      }

      const pendingItems = stores.pendingImports.listItems({
        batchId: validBatchId,
        status: 'pending',
      });

      const confirmedItems: ConfirmPendingItemResult[] = [];
      for (const item of pendingItems) {
        const perItem = itemOptions?.[item.id];
        const opts: ConfirmPendingItemInput = perItem
          ? {
              rememberRule: perItem.rememberRule ?? options.rememberRule,
              approveNewCategory: perItem.approveNewCategory ?? options.approveNewCategory,
            }
          : options;
        confirmedItems.push(this.confirmItemInStores(stores, item.id, opts));
      }

      return {
        batchId: validBatchId,
        confirmedItems,
      };
    });
  }

  listCorrectionRules(): CategoryCorrectionRule[] {
    return this.uow.correctionRules.list();
  }

  deleteCorrectionRule(id: string): void {
    const ruleId = assertRequiredNonEmptyString(id, 'ruleId');
    const deleted = this.uow.correctionRules.delete(ruleId);
    if (!deleted) {
      throw new ClearFlowError('NOT_FOUND', `Correction rule not found: "${ruleId}"`);
    }
  }

  private confirmItemInStores(
    stores: LedgerStores,
    id: string,
    input?: ConfirmPendingItemInput,
  ): ConfirmPendingItemResult {
    const item = stores.pendingImports.getItemById(id);
    if (!item) {
      throw new ClearFlowError('NOT_FOUND', `Pending import item not found: "${id}"`);
    }
    if (item.status !== 'pending') {
      throw new ClearFlowError('CONFLICT', `Pending import item "${id}" is already ${item.status}`);
    }
    if (!item.sourceAccountId) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Pending import item "${id}" requires a sourceAccountId before confirmation`,
      );
    }

    const now = this.clock.nowIso();
    let finalCategoryId: string | null = item.type === 'transfer' ? null : item.categoryId;
    let createdCategory: Category | null = null;

    if (
      (item.type === 'expense' || item.type === 'income') &&
      finalCategoryId === null &&
      item.suggestedNewCategory !== null
    ) {
      const shouldApprove = input?.approveNewCategory ?? true;
      if (shouldApprove) {
        const parentName =
          item.suggestedNewCategory.parentName.trim() ||
          (item.type === 'expense' ? '其他杂项' : '其他收入');
        const childName = item.suggestedNewCategory.childName.trim();

        if (childName) {
          let parent = stores.categories.findByParentAndName(null, parentName, item.type);
          if (!parent) {
            parent = stores.categories.create({
              id: this.idGen.nextId(),
              parentId: null,
              name: parentName,
              type: item.type,
              source: 'ai_suggested',
              archived: false,
              createdAt: now,
            });
          }

          const existingChild = stores.categories.findByParentAndName(
            parent.id,
            childName,
            item.type,
          );
          if (existingChild) {
            finalCategoryId = existingChild.id;
          } else {
            createdCategory = stores.categories.create({
              id: this.idGen.nextId(),
              parentId: parent.id,
              name: childName,
              type: item.type,
              source: 'ai_suggested',
              archived: false,
              createdAt: now,
            });
            finalCategoryId = createdCategory.id;
          }
        }
      }
    }

    let transferKind: TransferKind | null = null;
    if (item.type === 'transfer') {
      const targetAccount = item.targetAccountId
        ? stores.accounts.getById(item.targetAccountId)
        : null;
      transferKind =
        item.transferKind ??
        (targetAccount?.accountGroup === 'liability' ? 'repayment' : 'standard');
    }

    const candidateTx: Transaction = {
      id: this.idGen.nextId(),
      type: item.type,
      transferKind,
      status: 'posted',
      occurredAt: item.occurredAt,
      amountCents: item.amountCents,
      currency: item.currency,
      sourceAccountId: item.sourceAccountId,
      targetAccountId: item.type === 'transfer' ? item.targetAccountId : null,
      categoryId: item.type === 'transfer' ? null : finalCategoryId,
      merchant: item.merchant,
      note: item.note,
      member: '',
      source: 'ai_screenshot',
      externalHash: null,
      createdAt: now,
      updatedAt: now,
    };

    const validatedTx = validateTransactionState(candidateTx, {
      getAccount: (accId) => stores.accounts.getById(accId),
      getCategory: (catId) => stores.categories.getById(catId),
    });

    const createdTx = stores.transactions.create(validatedTx);

    let updatedRule: CategoryCorrectionRule | null = null;
    if ((item.type === 'expense' || item.type === 'income') && finalCategoryId !== null) {
      const userChangedCategory =
        item.categoryId !== null && item.categoryId !== item.originalSuggestedCategoryId;

      if (userChangedCategory || input?.rememberRule === true) {
        const normMerchant = normalizeMerchant(item.merchant);
        let matchType: CorrectionMatchType | null = null;
        let pattern = '';

        if (normMerchant.length > 0) {
          matchType = 'exact_merchant';
          pattern = normMerchant;
        } else {
          const normSig = normalizeFeatureSignature(item.merchant, item.note, item.rawText);
          if (normSig.length > 0) {
            matchType = 'feature_signature';
            pattern = normSig;
          }
        }

        if (matchType && pattern) {
          const existingRule = stores.correctionRules.findByKey(matchType, pattern, item.type);
          if (existingRule) {
            updatedRule = stores.correctionRules.update(existingRule.id, {
              targetCategoryId: finalCategoryId,
              hitCount: existingRule.hitCount + 1,
              updatedAt: now,
            });
          } else {
            updatedRule = stores.correctionRules.create({
              id: this.idGen.nextId(),
              matchType,
              pattern,
              txType: item.type,
              targetCategoryId: finalCategoryId,
              priority: CORRECTION_PRIORITY[matchType],
              hitCount: 1,
              createdAt: now,
              updatedAt: now,
            });
          }
        }
      } else if (item.matchedRuleId) {
        const matchedRule = stores.correctionRules.getById(item.matchedRuleId);
        if (matchedRule && matchedRule.targetCategoryId === finalCategoryId) {
          updatedRule = stores.correctionRules.update(matchedRule.id, {
            hitCount: matchedRule.hitCount + 1,
            updatedAt: now,
          });
        }
      }
    }

    const updatedItem = stores.pendingImports.updateItem(item.id, {
      status: 'confirmed',
      categoryId: item.type === 'transfer' ? null : finalCategoryId,
      confirmedTransactionId: createdTx.id,
      updatedAt: now,
    });

    if (!updatedItem) {
      throw new ClearFlowError('NOT_FOUND', `Pending import item not found: "${item.id}"`);
    }

    return {
      item: updatedItem,
      transaction: createdTx,
      createdCategory,
      updatedRule,
    };
  }
}
