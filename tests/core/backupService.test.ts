import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  BackupService,
  extractGoogleDriveFolderId,
  LedgerService,
} from '../../src/core/index.ts';
import type {
  GoogleDriveTokenResponse,
  GoogleDriveTransport,
  GoogleDriveUploadRequest,
  GoogleDriveUploadResult,
} from '../../src/core/index.ts';
import { SqliteUnitOfWork } from '../../src/infra/index.ts';

class MockGoogleDriveTransport implements GoogleDriveTransport {
  readonly uploads: GoogleDriveUploadRequest[] = [];
  readonly refreshes: Array<{ clientId: string; clientSecret: string; refreshToken: string }> = [];
  failUploadMessage: string | null = null;

  async uploadFile(req: GoogleDriveUploadRequest): Promise<GoogleDriveUploadResult> {
    this.uploads.push(req);
    if (this.failUploadMessage) {
      throw new Error(this.failUploadMessage);
    }
    return {
      fileId: `gdrive-file-${this.uploads.length}`,
      name: req.fileName,
      webViewLink: `https://drive.google.com/file/d/gdrive-file-${this.uploads.length}/view`,
    };
  }

  async refreshAccessToken(params: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  }): Promise<GoogleDriveTokenResponse> {
    this.refreshes.push(params);
    return {
      accessToken: 'ya29.refreshed-token-xyz',
      expiresInSeconds: 3600,
    };
  }

  async exchangeAuthCode(): Promise<GoogleDriveTokenResponse> {
    return {
      accessToken: 'ya29.exchanged-access',
      refreshToken: '1//exchanged-refresh',
      expiresInSeconds: 3600,
    };
  }
}

describe('BackupService & SQLite snapshot + Google Drive upload', () => {
  it('extracts Google Drive folder IDs from URLs and bare IDs', () => {
    assert.equal(
      extractGoogleDriveFolderId(
        'https://drive.google.com/drive/folders/1AbC_dEf-12345?usp=sharing',
      ),
      '1AbC_dEf-12345',
    );
    assert.equal(
      extractGoogleDriveFolderId('https://drive.google.com/open?id=9ZzYyXx'),
      '9ZzYyXx',
    );
    assert.equal(extractGoogleDriveFolderId('  plainFolderId_99  '), 'plainFolderId_99');
    assert.equal(extractGoogleDriveFolderId(''), '');
  });

  it('creates an atomic verifiable SQLite snapshot, mirrors to local sync dir, uploads to Drive with OAuth refresh, and handles failures gracefully', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearflow-backup-test-'));
    const dbPath = path.join(tempDir, 'ledger.db');
    const backupDir = path.join(tempDir, 'backups');
    const syncDir = path.join(tempDir, 'gdrive-desktop-sync');

    const uow = new SqliteUnitOfWork(dbPath);
    const ledger = new LedgerService(uow);
    ledger.ensureDefaultCategories();
    const acc = ledger.createAccount({
      name: '快照测试储蓄卡',
      kind: 'debit_card',
      currency: 'CNY',
      initialBalanceCents: 123456,
    });
    const dinner = ledger.listCategories({ type: 'expense' }).find((c) => c.name === '早午晚餐');
    assert.ok(dinner);
    ledger.createTransaction({
      type: 'expense',
      occurredAt: '2026-02-10T12:00:00',
      amountCents: 4500,
      sourceAccountId: acc.id,
      categoryId: dinner.id,
      merchant: '快照餐厅',
    });

    const mockDrive = new MockGoogleDriveTransport();
    const service = new BackupService(uow, {
      backupDir,
      googleDriveTransport: mockDrive,
    });

    try {
      // 1. Configure OAuth + Drive folder URL + local sync directory
      const savedSettings = service.updateBackupSettings({
        autoUploadGdrive: true,
        gdriveFolderId: 'https://drive.google.com/drive/folders/folder_clearflow_01?usp=sharing',
        gdriveClientId: 'client-123.apps.googleusercontent.com',
        gdriveClientSecret: 'GOCSPX-secret-abcdef1234',
        localSyncDir: syncDir,
      });
      assert.equal(savedSettings.gdriveFolderId, 'folder_clearflow_01');
      assert.equal(savedSettings.hasClientSecret, true);
      assert.ok(!savedSettings.clientSecretMasked.includes('abcdef1234'));

      // Complete OAuth flow to obtain access + refresh tokens
      const { authUrl, state } = service.startGoogleDriveOAuth(
        'http://127.0.0.1:3000/api/backups/gdrive/oauth/callback',
      );
      assert.ok(authUrl.includes('accounts.google.com/o/oauth2/v2/auth'));
      assert.ok(authUrl.includes('drive.file'));

      const connected = await service.completeGoogleDriveOAuth({
        code: 'fake-oauth-code',
        state,
        redirectUri: 'http://127.0.0.1:3000/api/backups/gdrive/oauth/callback',
      });
      assert.equal(connected.gdriveConnected, true);
      assert.equal(connected.hasRefreshToken, true);

      // Force token expiration so BackupService exercises automatic refreshAccessToken
      const rawSettings = uow.backupSettings.get()!;
      uow.backupSettings.save({
        ...rawSettings,
        gdriveTokenExpiresAt: '2020-01-01T00:00:00.000Z',
      });

      // 2. Create 1-click snapshot backup
      const created = await service.createSnapshotBackup();
      assert.equal(created.backup.txCount, 1);
      assert.equal(created.backup.accountCount, 1);
      assert.equal(created.backup.gdriveStatus, 'uploaded');
      assert.equal(created.backup.gdriveFileId, 'gdrive-file-1');
      assert.ok(created.backup.gdriveWebViewLink?.includes('gdrive-file-1'));
      assert.ok(created.backup.syncCopyPath && fs.existsSync(created.backup.syncCopyPath));
      assert.equal(mockDrive.refreshes.length, 1);
      assert.equal(mockDrive.uploads.length, 1);
      assert.equal(mockDrive.uploads[0]?.accessToken, 'ya29.refreshed-token-xyz');
      assert.equal(mockDrive.uploads[0]?.folderId, 'folder_clearflow_01');

      // Verify snapshot file is a real, self-contained SQLite DB containing the transaction
      const snapDb = new DatabaseSync(created.backup.localPath);
      try {
        const row = snapDb.prepare('SELECT merchant, amount_cents FROM transactions').get() as {
          merchant: string;
          amount_cents: number;
        };
        assert.equal(row.merchant, '快照餐厅');
        assert.equal(row.amount_cents, 4500);
      } finally {
        snapDb.close();
      }

      // 3. Simulate cloud failure -> local snapshot still succeeds, retry upload succeeds later
      mockDrive.failUploadMessage = 'Temporary 503';
      const failedCloud = await service.createSnapshotBackup();
      assert.equal(failedCloud.backup.gdriveStatus, 'upload_failed');
      assert.ok(failedCloud.backup.errorMessage?.includes('Temporary 503'));
      assert.ok(fs.existsSync(failedCloud.backup.localPath));

      mockDrive.failUploadMessage = null;
      const retried = await service.uploadBackupToGoogleDrive(failedCloud.backup.id);
      assert.equal(retried.gdriveStatus, 'uploaded');
      assert.equal(retried.errorMessage, null);

      // 4. Delete backup removes both file on disk and history row
      assert.equal(service.listBackups().length, 2);
      service.deleteBackup(failedCloud.backup.id);
      assert.equal(service.listBackups().length, 1);
      assert.equal(fs.existsSync(failedCloud.backup.localPath), false);
    } finally {
      uow.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
