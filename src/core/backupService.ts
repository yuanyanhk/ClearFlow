import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { maskApiKey } from './aiImportService.ts';
import { SystemClock, UuidGenerator } from './ports.ts';
import type { Clock, GoogleDriveTransport, IdGenerator, StorageUnitOfWork } from './ports.ts';
import { ClearFlowError } from './types.ts';
import type {
  BackupRecord,
  BackupSettings,
  BackupSettingsPublic,
  CreateBackupInput,
  CreateBackupResult,
  UpdateBackupSettingsInput,
} from './types.ts';
import { assertRequiredNonEmptyString } from './validation.ts';

const GDRIVE_OAUTH_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export interface BackupServiceOptions {
  backupDir: string;
  googleDriveTransport?: GoogleDriveTransport;
  idGenerator?: IdGenerator;
  clock?: Clock;
}

export function extractGoogleDriveFolderId(raw: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return '';
  }
  const folderUrlMatch = /\/folders\/([A-Za-z0-9_-]+)/.exec(trimmed);
  if (folderUrlMatch?.[1]) {
    return folderUrlMatch[1];
  }
  try {
    const url = new URL(trimmed);
    const idParam = url.searchParams.get('id')?.trim();
    if (idParam && /^[A-Za-z0-9_-]+$/.test(idParam)) {
      return idParam;
    }
  } catch {
    // Plain folder ID
  }
  return trimmed;
}

function formatSnapshotTimestamp(iso: string): string {
  return iso.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
}

function isPathInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function toPublicBackupSettings(settings: BackupSettings | null): BackupSettingsPublic {
  if (!settings) {
    return {
      autoUploadGdrive: true,
      gdriveFolderId: '',
      gdriveClientId: '',
      hasClientSecret: false,
      clientSecretMasked: '',
      hasRefreshToken: false,
      hasAccessToken: false,
      gdriveConnected: false,
      gdriveTokenExpiresAt: '',
      localSyncDir: '',
      updatedAt: '',
    };
  }
  const hasRefreshToken = settings.gdriveRefreshToken.trim().length > 0;
  const hasAccessToken = settings.gdriveAccessToken.trim().length > 0;
  return {
    autoUploadGdrive: settings.autoUploadGdrive,
    gdriveFolderId: settings.gdriveFolderId,
    gdriveClientId: settings.gdriveClientId,
    hasClientSecret: settings.gdriveClientSecret.trim().length > 0,
    clientSecretMasked: maskApiKey(settings.gdriveClientSecret),
    hasRefreshToken,
    hasAccessToken,
    gdriveConnected: hasRefreshToken || hasAccessToken,
    gdriveTokenExpiresAt: settings.gdriveTokenExpiresAt,
    localSyncDir: settings.localSyncDir,
    updatedAt: settings.updatedAt,
  };
}

export class BackupService {
  private readonly uow: StorageUnitOfWork;
  private readonly backupDir: string;
  private readonly googleDriveTransport?: GoogleDriveTransport;
  private readonly idGen: IdGenerator;
  private readonly clock: Clock;
  private readonly pendingOAuthStates = new Map<string, number>();

  constructor(uow: StorageUnitOfWork, options: BackupServiceOptions) {
    this.uow = uow;
    this.backupDir = path.resolve(options.backupDir);
    this.googleDriveTransport = options.googleDriveTransport;
    this.idGen = options.idGenerator ?? new UuidGenerator();
    this.clock = options.clock ?? new SystemClock();
  }

  getBackupSettings(): BackupSettingsPublic {
    return toPublicBackupSettings(this.uow.backupSettings.get());
  }

