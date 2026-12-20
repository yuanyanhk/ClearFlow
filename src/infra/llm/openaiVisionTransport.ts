import { isOpenRouterBaseUrl } from '../../core/openRouter.ts';
import type { LlmVisionRequest, LlmVisionTransport } from '../../core/ports.ts';
import { ClearFlowError } from '../../core/types.ts';

const DEFAULT_TIMEOUT_MS = 90_000;

function isAbortOrTimeoutError(err: unknown): boolean {
  const errName = err instanceof Error ? err.name : '';
  const errMessage = err instanceof Error ? err.message : String(err);
  return (
    errName === 'TimeoutError' ||
    errName === 'AbortError' ||
    /timeout|timed out|aborted/i.test(errMessage)
  );
}

export function normalizeChatCompletionsUrl(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new ClearFlowError('LLM_NOT_CONFIGURED', 'LLM apiBaseUrl must not be empty');
  }
  return trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`;
}

function extractMessageContent(payload: unknown): string {
  if (!payload || typeof payload !== 'object') {
    throw new ClearFlowError('LLM_UPSTREAM_ERROR', 'LLM response payload is not a JSON object');
  }
  const root = payload as Record<string, unknown>;
  if (root.error && typeof root.error === 'object') {
    const errObj = root.error as Record<string, unknown>;
    const errMsg = typeof errObj.message === 'string' ? errObj.message.trim() : '';
    const errCode =
      typeof errObj.code === 'string' || typeof errObj.code === 'number'
        ? ` (${String(errObj.code)})`
        : '';
    throw new ClearFlowError(
      'LLM_UPSTREAM_ERROR',
      errMsg
        ? `LLM upstream error${errCode}: ${errMsg}`
        : `LLM upstream returned an error payload${errCode}`,
    );
  }
  const choices = root.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new ClearFlowError('LLM_UPSTREAM_ERROR', 'LLM response missing non-empty choices array');
  }
  const firstChoice = choices[0];
  if (!firstChoice || typeof firstChoice !== 'object') {
    throw new ClearFlowError('LLM_UPSTREAM_ERROR', 'LLM response choice[0] is invalid');
  }
  const choiceObj = firstChoice as Record<string, unknown>;
  const finishReason =
    typeof choiceObj.finish_reason === 'string' ? choiceObj.finish_reason.trim().toLowerCase() : '';
  if (finishReason === 'length') {
    throw new ClearFlowError(
      'LLM_OUTPUT_TRUNCATED',
      'LLM output was truncated (finish_reason=length): response exceeded max output tokens',
    );
  }
  const message = choiceObj.message;
  if (!message || typeof message !== 'object') {
    throw new ClearFlowError('LLM_UPSTREAM_ERROR', 'LLM response choice[0] missing message object');
  }
  const content = (message as Record<string, unknown>).content;
  if (typeof content === 'string') {
    if (!content.trim()) {
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', 'LLM response message content is empty');
    }
    return content;
  }
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => {
        if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
          return (part as Record<string, unknown>).text as string;
        }
        return '';
      })
      .join('')
      .trim();
    if (joined) {
      return joined;
    }
  }
  throw new ClearFlowError(
    'LLM_UPSTREAM_ERROR',
    'LLM response missing choices[0].message.content string',
  );
}

export function buildChatCompletionsPayload(
  req: LlmVisionRequest,
  resolvedUrl: string,
): Record<string, unknown> {
  const userMessageContent = req.imageBase64DataUrl
    ? [
        { type: 'text', text: req.userPrompt },
        { type: 'image_url', image_url: { url: req.imageBase64DataUrl } },
      ]
    : req.userPrompt;

  const payload: Record<string, unknown> = {
    model: req.model,
    messages: [
      { role: 'system', content: req.systemPrompt },
      {
        role: 'user',
        content: userMessageContent,
      },
    ],
    temperature: 0.1,
  };

  if (isOpenRouterBaseUrl(resolvedUrl)) {
    payload.reasoning = {
      effort: 'max',
    };

    const pinnedOnly = (req.openRouterProvider?.only ?? [])
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (pinnedOnly.length > 0) {
      payload.provider = {
        only: pinnedOnly,
        allow_fallbacks: req.openRouterProvider?.allowFallbacks ?? false,
      };
    }
  }

  return payload;
}

export class OpenAiVisionTransport implements LlmVisionTransport {
  async recognizeBill(req: LlmVisionRequest): Promise<string> {
    const url = normalizeChatCompletionsUrl(req.apiBaseUrl);
    const timeoutMs =
      typeof req.timeoutMs === 'number' && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
        ? req.timeoutMs
        : DEFAULT_TIMEOUT_MS;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    const apiKey = req.apiKey.trim();
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const body = JSON.stringify(buildChatCompletionsPayload(req, url));

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : String(err);
      if (isAbortOrTimeoutError(err)) {
        throw new ClearFlowError(
          'LLM_TIMEOUT',
          `大模型请求超时（当前超时：${timeoutMs}ms，可在「账户与设置」中调大请求超时）：${errMessage}`,
        );
      }
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', `LLM network error: ${errMessage}`);
    }

    if (!response.ok) {
      let detail = '';
      try {
        detail = (await response.text()).slice(0, 500).trim();
      } catch (err) {
        if (isAbortOrTimeoutError(err)) {
          throw new ClearFlowError(
            'LLM_TIMEOUT',
            `读取大模型错误响应超时（HTTP ${response.status}，当前超时：${timeoutMs}ms）`,
          );
        }
        detail = '';
      }
      throw new ClearFlowError(
        'LLM_UPSTREAM_ERROR',
        detail
          ? `LLM upstream returned HTTP ${response.status}: ${detail}`
          : `LLM upstream returned HTTP ${response.status}`,
      );
    }

    let rawText: string;
    try {
      rawText = await response.text();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isAbortOrTimeoutError(err)) {
        throw new ClearFlowError(
          'LLM_TIMEOUT',
          `大模型响应读取超时（已收到 HTTP 200 但生成耗时超过 ${timeoutMs}ms）。OpenRouter / DeepSeek 或长账单识别耗时较长，建议在「账户与设置」中将请求超时调大（如 90000~120000ms），或换用更快的非推理模型。`,
        );
      }
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', `Failed to read LLM response body: ${msg}`);
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawText.trim());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const preview = rawText.trim().slice(0, 160);
      throw new ClearFlowError(
        'LLM_UPSTREAM_ERROR',
        preview
          ? `LLM upstream returned malformed JSON (${msg}): ${preview}`
          : `LLM upstream returned malformed JSON: ${msg}`,
      );
    }

    return extractMessageContent(rawJson);
  }
}
