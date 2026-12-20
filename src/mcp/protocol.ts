import type { McpLedgerAdapterPort } from '../core/contracts/extensions.ts';
import { ClearFlowError } from '../core/index.ts';

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const SERVER_INSTRUCTIONS = [
  'ClearFlow personal bookkeeping MCP server.',
  'All monetary values use integer cents (e.g. 3250 = 32.50) separated by currency code.',
  'Read clearflow://accounts and clearflow://categories first to obtain valid accountId and categoryId values.',
  'All write/import/modify tools require userConfirmed: true after explicit human approval, and creation/import tools require an idempotencyKey (8-128 chars) for safe retries.',
].join(' ');

function makeError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

function makeSuccess(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

export async function handleMcpJsonRpcMessage(
  adapter: McpLedgerAdapterPort,
  rawMessage: unknown,
): Promise<JsonRpcResponse | null> {
  if (!rawMessage || typeof rawMessage !== 'object' || Array.isArray(rawMessage)) {
    return makeError(null, -32600, 'Invalid JSON-RPC request object');
  }

  const msg = rawMessage as Record<string, unknown>;
  const hasId = 'id' in msg && msg.id !== undefined;
  const id: JsonRpcId =
    typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null ? msg.id : null;

  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method.trim()) {
    return hasId ? makeError(id, -32600, 'Invalid Request: expected jsonrpc="2.0" and method') : null;
  }

  const method = msg.method.trim();
  const params =
    msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
      ? (msg.params as Record<string, unknown>)
      : {};

  // JSON-RPC notifications (no id) require no response
  if (!hasId) {
    return null;
  }

  try {
    switch (method) {
      case 'initialize': {
        const requestedVersion =
          typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_PROTOCOL_VERSION;
        return makeSuccess(id, {
          protocolVersion,
          capabilities: {
            resources: {},
            tools: {},
          },
          serverInfo: {
            name: 'clearflow-mcp',
            version: '1.0.0',
          },
          instructions: SERVER_INSTRUCTIONS,
        });
      }

      case 'ping':
        return makeSuccess(id, {});

      case 'resources/list':
        return makeSuccess(id, {
          resources: adapter.listResources().map((r) => ({
            uri: r.uri,
            name: r.name,
            description: r.description,
            mimeType: r.mimeType,
          })),
        });

      case 'resources/read': {
        const uri = typeof params.uri === 'string' ? params.uri.trim() : '';
        if (!uri) {
          return makeError(id, -32602, 'Invalid params: uri must be a non-empty string');
        }
        const content = await adapter.readResource(uri);
        return makeSuccess(id, {
          contents: [content],
        });
      }

      case 'tools/list':
        return makeSuccess(id, {
          tools: adapter.listTools().map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        });

      case 'tools/call': {
        const toolName = typeof params.name === 'string' ? params.name.trim() : '';
        if (!toolName) {
          return makeError(id, -32602, 'Invalid params: tool name must be a non-empty string');
        }
        const toolArgs =
          params.arguments &&
          typeof params.arguments === 'object' &&
          !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};

        const result = await adapter.callTool(toolName, toolArgs);
        if (result.ok) {
          return makeSuccess(id, {
            content: [
              {
                type: 'text',
                text: JSON.stringify(result.data, null, 2),
              },
            ],
            isError: false,
          });
        }
        return makeSuccess(id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: result.error }, null, 2),
            },
          ],
          isError: true,
        });
      }

      default:
        return makeError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (err instanceof ClearFlowError) {
      const rpcCode =
        err.code === 'NOT_FOUND' || err.code === 'VALIDATION_ERROR' ? -32602 : -32603;
      return makeError(id, rpcCode, err.message, { code: err.code });
    }
    const message = err instanceof Error ? err.message : String(err);
    return makeError(id, -32603, message);
  }
}