  updateBackupSettings(input: UpdateBackupSettingsInput): BackupSettingsPublic {
    if (!input || typeof input !== 'object') {
      throw new ClearFlowError('VALIDATION_ERROR', 'Backup settings payload must be an object');
    }
    if (input.autoUploadGdrive !== undefined && typeof input.autoUploadGdrive !== 'boolean') {
      throw new ClearFlowError('VALIDATION_ERROR', 'autoUploadGdrive must be a boolean');
    }

    const existing = this.uow.backupSettings.get();
    const existingSecret = existing?.gdriveClientSecret ?? '';
    let nextSecret = existingSecret;
    if (input.clearClientSecret === true) {
      nextSecret = '';
    } else if (typeof input.gdriveClientSecret === 'string') {
      const candidate = input.gdriveClientSecret.trim();
      if (candidate.length > 0 && candidate !== maskApiKey(existingSecret)) {
        nextSecret = candidate;
      }
    }

    let nextRefreshToken = existing?.gdriveRefreshToken ?? '';
    let nextAccessToken = existing?.gdriveAccessToken ?? '';
    let nextExpiresAt = existing?.gdriveTokenExpiresAt ?? '';

    if (input.clearGoogleAuth === true) {
      nextRefreshToken = '';
      nextAccessToken = '';
      nextExpiresAt = '';
    } else if (typeof input.gdriveAccessToken === 'string') {
      const candidateToken = input.gdriveAccessToken.trim();
      if (candidateToken.length > 0) {
        nextAccessToken = candidateToken;
        nextExpiresAt = '';
      }
    }

    const nextFolderId =
      input.gdriveFolderId !== undefined
        ? extractGoogleDriveFolderId(input.gdriveFolderId)
        : (existing?.gdriveFolderId ?? '');

    const nextClientId =
      input.gdriveClientId !== undefined
        ? input.gdriveClientId.trim()
        : (existing?.gdriveClientId ?? '');

    const nextLocalSyncDir =
      input.localSyncDir !== undefined
        ? input.localSyncDir.trim()
        : (existing?.localSyncDir ?? '');

    const saved = this.uow.backupSettings.save({
      autoUploadGdrive:
        input.autoUploadGdrive !== undefined
          ? input.autoUploadGdrive
          : (existing?.autoUploadGdrive ?? true),
      gdriveFolderId: nextFolderId,
      gdriveClientId: nextClientId,
      gdriveClientSecret: nextSecret,
      gdriveRefreshToken: nextRefreshToken,
      gdriveAccessToken: nextAccessToken,
      gdriveTokenExpiresAt: nextExpiresAt,
      localSyncDir: nextLocalSyncDir,
      updatedAt: this.clock.nowIso(),
    });

    return toPublicBackupSettings(saved);
  }

  listBackups(): BackupRecord[] {
    return this.uow.backupRecords.list();
  }

