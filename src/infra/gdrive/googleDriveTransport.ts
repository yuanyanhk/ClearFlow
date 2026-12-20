import crypto from 'node:crypto';
import type {
  GoogleDriveTokenResponse,
  GoogleDriveTransport,
  GoogleDriveUploadRequest,
  GoogleDriveUploadResult,
} from '../../core/ports.ts';
import { ClearFlowError } from '../../core/types.ts';

const GDRIVE_UPLOAD_URL =
  'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink';
const GDRIVE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_OAUTH_TIMEOUT_MS = 30_000;

export function buildMultipartRelatedBody(params: {
  metadata: Record<string, unknown>;
  content: Buffer;
  mimeType: string;
  boundary: string;
}): Buffer {
  const metadataPart = Buffer.from(
    `--${params.boundary}\r\n` +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      `${JSON.stringify(params.metadata)}\r\n` +
      `--${params.boundary}\r\n` +
      `Content-Type: ${params.mimeType}\r\n\r\n`,
    'utf8',
  );
  const closingPart = Buffer.from(`\r\n--${params.boundary}--\r\n`, 'utf8');
  return Buffer.concat([metadataPart, params.content, closingPart]);
}

async function parseJsonOrThrow(response: Response, context: string): Promise<Record<string, unknown>> {
  const rawText = await response.text();
  let parsed: unknown = null;
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      if (!response.ok) {
        throw new ClearFlowError(
          'LLM_UPSTREAM_ERROR',
          `${context} failed (HTTP ${response.status}): ${rawText.slice(0, 300)}`,
        );
      }
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', `${context} returned non-JSON response`);
    }
  }

  if (!response.ok) {
    const errObj =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const nestedErr =
      errObj?.error && typeof errObj.error === 'object'
        ? (errObj.error as Record<string, unknown>)
        : null;
    const detail =
      (typeof nestedErr?.message === 'string' && nestedErr.message) ||
      (typeof errObj?.error_description === 'string' && errObj.error_description) ||
      (typeof errObj?.error === 'string' && errObj.error) ||
      rawText.slice(0, 300);
    throw new ClearFlowError(
      'LLM_UPSTREAM_ERROR',
      detail
        ? `${context} failed (HTTP ${response.status}): ${detail}`
        : `${context} failed (HTTP ${response.status})`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ClearFlowError('LLM_UPSTREAM_ERROR', `${context} returned unexpected payload`);
  }
  return parsed as Record<string, unknown>;
}

export class GoogleDriveHttpTransport implements GoogleDriveTransport {
  private readonly uploadUrl: string;
  private readonly tokenUrl: string;

  constructor(options?: { uploadUrl?: string; tokenUrl?: string }) {
    this.uploadUrl = options?.uploadUrl ?? GDRIVE_UPLOAD_URL;
    this.tokenUrl = options?.tokenUrl ?? GDRIVE_OAUTH_TOKEN_URL;
  }

  async uploadFile(req: GoogleDriveUploadRequest): Promise<GoogleDriveUploadResult> {
    const boundary = `clearflow_${crypto.randomBytes(12).toString('hex')}`;
    const metadata: Record<string, unknown> = {
      name: req.fileName,
      mimeType: req.mimeType,
    };
    if (req.folderId?.trim()) {
      metadata.parents = [req.folderId.trim()];
    }

    const body = buildMultipartRelatedBody({
      metadata,
      content: req.content,
      mimeType: req.mimeType,
      boundary,
    });

    let response: Response;
    try {
      response = await fetch(this.uploadUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${req.accessToken.trim()}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(DEFAULT_UPLOAD_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', `Google Drive upload network error: ${msg}`);
    }

    const json = await parseJsonOrThrow(response, 'Google Drive upload');
    const fileId = typeof json.id === 'string' ? json.id : '';
    if (!fileId) {
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', 'Google Drive upload response missing file id');
    }

    return {
      fileId,
      name: typeof json.name === 'string' ? json.name : req.fileName,
      webViewLink:
        typeof json.webViewLink === 'string' && json.webViewLink.trim()
          ? json.webViewLink.trim()
          : `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`,
    };
  }

  async refreshAccessToken(params: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  }): Promise<GoogleDriveTokenResponse> {
    const form = new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      refresh_token: params.refreshToken,
      grant_type: 'refresh_token',
    });

    let response: Response;
    try {
      response = await fetch(this.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: AbortSignal.timeout(DEFAULT_OAUTH_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', `Google OAuth token refresh failed: ${msg}`);
    }

    const json = await parseJsonOrThrow(response, 'Google OAuth refresh');
    const accessToken = typeof json.access_token === 'string' ? json.access_token.trim() : '';
    if (!accessToken) {
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', 'Google OAuth refresh missing access_token');
    }
    return {
      accessToken,
      refreshToken:
        typeof json.refresh_token === 'string' && json.refresh_token.trim()
          ? json.refresh_token.trim()
          : undefined,
      expiresInSeconds:
        typeof json.expires_in === 'number' && Number.isFinite(json.expires_in)
          ? json.expires_in
          : undefined,
    };
  }

  async exchangeAuthCode(params: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
  }): Promise<GoogleDriveTokenResponse> {
    const form = new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      code: params.code,
      redirect_uri: params.redirectUri,
      grant_type: 'authorization_code',
    });

    let response: Response;
    try {
      response = await fetch(this.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: AbortSignal.timeout(DEFAULT_OAUTH_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', `Google OAuth code exchange failed: ${msg}`);
    }

    const json = await parseJsonOrThrow(response, 'Google OAuth exchange');
    const accessToken = typeof json.access_token === 'string' ? json.access_token.trim() : '';
    if (!accessToken) {
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', 'Google OAuth exchange missing access_token');
    }
    return {
      accessToken,
      refreshToken:
        typeof json.refresh_token === 'string' && json.refresh_token.trim()
          ? json.refresh_token.trim()
          : undefined,
      expiresInSeconds:
        typeof json.expires_in === 'number' && Number.isFinite(json.expires_in)
          ? json.expires_in
          : undefined,
    };
  }
}
