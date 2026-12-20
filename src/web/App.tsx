import { useCallback, useEffect, useState } from 'react';
import type {
  AccountWithBalance,
  Category,
  CreateBackupResult,
  LlmSettingsPublic,
} from '../core/types.ts';
import { ApiError, api } from './api.ts';
import { ImportPendingView } from './components/ImportPendingView.tsx';
import { LedgerView } from './components/LedgerView.tsx';
import { SettingsView } from './components/SettingsView.tsx';

type ActiveTab = 'ledger' | 'import' | 'settings';

export function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('ledger');
  const [ledgerAccountId, setLedgerAccountId] = useState<string>('');
  const [accounts, setAccounts] = useState<AccountWithBalance[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [llmSettings, setLlmSettings] = useState<LlmSettingsPublic | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [bootError, setBootError] = useState<string | null>(null);
  const [quickBackingUp, setQuickBackingUp] = useState(false);
  const [quickBackupResult, setQuickBackupResult] = useState<CreateBackupResult | null>(null);
  const [quickBackupError, setQuickBackupError] = useState<string | null>(null);

  const loadSharedData = useCallback(async () => {
    try {
      const [accList, catList, llm, pending] = await Promise.all([
        api.listAccounts(true),
        api.listCategories({ includeArchived: true }),
        api.getLlmSettings(),
        api.listPendingImports('pending'),
      ]);
      setAccounts(accList);
      setCategories(catList);
      setLlmSettings(llm);
      setPendingCount(pending.items.length);
      setBootError(null);
    } catch (err) {
      setBootError(err instanceof ApiError ? err.message : '无法连接 ClearFlow 本地服务');
    }
  }, []);

  useEffect(() => {
    void loadSharedData();
  }, [loadSharedData]);

  const handleDataMutated = useCallback(async () => {
    await loadSharedData();
    setRefreshNonce((n) => n + 1);
  }, [loadSharedData]);

  const handleSelectAccountForLedger = useCallback((accountId: string) => {
    setLedgerAccountId(accountId);
    setActiveTab('ledger');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  const handleQuickBackup = useCallback(async () => {
    setQuickBackingUp(true);
    setQuickBackupError(null);
    setQuickBackupResult(null);
    try {
      const res = await api.createSnapshotBackup();
      setQuickBackupResult(res);
      setRefreshNonce((n) => n + 1);
    } catch (err) {
      setQuickBackupError(err instanceof ApiError ? err.message : '快照备份失败');
    } finally {
      setQuickBackingUp(false);
    }
  }, []);

  return (
    <div className="app-shell">
      {/* Unified Responsive Navigation: Left Sidebar on Desktop, Top Brand + Bottom Tab Bar on Mobile */}
      <aside className="app-sidebar">
        <div className="brand-block">
          <div className="brand-left">
            <div className="brand-mark" aria-hidden="true">
              清
            </div>
            <div className="brand-text">
              <div className="brand-name">ClearFlow</div>
              <div className="brand-tagline">清流个人记账</div>
            </div>
          </div>
          <button
            type="button"
            data-testid="mobile-quick-backup-btn"
            className="btn btn-secondary btn-xs mobile-only"
            disabled={quickBackingUp}
            onClick={handleQuickBackup}
          >
            {quickBackingUp ? '备份中...' : '☁️ 一键备份'}
          </button>
        </div>

        <nav className="app-nav" aria-label="主导航">
          <button
            type="button"
            data-testid="nav-ledger"
            className={`nav-item ${activeTab === 'ledger' ? 'is-active' : ''}`}
            onClick={() => {
              setLedgerAccountId('');
              setActiveTab('ledger');
            }}
          >
            <span className="nav-icon" aria-hidden="true">
              📒
            </span>
            <span className="nav-label">账本流水</span>
          </button>

          <button
            type="button"
            data-testid="nav-import"
            className={`nav-item ${activeTab === 'import' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('import')}
          >
            <span className="nav-icon" aria-hidden="true">
              📷
            </span>
            <span className="nav-label">识图与导入</span>
            {pendingCount > 0 && (
              <span className="nav-badge tabular-nums" data-testid="nav-pending-badge">
                {pendingCount}
              </span>
            )}
          </button>

          <button
            type="button"
            data-testid="nav-settings"
            className={`nav-item ${activeTab === 'settings' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('settings')}
          >
            <span className="nav-icon" aria-hidden="true">
              ⚙️
            </span>
            <span className="nav-label">账户与设置</span>
          </button>
        </nav>

        <div className="sidebar-footer">
          <button
            type="button"
            data-testid="sidebar-quick-backup-btn"
            className="btn btn-secondary btn-sm sidebar-backup-btn"
            disabled={quickBackingUp}
            onClick={handleQuickBackup}
          >
            {quickBackingUp ? '正在备份快照...' : '☁️ 一键快照备份'}
          </button>
          <div className="sidebar-status">本地 SQLite · 整数分核算</div>
        </div>
      </aside>

      <main className="app-main">
        <div className="app-content">
          {bootError && (
            <div className="alert alert-error" role="alert">
              {bootError}
            </div>
          )}

          {quickBackupError && (
            <div
              className="alert alert-error quick-backup-banner"
              data-testid="quick-backup-error"
              role="alert"
            >
              <div className="alert-row">
                <span>
                  <strong>一键备份失败：</strong>
                  {quickBackupError}
                </span>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={() => setQuickBackupError(null)}
                >
                  关闭
                </button>
              </div>
            </div>
          )}

          {quickBackupResult && (
            <div
              className={`alert ${
                quickBackupResult.backup.gdriveStatus === 'upload_failed'
                  ? 'alert-warning'
                  : 'alert-success'
              } quick-backup-banner`}
              data-testid="quick-backup-banner"
            >
              <div className="alert-row">
                <div>
                  <strong>快照备份已生成：</strong>
                  <code>{quickBackupResult.backup.fileName}</code>（
                  {quickBackupResult.backup.txCount} 笔流水）
                  {quickBackupResult.backup.gdriveStatus === 'uploaded'
                    ? ' · 已上传至 Google Drive'
                    : quickBackupResult.backup.syncCopyPath
                      ? ' · 已镜像至同步目录'
                      : ' · 已保存本地快照'}
                  {quickBackupResult.backup.errorMessage
                    ? `（${quickBackupResult.backup.errorMessage}）`
                    : ''}
                </div>
                <div className="row-actions">
                  {quickBackupResult.backup.gdriveWebViewLink && (
                    <a
                      href={quickBackupResult.backup.gdriveWebViewLink}
                      target="_blank"
                      rel="noreferrer"
                      className="btn btn-xs btn-secondary"
                    >
                      打开 Drive ↗
                    </a>
                  )}
                  <a
                    href={quickBackupResult.downloadUrl}
                    download={quickBackupResult.backup.fileName}
                    className="btn btn-xs btn-secondary"
                  >
                    下载 .db
                  </a>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    onClick={() => {
                      setQuickBackupResult(null);
                      setActiveTab('settings');
                    }}
                  >
                    备份管理
                  </button>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    onClick={() => setQuickBackupResult(null)}
                    aria-label="关闭备份提示"
                  >
                    ✕
                  </button>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'ledger' && (
            <LedgerView
              accounts={accounts}
              categories={categories}
              onDataMutated={handleDataMutated}
              refreshNonce={refreshNonce}
              selectedAccountId={ledgerAccountId}
              onSelectedAccountChange={setLedgerAccountId}
              onNavigateToAccounts={() => setActiveTab('settings')}
            />
          )}

          {activeTab === 'import' && (
            <ImportPendingView
              accounts={accounts}
              categories={categories}
              llmSettings={llmSettings}
              onDataMutated={handleDataMutated}
              onNavigateToSettings={() => setActiveTab('settings')}
              refreshNonce={refreshNonce}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsView
              accounts={accounts}
              categories={categories}
              llmSettings={llmSettings}
              onDataMutated={handleDataMutated}
              refreshNonce={refreshNonce}
              onSelectAccount={handleSelectAccountForLedger}
            />
          )}
        </div>
      </main>
    </div>
  );
}