  startGoogleDriveOAuth(redirectUri: string): { authUrl: string; state: string } {
    const settings = this.uow.backupSettings.get();
    const clientId = settings?.gdriveClientId.trim() ?? '';
    const clientSecret = settings?.gdriveClientSecret.trim() ?? '';
    if (!clientId || !clientSecret) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        '请先在备份设置中填写并保存 Google OAuth Client ID 与 Client Secret，再发起授权连接。',
      );
    }

    const nowMs = Date.now();
    for (const [key, expiresAt] of this.pendingOAuthStates.entries()) {
      if (expiresAt <= nowMs) {
        this.pendingOAuthStates.delete(key);
      }
    }

    const state = crypto.randomBytes(18).toString('hex');
    this.pendingOAuthStates.set(state, nowMs + OAUTH_STATE_TTL_MS);

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: GDRIVE_OAUTH_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state,
    });

    return {
      authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
      state,
    };
  }

  async completeGoogleDriveOAuth(params: {
    code: string;
    state: string;
    redirectUri: string;
  }): Promise<BackupSettingsPublic> {
    if (!this.googleDriveTransport) {
      throw new ClearFlowError('INTERNAL_ERROR', 'Google Drive transport is not configured');
    }
    const expiresAt = this.pendingOAuthStates.get(params.state);
    if (!expiresAt || expiresAt <= Date.now()) {
      throw new ClearFlowError('VALIDATION_ERROR', 'Google OAuth state 无效或已过期，请重新发起授权');
    }
    this.pendingOAuthStates.delete(params.state);

    const settings = this.uow.backupSettings.get();
    if (!settings?.gdriveClientId.trim() || !settings.gdriveClientSecret.trim()) {
      throw new ClearFlowError('VALIDATION_ERROR', 'Google OAuth Client ID / Secret 尚未配置');
    }

    const tokenRes = await this.googleDriveTransport.exchangeAuthCode({
      clientId: settings.gdriveClientId.trim(),
      clientSecret: settings.gdriveClientSecret.trim(),
      code: params.code,
      redirectUri: params.redirectUri,
    });

    const tokenExpiresAt = tokenRes.expiresInSeconds
      ? new Date(Date.now() + Math.max(60, tokenRes.expiresInSeconds - 60) * 1000).toISOString()
      : '';

    const saved = this.uow.backupSettings.save({
      ...settings,
      gdriveAccessToken: tokenRes.accessToken,
      gdriveRefreshToken: tokenRes.refreshToken ?? settings.gdriveRefreshToken,
      gdriveTokenExpiresAt: tokenExpiresAt,
      updatedAt: this.clock.nowIso(),
    });

    return toPublicBackupSettings(saved);
  }

  private async resolveValidGoogleAccessToken(settings: BackupSettings): Promise<string> {
    if (!this.googleDriveTransport) {
      throw new ClearFlowError('INTERNAL_ERROR', 'Google Drive transport is not configured');
    }

    const accessToken = settings.gdriveAccessToken.trim();
    const refreshToken = settings.gdriveRefreshToken.trim();
    const expiresAtMs = settings.gdriveTokenExpiresAt
      ? Date.parse(settings.gdriveTokenExpiresAt)
      : Number.NaN;
    const isExpired = Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now() + 30_000;

    if (accessToken && !isExpired) {
      return accessToken;
    }

    if (refreshToken && settings.gdriveClientId.trim() && settings.gdriveClientSecret.trim()) {
      const refreshed = await this.googleDriveTransport.refreshAccessToken({
        clientId: settings.gdriveClientId.trim(),
        clientSecret: settings.gdriveClientSecret.trim(),
        refreshToken,
      });
      const nextExpiresAt = refreshed.expiresInSeconds
        ? new Date(
            Date.now() + Math.max(60, refreshed.expiresInSeconds - 60) * 1000,
          ).toISOString()
        : '';
      this.uow.backupSettings.save({
        ...settings,
        gdriveAccessToken: refreshed.accessToken,
        gdriveRefreshToken: refreshed.refreshToken ?? refreshToken,
        gdriveTokenExpiresAt: nextExpiresAt,
        updatedAt: this.clock.nowIso(),
      });
      return refreshed.accessToken;
    }

    if (accessToken) {
      return accessToken;
    }

    throw new ClearFlowError(
      'VALIDATION_ERROR',
      '尚未连接 Google Drive（请先授权连接 OAuth 或填写 Access Token）',
    );
  }

  async createSnapshotBackup(input?: CreateBackupInput): Promise<CreateBackupResult> {
    if (typeof this.uow.createSnapshotFile !== 'function') {
      throw new ClearFlowError('INTERNAL_ERROR', 'Snapshot backup is not supported by storage layer');
    }

    const now = this.clock.nowIso();
    const id = this.idGen.nextId();
    const shortSuffix = id.replace(/[^A-Za-z0-9]/g, '').slice(0, 6) || 'snap';
    const fileName = `clearflow-backup-${formatSnapshotTimestamp(now)}-${shortSuffix}.db`;
    fs.mkdirSync(this.backupDir, { recursive: true });
    const localPath = path.join(this.backupDir, fileName);

    this.uow.createSnapshotFile(localPath);
    const stat = fs.statSync(localPath);
    const txCount = this.uow.transactions.list({ limit: 0 }).totalCount;
    const accountCount = this.uow.accounts.list({ includeArchived: true }).length;

    const settings = this.uow.backupSettings.get();
    let syncCopyPath: string | null = null;
    let errorMessage: string | null = null;

    if (settings?.localSyncDir.trim()) {
      try {
        const targetSyncDir = path.resolve(settings.localSyncDir.trim());
        fs.mkdirSync(targetSyncDir, { recursive: true });
        const dest = path.join(targetSyncDir, fileName);
        fs.copyFileSync(localPath, dest);
        syncCopyPath = dest;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errorMessage = `本地同步目录镜像失败：${msg}`;
      }
    }

    const hasDriveAuth = Boolean(
      settings &&
        (settings.gdriveRefreshToken.trim() || settings.gdriveAccessToken.trim()),
    );
    const shouldUploadToDrive =
      input?.uploadToGoogleDrive === true ||
      (input?.uploadToGoogleDrive !== false &&
        Boolean(settings?.autoUploadGdrive) &&
        hasDriveAuth);

    let gdriveStatus: BackupRecord['gdriveStatus'] = 'local_only';
    let gdriveFileId: string | null = null;
    let gdriveWebViewLink: string | null = null;

    if (shouldUploadToDrive) {
      if (!settings || !hasDriveAuth) {
        gdriveStatus = 'upload_failed';
        errorMessage = [
          errorMessage,
          '尚未连接 Google Drive，仅保留了本地快照。请先在备份设置中连接 Google Drive。',
        ]
          .filter(Boolean)
          .join('；');
      } else {
        try {
          const token = await this.resolveValidGoogleAccessToken(settings);
          const fileBytes = fs.readFileSync(localPath);
          const uploaded = await this.googleDriveTransport!.uploadFile({
            accessToken: token,
            fileName,
            mimeType: 'application/vnd.sqlite3',
            content: fileBytes,
            folderId: settings.gdriveFolderId || undefined,
          });
          gdriveStatus = 'uploaded';
          gdriveFileId = uploaded.fileId;
          gdriveWebViewLink = uploaded.webViewLink;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          gdriveStatus = 'upload_failed';
          errorMessage = [errorMessage, `Google Drive 上传失败：${msg}`]
            .filter(Boolean)
            .join('；');
        }
      }
    }

    const record = this.uow.backupRecords.create({
      id,
      fileName,
      localPath,
      sizeBytes: stat.size,
      txCount,
      accountCount,
      gdriveStatus,
      gdriveFileId,
      gdriveWebViewLink,
      syncCopyPath,
      errorMessage,
      createdAt: now,
    });

    return {
      backup: record,
      downloadUrl: `/api/backups/${encodeURIComponent(record.id)}/download`,
    };
  }

  async uploadBackupToGoogleDrive(backupId: string): Promise<BackupRecord> {
    const id = assertRequiredNonEmptyString(backupId, 'backupId');
    const existing = this.uow.backupRecords.getById(id);
    if (!existing) {
      throw new ClearFlowError('NOT_FOUND', `Backup not found: "${id}"`);
    }
    if (!isPathInsideDir(this.backupDir, existing.localPath) || !fs.existsSync(existing.localPath)) {
      throw new ClearFlowError('NOT_FOUND', `Local snapshot file missing for backup "${id}"`);
    }

    const settings = this.uow.backupSettings.get();
    if (!settings) {
      throw new ClearFlowError('VALIDATION_ERROR', '尚未配置 Google Drive 备份授权');
    }

    try {
      const token = await this.resolveValidGoogleAccessToken(settings);
      const fileBytes = fs.readFileSync(existing.localPath);
      const uploaded = await this.googleDriveTransport!.uploadFile({
        accessToken: token,
        fileName: existing.fileName,
        mimeType: 'application/vnd.sqlite3',
        content: fileBytes,
        folderId: settings.gdriveFolderId || undefined,
      });
      const updated = this.uow.backupRecords.update(id, {
        gdriveStatus: 'uploaded',
        gdriveFileId: uploaded.fileId,
        gdriveWebViewLink: uploaded.webViewLink,
        errorMessage: null,
      });
      if (!updated) {
        throw new ClearFlowError('NOT_FOUND', `Backup not found: "${id}"`);
      }
      return updated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.uow.backupRecords.update(id, {
        gdriveStatus: 'upload_failed',
        errorMessage: `Google Drive 上传失败：${msg}`,
      });
      if (err instanceof ClearFlowError) {
        throw err;
      }
      throw new ClearFlowError('LLM_UPSTREAM_ERROR', `Google Drive upload failed: ${msg}`);
    }
  }

  readBackupFile(backupId: string): { fileName: string; content: Buffer } {
    const id = assertRequiredNonEmptyString(backupId, 'backupId');
    const existing = this.uow.backupRecords.getById(id);
    if (!existing) {
      throw new ClearFlowError('NOT_FOUND', `Backup not found: "${id}"`);
    }
    if (!isPathInsideDir(this.backupDir, existing.localPath) || !fs.existsSync(existing.localPath)) {
      throw new ClearFlowError('NOT_FOUND', `Backup snapshot file not found on disk: "${existing.fileName}"`);
    }
    return {
      fileName: existing.fileName,
      content: fs.readFileSync(existing.localPath),
    };
  }

  deleteBackup(backupId: string): void {
    const id = assertRequiredNonEmptyString(backupId, 'backupId');
    const existing = this.uow.backupRecords.getById(id);
    if (!existing) {
      throw new ClearFlowError('NOT_FOUND', `Backup not found: "${id}"`);
    }
    if (isPathInsideDir(this.backupDir, existing.localPath) && fs.existsSync(existing.localPath)) {
      try {
        fs.unlinkSync(existing.localPath);
      } catch {
        // Proceed with removing metadata if file was already unlinked
      }
    }
    this.uow.backupRecords.delete(id);
  }
}
