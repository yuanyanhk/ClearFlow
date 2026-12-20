import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { ClearFlowError } from '../../src/core/index.ts';
import {
  buildChatCompletionsPayload,
  normalizeChatCompletionsUrl,
  OpenAiVisionTransport,
} from '../../src/infra/index.ts';
import { SAMPLE_COFFEE_BILL_PNG_DATA_URL } from '../fixtures/billScreenshots.ts';

async function withStubServer(
  handler: (req: http.IncomingMessage, bodyText: string, res: http.ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      handler(req, bodyText, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

describe('OpenAiVisionTransport', () => {
  it('normalizes apiBaseUrl to /chat/completions and rejects empty URL', () => {
    assert.equal(
      normalizeChatCompletionsUrl('https://api.example.invalid/v1/'),
      'https://api.example.invalid/v1/chat/completions',
    );
    assert.equal(
      normalizeChatCompletionsUrl('https://api.example.invalid/v1/chat/completions'),
      'https://api.example.invalid/v1/chat/completions',
    );
    assert.throws(
      () => normalizeChatCompletionsUrl('   '),
      (err: unknown) => err instanceof ClearFlowError && err.code === 'LLM_NOT_CONFIGURED',
    );
  });

  it('sends OpenAI-compatible multimodal payload with Bearer auth and extracts assistant message content', async () => {
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody: Record<string, unknown> | null = null;

    await withStubServer(
      (req, bodyText, res) => {
        capturedUrl = req.url ?? '';
        capturedAuth = req.headers.authorization ?? '';
        capturedBody = JSON.parse(bodyText) as Record<string, unknown>;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '{"items":[]}',
                },
              },
            ],
          }),
        );
      },
      async (baseUrl) => {
        const transport = new OpenAiVisionTransport();
        const result = await transport.recognizeBill({
          apiBaseUrl: `${baseUrl}/v1/`,
          apiKey: 'sk-stub-secret-999',
          model: 'gpt-4o-mini',
          timeoutMs: 5000,
          systemPrompt: 'sys-prompt',
          userPrompt: 'user-prompt',
          imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
        });

        assert.equal(result, '{"items":[]}');
        assert.equal(capturedUrl, '/v1/chat/completions');
        assert.equal(capturedAuth, 'Bearer sk-stub-secret-999');
        assert.ok(capturedBody);
        const body = capturedBody as Record<string, unknown>;
        assert.equal(body.model, 'gpt-4o-mini');
        const messages = body.messages as Array<{ role: string; content: unknown }>;
        assert.equal(messages[0]?.role, 'system');
        assert.equal(messages[0]?.content, 'sys-prompt');
        const userParts = messages[1]?.content as Array<Record<string, unknown>>;
        assert.equal(userParts[0]?.type, 'text');
        assert.equal(userParts[0]?.text, 'user-prompt');
        assert.equal(userParts[1]?.type, 'image_url');
        assert.deepEqual(userParts[1]?.image_url, { url: SAMPLE_COFFEE_BILL_PNG_DATA_URL });
      },
    );
  });

  it('maps request timeouts to ClearFlowError LLM_TIMEOUT (504)', async () => {
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;
    await withStubServer(
      (_req, _body, res) => {
        pendingTimer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{}');
          }
        }, 400);
      },
      async (baseUrl) => {
        const transport = new OpenAiVisionTransport();
        await assert.rejects(
          () =>
            transport.recognizeBill({
              apiBaseUrl: `${baseUrl}/v1`,
              apiKey: 'sk-timeout',
              model: 'gpt-4o-mini',
              timeoutMs: 50,
              systemPrompt: 'sys',
              userPrompt: 'usr',
              imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
            }),
          (err: unknown) =>
            err instanceof ClearFlowError &&
            err.code === 'LLM_TIMEOUT' &&
            err.statusCode === 504,
        );
        if (pendingTimer) {
          clearTimeout(pendingTimer);
        }
      },
    );
  });

  it('maps HTTP 500 upstream errors to ClearFlowError LLM_UPSTREAM_ERROR (502)', async () => {
    await withStubServer(
      (_req, _body, res) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Internal upstream boom' } }));
      },
      async (baseUrl) => {
        const transport = new OpenAiVisionTransport();
        await assert.rejects(
          () =>
            transport.recognizeBill({
              apiBaseUrl: `${baseUrl}/v1`,
              apiKey: 'sk-err',
              model: 'gpt-4o-mini',
              timeoutMs: 5000,
              systemPrompt: 'sys',
              userPrompt: 'usr',
              imageBase64DataUrl: SAMPLE_COFFEE_BILL_PNG_DATA_URL,
            }),
          (err: unknown) =>
            err instanceof ClearFlowError &&
            err.code === 'LLM_UPSTREAM_ERROR' &&
            err.statusCode === 502,
        );
      },
    );
  });

  it('sends plain text user message when imageBase64DataUrl is omitted for CSV/text documents', async () => {
    let capturedBody: unknown = null;

    await withStubServer(
      (_req, body, res) => {
        capturedBody = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '{"items":[]}' } }] }));
      },
      async (baseUrl) => {
        const transport = new OpenAiVisionTransport();
        const result = await transport.recognizeBill({
          apiBaseUrl: `${baseUrl}/v1`,
          apiKey: 'sk-text-doc',
          model: 'gpt-4o-mini',
          timeoutMs: 5000,
          systemPrompt: 'sys-doc',
          userPrompt: 'csv-user-prompt',
        });

        assert.equal(result, '{"items":[]}');
        const body = capturedBody as { messages: Array<{ role: string; content: unknown }> };
        assert.equal(body.messages[0]?.content, 'sys-doc');
        assert.equal(body.messages[1]?.content, 'csv-user-prompt');
      },
    );
  });

  it('adds reasoning.effort="max" and provider routing JSON for OpenRouter requests only', () => {
    const openRouterUrl = normalizeChatCompletionsUrl('https://openrouter.ai/api/v1');

    const pinnedPayload = buildChatCompletionsPayload(
      {
        apiBaseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or-test',
        model: 'deepseek/deepseek-r1',
        timeoutMs: 90000,
        systemPrompt: 'sys',
        userPrompt: 'usr',
        openRouterProvider: {
          only: ['relace/prime'],
          allowFallbacks: false,
        },
      },
      openRouterUrl,
    );
    assert.deepEqual(pinnedPayload.reasoning, { effort: 'max' });
    assert.deepEqual(pinnedPayload.provider, {
      only: ['relace/prime'],
      allow_fallbacks: false,
    });

    const autoPayload = buildChatCompletionsPayload(
      {
        apiBaseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or-test',
        model: 'deepseek/deepseek-chat',
        timeoutMs: 90000,
        systemPrompt: 'sys',
        userPrompt: 'usr',
      },
      openRouterUrl,
    );
    assert.deepEqual(autoPayload.reasoning, { effort: 'max' });
    assert.equal(autoPayload.provider, undefined);

    const openaiUrl = normalizeChatCompletionsUrl('https://api.openai.com/v1');
    const openaiPayload = buildChatCompletionsPayload(
      {
        apiBaseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-openai-test',
        model: 'gpt-4o-mini',
        timeoutMs: 90000,
        systemPrompt: 'sys',
        userPrompt: 'usr',
        openRouterProvider: {
          only: ['relace/prime'],
          allowFallbacks: false,
        },
      },
      openaiUrl,
    );
    assert.equal(openaiPayload.reasoning, undefined);
    assert.equal(openaiPayload.provider, undefined);
  });

  it('maps body-read timeout after HTTP 200 headers (OpenRouter keep-alive style) to LLM_TIMEOUT (504)', async () => {
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;
    await withStubServer(
      (_req, _body, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('   \n');
        pendingTimer = setTimeout(() => {
          if (!res.writableEnded) {
            res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
          }
        }, 400);
      },
      async (baseUrl) => {
        const transport = new OpenAiVisionTransport();
        await assert.rejects(
          () =>
            transport.recognizeBill({
              apiBaseUrl: `${baseUrl}/v1`,
              apiKey: 'sk-openrouter-slow',
              model: 'deepseek/deepseek-r1',
              timeoutMs: 60,
              systemPrompt: 'sys',
              userPrompt: 'usr',
            }),
          (err: unknown) =>
            err instanceof ClearFlowError &&
            err.code === 'LLM_TIMEOUT' &&
            err.statusCode === 504,
        );
        if (pendingTimer) {
          clearTimeout(pendingTimer);
        }
      },
    );
  });

  it('surfaces inline error objects in HTTP 200 JSON responses (OpenRouter provider error)', async () => {
    await withStubServer(
      (_req, _body, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: 'Provider returned error: rate limited',
              code: 429,
            },
          }),
        );
      },
      async (baseUrl) => {
        const transport = new OpenAiVisionTransport();
        await assert.rejects(
          () =>
            transport.recognizeBill({
              apiBaseUrl: `${baseUrl}/v1`,
              apiKey: 'sk-openrouter-err',
              model: 'deepseek/deepseek-chat',
              timeoutMs: 5000,
              systemPrompt: 'sys',
              userPrompt: 'usr',
            }),
          (err: unknown) =>
            err instanceof ClearFlowError &&
            err.code === 'LLM_UPSTREAM_ERROR' &&
            err.message.includes('rate limited'),
        );
      },
    );
  });

  it('maps finish_reason="length" to ClearFlowError LLM_OUTPUT_TRUNCATED (422)', async () => {
    await withStubServer(
      (_req, _body, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'length',
                message: { content: '{"items":[{"occurredAt":"2026-02-01' },
              },
            ],
          }),
        );
      },
      async (baseUrl) => {
        const transport = new OpenAiVisionTransport();
        await assert.rejects(
          () =>
            transport.recognizeBill({
              apiBaseUrl: `${baseUrl}/v1`,
              apiKey: 'sk-openrouter-trunc',
              model: 'deepseek/deepseek-r1',
              timeoutMs: 5000,
              systemPrompt: 'sys',
              userPrompt: 'usr',
            }),
          (err: unknown) =>
            err instanceof ClearFlowError &&
            err.code === 'LLM_OUTPUT_TRUNCATED' &&
            err.statusCode === 422,
        );
      },
    );
  });
});
