import { useEffect, useMemo, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { isOpenRouterBaseUrl } from '../../core/openRouter.ts';
import type {
  AccountKind,
  AccountWithBalance,
  BackupRecord,
  BackupSettingsPublic,
  Category,
  CategoryCorrectionRule,
  CategoryType,
  LlmSettingsPublic,
} from '../../core/types.ts';
import { ApiError, api } from '../api.ts';
import {
  accountKindLabel,
  categorySourceLabel,
  centsToPlainDecimal,
  correctionMatchTypeLabel,
  formatCents,
  formatDisplayDateTime,
  fromDatetimeLocalValue,
  getCategoryDisplayName,
  nowLocalDatetimeValue,
  parseDecimalToCents,
} from '../format.ts';

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${Math.max(0, Math.round(bytes))} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface SettingsViewProps {
  accounts: AccountWithBalance[];
  categories: Category[];
  llmSettings: LlmSettingsPublic | null;
  onDataMutated: () => Promise<void>;
  refreshNonce: number;
  onSelectAccount?: (accountId: string) => void;
}

const ACCOUNT_KIND_OPTIONS: { value: AccountKind; label: string }[] = [
  { value: 'ewallet', label: '电子钱包（资产）' },
  { value: 'debit_card', label: '储蓄卡（资产）' },
  { value: 'cash', label: '现金（资产）' },
  { value: 'investment', label: '投资账户（资产）' },
  { value: 'other', label: '其他资产账户' },
  { value: 'credit_card', label: '信用卡（负债）' },
  { value: 'loan_liability', label: '贷款 / 花呗 / 负债' },
];

export function SettingsView({
  accounts,
  categories,
  llmSettings,
  onDataMutated,
  refreshNonce,
  onSelectAccount,
}: SettingsViewProps) {
  const categoryById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);

  // Accounts state
  const [showArchivedAccounts, setShowArchivedAccounts] = useState(false);
  const [newAccName, setNewAccName] = useState('');
  const [newAccKind, setNewAccKind] = useState<AccountKind>('debit_card');
  const [newAccCurrency, setNewAccCurrency] = useState('CNY');
  const [newAccInitial, setNewAccInitial] = useState('0.00');
  const [accError, setAccError] = useState<string | null>(null);
  const [accNotice, setAccNotice] = useState<string | null>(null);
  const [accSaving, setAccSaving] = useState(false);

  // Balance adjustment modal state
  const [adjustModalOpen, setAdjustModalOpen] = useState(false);
  const [adjustAccountId, setAdjustAccountId] = useState('');
  const [adjustMode, setAdjustMode] = useState<'initial_balance' | 'adjustment_tx'>(
    'initial_balance',
  );
  const [adjustInitialInput, setAdjustInitialInput] = useState('');
  const [adjustTargetBalanceInput, setAdjustTargetBalanceInput] = useState('');
  const [adjustDeltaInput, setAdjustDeltaInput] = useState('');
  const [adjustOccurredAt, setAdjustOccurredAt] = useState(() => nowLocalDatetimeValue());
  const [adjustNote, setAdjustNote] = useState('余额调整');
  const [adjustError, setAdjustError] = useState<string | null>(null);
  const [adjustSaving, setAdjustSaving] = useState(false);

  // Categories state
  const [catTab, setCatTab] = useState<CategoryType>('expense');
  const [showArchivedCategories, setShowArchivedCategories] = useState(false);
  const [newCatParentId, setNewCatParentId] = useState('');
  const [newCatName, setNewCatName] = useState('');
  const [catError, setCatError] = useState<string | null>(null);
  const [catNotice, setCatNotice] = useState<string | null>(null);
  const [catSaving, setCatSaving] = useState(false);

  // Correction rules state
  const [rules, setRules] = useState<CategoryCorrectionRule[]>([]);
  const [rulesLoading, setRulesLoading] = useState(false);
  const [rulesError, setRulesError] = useState<string | null>(null);

  // LLM settings state
  const [apiBaseUrl, setApiBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [timeoutMs, setTimeoutMs] = useState('90000');
  const [openRouterProviderOnlyText, setOpenRouterProviderOnlyText] = useState('');
  const [openRouterDisallowFallbacks, setOpenRouterDisallowFallbacks] = useState(true);
  const [llmSaving, setLlmSaving] = useState(false);
  const [llmError, setLlmError] = useState<string | null>(null);
  const [llmNotice, setLlmNotice] = useState<string | null>(null);

  // Backup & Google Drive state
  const [backupSettings, setBackupSettings] = useState<BackupSettingsPublic | null>(null);
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [backupAutoUpload, setBackupAutoUpload] = useState(true);
  const [backupGdriveFolder, setBackupGdriveFolder] = useState('');
  const [backupClientId, setBackupClientId] = useState('');
  const [backupClientSecret, setBackupClientSecret] = useState('');
  const [backupAccessToken, setBackupAccessToken] = useState('');
  const [backupLocalSyncDir, setBackupLocalSyncDir] = useState('');
  const [backupFormDirty, setBackupFormDirty] = useState(false);
  const [backupSettingsSaving, setBackupSettingsSaving] = useState(false);
  const [backupRunning, setBackupRunning] = useState(false);
  const [uploadingBackupId, setUploadingBackupId] = useState<string | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);

  useEffect(() => {
    if (llmSettings) {
      setApiBaseUrl(llmSettings.apiBaseUrl);
      setModel(llmSettings.model);
      setTimeoutMs(String(llmSettings.timeoutMs || 90000));
      setOpenRouterProviderOnlyText((llmSettings.openRouterProviderOnly ?? []).join(', '));
      setOpenRouterDisallowFallbacks(
        llmSettings.openRouterProviderOnly?.length
          ? !llmSettings.openRouterAllowFallbacks
          : true,
      );
      setApiKey('');
    }
  }, [llmSettings]);

  const parsedOpenRouterProviders = useMemo(
    () =>
      openRouterProviderOnlyText
        .split(/[,，\r\n]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    [openRouterProviderOnlyText],
  );

  const showOpenRouterOptions = useMemo(
    () => isOpenRouterBaseUrl(apiBaseUrl) || parsedOpenRouterProviders.length > 0,
    [apiBaseUrl, parsedOpenRouterProviders],
  );

  const loadRules = async () => {
    setRulesLoading(true);
    setRulesError(null);
    try {
      const list = await api.listRules();
      setRules(list);
    } catch (err) {
      setRulesError(err instanceof ApiError ? err.message : '加载纠偏规则失败');
    } finally {
      setRulesLoading(false);
    }
  };

  const loadBackupData = async (forceSyncForm = false) => {
    try {
      const [settingsData, listData] = await Promise.all([
        api.getBackupSettings(),
        api.listBackups(),
      ]);
      setBackupSettings(settingsData);
      setBackups(listData);
      if (forceSyncForm || !backupFormDirty) {
        setBackupAutoUpload(settingsData.autoUploadGdrive);
        setBackupGdriveFolder(settingsData.gdriveFolderId);
        setBackupClientId(settingsData.gdriveClientId);
        setBackupLocalSyncDir(settingsData.localSyncDir);
        setBackupClientSecret('');
        setBackupAccessToken('');
        setBackupFormDirty(false);
      }
    } catch {
      // Non-blocking
    }
  };

  useEffect(() => {
    void loadRules();
    void loadBackupData(false);
  }, [refreshNonce]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (
        event.origin === window.location.origin &&
        event.data &&
        typeof event.data === 'object' &&
        (event.data as { type?: string }).type === 'clearflow-gdrive-oauth-done'
      ) {
        setBackupNotice('Google Drive OAuth 授权成功，现在一键备份将自动上传至 Google Drive。');
        void loadBackupData();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const saveCurrentBackupSettings = async (): Promise<BackupSettingsPublic> => {
    const saved = await api.updateBackupSettings({
      autoUploadGdrive: backupAutoUpload,
      gdriveFolderId: backupGdriveFolder.trim(),
      gdriveClientId: backupClientId.trim(),
      gdriveClientSecret: backupClientSecret.trim() || undefined,
      gdriveAccessToken: backupAccessToken.trim() || undefined,
      localSyncDir: backupLocalSyncDir.trim(),
    });
    setBackupSettings(saved);
    setBackupGdriveFolder(saved.gdriveFolderId);
    setBackupLocalSyncDir(saved.localSyncDir);
    setBackupClientSecret('');
    setBackupAccessToken('');
    setBackupFormDirty(false);
    return saved;
  };

  const handleSaveBackupSettings = async (e: FormEvent) => {
    e.preventDefault();
    setBackupError(null);
    setBackupNotice(null);
    setBackupSettingsSaving(true);
    try {
      await saveCurrentBackupSettings();
      setBackupNotice('快照备份与同步目录配置已保存');
    } catch (err) {
      setBackupError(err instanceof ApiError ? err.message : '保存备份配置失败');
    } finally {
      setBackupSettingsSaving(false);
    }
  };

  const handleConnectGoogleDriveOAuth = async () => {
    setBackupError(null);
    setBackupNotice(null);
    try {
      const { authUrl } = await api.startGoogleDriveOAuth();
      window.open(authUrl, 'clearflow-gdrive-oauth', 'width=540,height=680');
      setBackupNotice('已在新窗口打开 Google 授权页面，完成授权后会自动同步连接状态。');
    } catch (err) {
      setBackupError(err instanceof ApiError ? err.message : '启动 Google Drive 授权失败');
    }
  };

  const handleDisconnectGoogleDrive = async () => {
    setBackupError(null);
    setBackupNotice(null);
    setBackupSettingsSaving(true);
    try {
      const saved = await api.updateBackupSettings({ clearGoogleAuth: true });
      setBackupSettings(saved);
      setBackupNotice('已断开 Google Drive 授权（本地快照功能不受影响）。');
    } catch (err) {
      setBackupError(err instanceof ApiError ? err.message : '断开授权失败');
    } finally {
      setBackupSettingsSaving(false);
    }
  };

  const handleCreateBackupNow = async () => {
    setBackupError(null);
    setBackupNotice(null);
    setBackupRunning(true);
    try {
      // Auto-save unsaved backup settings (e.g. newly entered local sync directory) before snapshotting
      if (backupFormDirty) {
        await saveCurrentBackupSettings();
      }
      const res = await api.createSnapshotBackup();
      const b = res.backup;
      if (b.gdriveStatus === 'uploaded') {
        setBackupNotice(
          `快照 ${b.fileName} 已生成并上传至 Google Drive${b.syncCopyPath ? `，同时已保存至 ${b.syncCopyPath}` : ''}。`,
        );
      } else if (b.gdriveStatus === 'upload_failed') {
        setBackupError(b.errorMessage ?? '本地快照已生成，但上传 Google Drive 失败。');
      } else if (b.syncCopyPath) {
        setBackupNotice(`快照 ${b.fileName} 已生成并镜像保存至：${b.syncCopyPath}`);
      } else if (b.errorMessage) {
        setBackupError(b.errorMessage);
      } else {
        setBackupNotice(`本地快照 ${b.fileName} 已生成（可点击下方按钮下载或上传）。`);
      }
      await loadBackupData(true);
    } catch (err) {
      setBackupError(err instanceof ApiError ? err.message : '创建快照备份失败');
    } finally {
      setBackupRunning(false);
    }
  };

  const handleUploadExistingBackup = async (backupId: string) => {
    setBackupError(null);
    setBackupNotice(null);
    setUploadingBackupId(backupId);
    try {
      const updated = await api.uploadBackupToGoogleDrive(backupId);
      setBackupNotice(`快照 ${updated.fileName} 已成功上传至 Google Drive。`);
      await loadBackupData();
    } catch (err) {
      setBackupError(err instanceof ApiError ? err.message : '上传至 Google Drive 失败');
      await loadBackupData();
    } finally {
      setUploadingBackupId(null);
    }
  };

  const handleDeleteBackup = async (backupId: string) => {
    setBackupError(null);
    setBackupNotice(null);
    try {
      await api.deleteBackup(backupId);
      await loadBackupData();
    } catch (err) {
      setBackupError(err instanceof ApiError ? err.message : '删除本地备份失败');
    }
  };

  const handleCreateAccount = async (e: FormEvent) => {
    e.preventDefault();
    setAccError(null);
    setAccNotice(null);

    const name = newAccName.trim();
    if (!name) {
      setAccError('请输入账户名称');
      return;
    }
    const initialBalanceCents = parseDecimalToCents(newAccInitial || '0');
    if (initialBalanceCents === null) {
      setAccError('期初余额格式无效');
      return;
    }

    setAccSaving(true);
    try {
      await api.createAccount({
        name,
        kind: newAccKind,
        currency: newAccCurrency.trim().toUpperCase() || 'CNY',
        initialBalanceCents,
      });
      setNewAccName('');
      setNewAccInitial('0.00');
      setAccNotice(`已创建账户「${name}」`);
      await onDataMutated();
    } catch (err) {
      setAccError(err instanceof ApiError ? err.message : '创建账户失败');
    } finally {
      setAccSaving(false);
    }
  };

  const handleToggleArchiveAccount = async (acc: AccountWithBalance) => {
    setAccError(null);
    setAccNotice(null);
    try {
      await api.updateAccount(acc.id, { archived: !acc.archived });
      await onDataMutated();
    } catch (err) {
      setAccError(err instanceof ApiError ? err.message : '更新账户状态失败');
    }
  };

  const openBalanceAdjustModal = (targetAccount?: AccountWithBalance) => {
    const acc =
      targetAccount ??
      accounts.find((a) => !a.archived && a.accountGroup === 'asset') ??
      accounts.find((a) => !a.archived) ??
      accounts[0] ??
      null;
    if (!acc) {
      setAccError('请先创建一个账户，再进行余额调整');
      return;
    }
    setAccError(null);
    setAdjustError(null);
    setAdjustAccountId(acc.id);
    setAdjustMode('initial_balance');
    setAdjustInitialInput(centsToPlainDecimal(acc.initialBalanceCents));
    setAdjustTargetBalanceInput('');
    setAdjustDeltaInput('');
    setAdjustOccurredAt(nowLocalDatetimeValue());
    setAdjustNote('余额调整');
    setAdjustModalOpen(true);
  };

  const handleAdjustAccountChange = (nextAccountId: string) => {
    setAdjustAccountId(nextAccountId);
    setAdjustError(null);
    setAdjustTargetBalanceInput('');
    setAdjustDeltaInput('');
    const acc = accounts.find((a) => a.id === nextAccountId);
    if (acc) {
      setAdjustInitialInput(centsToPlainDecimal(acc.initialBalanceCents));
    }
  };

  const handleTargetBalanceHelperChange = (rawValue: string) => {
    setAdjustTargetBalanceInput(rawValue);
    const acc = accounts.find((a) => a.id === adjustAccountId);
    if (!acc) return;
    const targetCents = parseDecimalToCents(rawValue);
    if (targetCents === null) return;
    if (adjustMode === 'initial_balance') {
      const nonInitialDelta = acc.balanceCents - acc.initialBalanceCents;
      setAdjustInitialInput(centsToPlainDecimal(targetCents - nonInitialDelta));
    } else {
      setAdjustDeltaInput(centsToPlainDecimal(targetCents - acc.balanceCents));
    }
  };

  const handleBalanceAdjustSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAdjustError(null);
    setAccNotice(null);

    const acc = accounts.find((a) => a.id === adjustAccountId);
    if (!acc) {
      setAdjustError('请选择需要调整余额的账户');
      return;
    }

    if (adjustMode === 'initial_balance') {
      const nextInitialCents = parseDecimalToCents(adjustInitialInput);
      if (nextInitialCents === null) {
        setAdjustError('请输入有效的初始余额数字（支持正数、0 或负数）');
        return;
      }

      setAdjustSaving(true);
      try {
        const updated = await api.updateAccount(acc.id, {
          initialBalanceCents: nextInitialCents,
        });
        setAdjustModalOpen(false);
        setAccNotice(
          `已调整账户「${updated.name}」的初始余额为 ${formatCents(updated.initialBalanceCents, updated.currency)}（当前余额 ${formatCents(updated.balanceCents, updated.currency)}，不计入任何收支统计）`,
        );
        await onDataMutated();
      } catch (err) {
        setAdjustError(err instanceof ApiError ? err.message : '修改初始余额失败');
      } finally {
        setAdjustSaving(false);
      }
      return;
    }

    const deltaCents = parseDecimalToCents(adjustDeltaInput);
    if (deltaCents === null || deltaCents === 0) {
      setAdjustError('请输入非 0 的调整差额（正数增加余额，负数减少余额）');
      return;
    }

    setAdjustSaving(true);
    try {
      await api.createTransaction({
        type: 'balance_adjustment',
        occurredAt: fromDatetimeLocalValue(adjustOccurredAt),
        amountCents: deltaCents,
        currency: acc.currency,
        sourceAccountId: acc.id,
        targetAccountId: null,
        categoryId: null,
        merchant: '余额调整',
        note: adjustNote.trim() || '余额调整',
        source: 'manual',
      });
      setAdjustModalOpen(false);
      const nextBalanceCents = acc.balanceCents + deltaCents;
      setAccNotice(
        `已为账户「${acc.name}」记录余额调整 ${deltaCents > 0 ? '+' : ''}${formatCents(deltaCents, acc.currency)}（当前余额 ${formatCents(nextBalanceCents, acc.currency)}，不计入任何收支统计）`,
      );
      await onDataMutated();
    } catch (err) {
      setAdjustError(err instanceof ApiError ? err.message : '保存余额调整记录失败');
    } finally {
      setAdjustSaving(false);
    }
  };

  const handleCreateCategory = async (e: FormEvent) => {
    e.preventDefault();
    setCatError(null);
    setCatNotice(null);

    const name = newCatName.trim();
    if (!name) {
      setCatError('请输入分类名称');
      return;
    }

    setCatSaving(true);
    try {
      await api.createCategory({
        parentId: newCatParentId || null,
        name,
        type: catTab,
        source: 'user_custom',
      });
      setNewCatName('');
      setCatNotice(`已新增${catTab === 'expense' ? '支出' : '收入'}分类「${name}」`);
      await onDataMutated();
    } catch (err) {
      setCatError(err instanceof ApiError ? err.message : '新增分类失败');
    } finally {
      setCatSaving(false);
    }
  };

  const handleToggleArchiveCategory = async (cat: Category) => {
    setCatError(null);
    setCatNotice(null);
    try {
      await api.updateCategory(cat.id, { archived: !cat.archived });
      await onDataMutated();
    } catch (err) {
      setCatError(err instanceof ApiError ? err.message : '更新分类状态失败');
    }
  };

  const handleDeleteRule = async (ruleId: string) => {
    setRulesError(null);
    try {
      await api.deleteRule(ruleId);
      await loadRules();
    } catch (err) {
      setRulesError(err instanceof ApiError ? err.message : '删除规则失败');
    }
  };

  const handleSaveLlmSettings = async (e: FormEvent) => {
    e.preventDefault();
    setLlmError(null);
    setLlmNotice(null);

    const parsedTimeout = Number.parseInt(timeoutMs, 10);
    if (!Number.isSafeInteger(parsedTimeout) || parsedTimeout <= 0) {
      setLlmError('超时时间必须为正整数（毫秒）');
      return;
    }

    setLlmSaving(true);
    try {
      await api.updateLlmSettings({
        apiBaseUrl: apiBaseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        model: model.trim(),
        timeoutMs: parsedTimeout,
        openRouterProviderOnly: parsedOpenRouterProviders,
        openRouterAllowFallbacks:
          parsedOpenRouterProviders.length > 0 ? !openRouterDisallowFallbacks : true,
      });
      setApiKey('');
      setLlmNotice('大模型识图 API 配置已保存');
      await onDataMutated();
    } catch (err) {
      setLlmError(err instanceof ApiError ? err.message : '保存配置失败');
    } finally {
      setLlmSaving(false);
    }
  };

  const handleClearLlmKey = async () => {
    setLlmError(null);
    setLlmNotice(null);
    setLlmSaving(true);
    try {
      await api.updateLlmSettings({
        apiBaseUrl: apiBaseUrl.trim(),
        clearApiKey: true,
        model: model.trim(),
        timeoutMs: Number.parseInt(timeoutMs, 10) || 90000,
        openRouterProviderOnly: parsedOpenRouterProviders,
        openRouterAllowFallbacks:
          parsedOpenRouterProviders.length > 0 ? !openRouterDisallowFallbacks : true,
      });
      setApiKey('');
      setLlmNotice('已清除已保存的 API Key');
      await onDataMutated();
    } catch (err) {
      setLlmError(err instanceof ApiError ? err.message : '清除 API Key 失败');
    } finally {
      setLlmSaving(false);
    }
  };

  const visibleAccounts = useMemo(
    () => accounts.filter((a) => showArchivedAccounts || !a.archived),
    [accounts, showArchivedAccounts],
  );
  const assetAccounts = useMemo(
    () => visibleAccounts.filter((a) => a.accountGroup === 'asset'),
    [visibleAccounts],
  );
  const liabilityAccounts = useMemo(
    () => visibleAccounts.filter((a) => a.accountGroup === 'liability'),
    [visibleAccounts],
  );

  const visibleTabCategories = useMemo(
    () =>
      categories.filter(
        (c) => c.type === catTab && (showArchivedCategories || !c.archived),
      ),
    [categories, catTab, showArchivedCategories],
  );

  const parentCategories = useMemo(
    () => visibleTabCategories.filter((c) => c.parentId === null),
    [visibleTabCategories],
  );

  const activeParentCategoriesForCreate = useMemo(
    () => categories.filter((c) => c.type === catTab && c.parentId === null && !c.archived),
    [categories, catTab],
  );

  const handleAccountCardKeyDown = (e: KeyboardEvent<HTMLDivElement>, accountId: string) => {
    if (!onSelectAccount) return;
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelectAccount(accountId);
    }
  };

  const renderAccountCard = (acc: AccountWithBalance, isLiability: boolean) => {
    const currencyEntries = Object.entries(acc.balancesByCurrency);
    const clickable = Boolean(onSelectAccount);
    return (
      <div
        key={acc.id}
        className={`account-item-card ${acc.archived ? 'is-archived' : ''} ${
          clickable ? 'is-clickable' : ''
        }`}
        data-testid={`account-card-${acc.id}`}
        role={clickable ? 'button' : undefined}
        tabIndex={clickable ? 0 : undefined}
        aria-label={clickable ? `查看账户「${acc.name}」的流水与统计` : undefined}
        onClick={clickable ? () => onSelectAccount?.(acc.id) : undefined}
        onKeyDown={clickable ? (e) => handleAccountCardKeyDown(e, acc.id) : undefined}
      >
        <div className="account-item-top">
          <div>
            <div className="account-item-name">
              {acc.name}
              {acc.archived && <span className="badge badge-neutral">已归档</span>}
            </div>
            <div className="cell-sub">
              {accountKindLabel(acc.kind)} · 主币种 {acc.currency} · 初始余额{' '}
              <span className="tabular-nums">
                {formatCents(acc.initialBalanceCents, acc.currency)}
              </span>
            </div>
          </div>
          <div
            className={`account-item-balance tabular-nums ${
              isLiability && acc.balanceCents < 0 ? 'text-expense' : ''
            }`}
          >
            {formatCents(acc.balanceCents, acc.currency)}
          </div>
        </div>

        {currencyEntries.length > 1 && (
          <div className="currency-pills">
            {currencyEntries.map(([cur, bal]) => (
              <span key={cur} className="badge badge-neutral tabular-nums">
                {cur}: {formatCents(bal, cur)}
              </span>
            ))}
          </div>
        )}

        <div className="account-item-actions">
          {clickable ? (
            <span className="account-view-link" data-testid={`view-account-ledger-${acc.id}`}>
              查看流水与统计 →
            </span>
          ) : (
            <span />
          )}
          <div className="row-actions">
            <button
              type="button"
              data-testid={`adjust-balance-account-${acc.id}`}
              className="btn btn-xs btn-secondary"
              onClick={(e) => {
                e.stopPropagation();
                openBalanceAdjustModal(acc);
              }}
            >
              余额调整
            </button>
            <button
              type="button"
              data-testid={`toggle-archive-account-${acc.id}`}
              className="btn btn-xs btn-ghost"
              onClick={(e) => {
                e.stopPropagation();
                void handleToggleArchiveAccount(acc);
              }}
            >
              {acc.archived ? '恢复启用' : '归档账户'}
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="view-stack" data-testid="settings-view">
      <div className="page-header">
        <div>
          <h1 className="page-title">分类、账户与 AI 设置</h1>
          <p className="page-subtitle">
            管理资产与负债账户、一/二级收支分类体系、自动纠偏记忆规则及多模态大模型识图接口。
          </p>
        </div>
      </div>

      {/* 1. LLM API Settings */}
      <section className="card section-card" data-testid="llm-settings-section">
        <div className="section-header">
          <div>
            <h2 className="section-title">大模型识图 API 配置</h2>
            <p className="section-desc">
              兼容 OpenAI <code>/v1/chat/completions</code> 多模态视觉协议（如 OpenAI、通义千问 VL、DeepSeek/中转网关）。API Key 仅保存在本地 SQLite。
            </p>
          </div>
          {llmSettings?.hasApiKey ? (
            <span className="badge badge-income" data-testid="llm-configured-badge">
              已配置密钥 ({llmSettings.apiKeyMasked})
            </span>
          ) : (
            <span className="badge badge-new-category" data-testid="llm-unconfigured-badge">
              未配置密钥
            </span>
          )}
        </div>

        <form
          data-testid="llm-settings-form"
          className="settings-form"
          onSubmit={handleSaveLlmSettings}
        >
          <div className="form-grid-2">
            <div className="field-group">
              <label htmlFor="llm-base-url" className="field-label">
                API Base URL
              </label>
              <input
                id="llm-base-url"
                data-testid="llm-base-url-input"
                type="url"
                className="input-control"
                placeholder="https://api.openai.com/v1"
                value={apiBaseUrl}
                onChange={(e) => setApiBaseUrl(e.target.value)}
              />
            </div>

            <div className="field-group">
              <label htmlFor="llm-model" className="field-label">
                视觉模型名称 (Model)
              </label>
              <input
                id="llm-model"
                data-testid="llm-model-input"
                type="text"
                className="input-control"
                placeholder="gpt-4o-mini / qwen-vl-max"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
            </div>
          </div>

          <div className="form-grid-2">
            <div className="field-group">
              <label htmlFor="llm-api-key" className="field-label">
                API Key
              </label>
              <input
                id="llm-api-key"
                data-testid="llm-api-key-input"
                type="password"
                autoComplete="off"
                className="input-control"
                placeholder={
                  llmSettings?.hasApiKey
                    ? `已配置 (${llmSettings.apiKeyMasked})，留空则保持不变`
                    : 'sk-...'
                }
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </div>

            <div className="field-group">
              <label htmlFor="llm-timeout" className="field-label">
                请求超时 (毫秒)
              </label>
              <input
                id="llm-timeout"
                data-testid="llm-timeout-input"
                type="number"
                min={1000}
                step={1000}
                className="input-control tabular-nums"
                value={timeoutMs}
                onChange={(e) => setTimeoutMs(e.target.value)}
              />
              <span className="cell-sub">
                OpenRouter / DeepSeek 或长账单 CSV 识别耗时较长，建议设为 60000~120000 毫秒。
              </span>
            </div>
          </div>

          {showOpenRouterOptions && (
            <div className="openrouter-routing-box" data-testid="openrouter-provider-panel">
              <div className="openrouter-routing-head">
                <div>
                  <div className="field-label">OpenRouter 供应商路由（Provider Routing）</div>
                  <div className="cell-sub">
                    检测到 OpenRouter 接口：已自动启用最高推理深度{' '}
                    <code>reasoning.effort = &quot;max&quot;</code>；可指定固定供应商防止自动切换。
                  </div>
                </div>
                <span className="badge badge-ai">OpenRouter</span>
              </div>

              <div className="field-group">
                <label htmlFor="openrouter-provider-only" className="field-label">
                  锁定供应商列表（<code>provider.only</code>，留空为自动路由，多个用逗号分隔）
                </label>
                <input
                  id="openrouter-provider-only"
                  data-testid="openrouter-provider-only-input"
                  type="text"
                  className="input-control"
                  placeholder="例如：relace/prime 或 deepseek"
                  value={openRouterProviderOnlyText}
                  onChange={(e) => {
                    const prevEmpty = openRouterProviderOnlyText.trim().length === 0;
                    const nextVal = e.target.value;
                    setOpenRouterProviderOnlyText(nextVal);
                    if (prevEmpty && nextVal.trim().length > 0) {
                      setOpenRouterDisallowFallbacks(true);
                    }
                  }}
                />
              </div>

              <label className="checkbox-label checkbox-label-compact">
                <input
                  type="checkbox"
                  data-testid="openrouter-disallow-fallbacks-checkbox"
                  checked={openRouterDisallowFallbacks}
                  disabled={parsedOpenRouterProviders.length === 0}
                  onChange={(e) => setOpenRouterDisallowFallbacks(e.target.checked)}
                />
                <span>
                  严格锁定上述供应商，禁用自动回退（<code>allow_fallbacks: false</code>）
                </span>
              </label>

              <pre
                className="openrouter-json-preview"
                data-testid="openrouter-routing-preview"
              >
                {JSON.stringify(
                  {
                    reasoning: { effort: 'max' },
                    ...(parsedOpenRouterProviders.length > 0
                      ? {
                          provider: {
                            only: parsedOpenRouterProviders,
                            allow_fallbacks: !openRouterDisallowFallbacks,
                          },
                        }
                      : {}),
                  },
                  null,
                  2,
                )}
              </pre>
            </div>
          )}

          {llmError && (
            <div className="alert alert-error" role="alert">
              {llmError}
            </div>
          )}
          {llmNotice && (
            <div className="alert alert-success" data-testid="llm-settings-saved-notice">
              {llmNotice}
            </div>
          )}

          <div className="form-actions-row">
            {llmSettings?.hasApiKey && (
              <button
                type="button"
                data-testid="clear-llm-key-btn"
                className="btn btn-danger-ghost"
                disabled={llmSaving}
                onClick={handleClearLlmKey}
              >
                清除 API Key
              </button>
            )}
            <button
              type="submit"
              data-testid="save-llm-settings-btn"
              className="btn btn-primary"
              disabled={llmSaving}
            >
              {llmSaving ? '保存中...' : '保存 API 配置'}
            </button>
          </div>
        </form>
      </section>

      {/* 1.5 Snapshot Backup & Google Drive Sync */}
      <section className="card section-card" data-testid="backup-section">
        <div className="section-header">
          <div>
            <h2 className="section-title">一键快照备份与 Google Drive</h2>
            <p className="section-desc">
              使用 SQLite <code>VACUUM INTO</code> 生成完整一致性 <code>.db</code> 快照；支持通过 Google Drive API 直接上传或镜像到本地 Google Drive 桌面同步目录。
            </p>
          </div>
          <div className="section-header-actions">
            {backupSettings?.gdriveConnected ? (
              <span className="badge badge-income" data-testid="gdrive-connected-badge">
                Google Drive 已连接
              </span>
            ) : backupSettings?.localSyncDir ? (
              <span className="badge badge-transfer">已配置同步目录</span>
            ) : (
              <span className="badge badge-neutral">仅本地快照</span>
            )}
            <button
              type="button"
              data-testid="create-backup-btn"
              className="btn btn-primary btn-sm"
              disabled={backupRunning}
              onClick={handleCreateBackupNow}
            >
              {backupRunning ? '正在备份...' : '☁️ 一键立即备份'}
            </button>
          </div>
        </div>

        <form
          data-testid="backup-settings-form"
          className="settings-form"
          onSubmit={handleSaveBackupSettings}
        >
          <div className="form-grid-2">
            <div className="field-group">
              <label htmlFor="backup-gdrive-folder" className="field-label">
                Google Drive 目标文件夹链接或 Folder ID（选填）
              </label>
              <input
                id="backup-gdrive-folder"
                data-testid="backup-gdrive-folder-input"
                type="text"
                className="input-control"
                placeholder="粘贴 https://drive.google.com/drive/folders/... 或留空上传到根目录"
                value={backupGdriveFolder}
                onChange={(e) => {
                  setBackupGdriveFolder(e.target.value);
                  setBackupFormDirty(true);
                }}
              />
            </div>

            <div className="field-group">
              <label htmlFor="backup-local-sync-dir" className="field-label">
                本地镜像备份目录（选填，任意本地目录 / OneDrive / Google Drive 桌面目录均可）
              </label>
              <input
                id="backup-local-sync-dir"
                data-testid="backup-local-sync-dir-input"
                type="text"
                className="input-control"
                placeholder="例如：C:\Users\angel\OneDrive\Documents\ClearFlow"
                value={backupLocalSyncDir}
                onChange={(e) => {
                  setBackupLocalSyncDir(e.target.value);
                  setBackupFormDirty(true);
                }}
              />
            </div>
          </div>

          <div className="form-grid-2">
            <div className="field-group">
              <label htmlFor="backup-gdrive-client-id" className="field-label">
                Google OAuth Client ID（选填，用于长期自动刷新授权）
              </label>
              <input
                id="backup-gdrive-client-id"
                data-testid="backup-gdrive-client-id-input"
                type="text"
                className="input-control"
                placeholder="xxx.apps.googleusercontent.com"
                value={backupClientId}
                onChange={(e) => {
                  setBackupClientId(e.target.value);
                  setBackupFormDirty(true);
                }}
              />
            </div>

            <div className="field-group">
              <label htmlFor="backup-gdrive-client-secret" className="field-label">
                Google OAuth Client Secret
              </label>
              <input
                id="backup-gdrive-client-secret"
                data-testid="backup-gdrive-client-secret-input"
                type="password"
                autoComplete="off"
                className="input-control"
                placeholder={
                  backupSettings?.hasClientSecret
                    ? `已保存 (${backupSettings.clientSecretMasked})，留空保持不变`
                    : 'GOCSPX-...'
                }
                value={backupClientSecret}
                onChange={(e) => {
                  setBackupClientSecret(e.target.value);
                  setBackupFormDirty(true);
                }}
              />
            </div>
          </div>

          <div className="form-grid-2">
            <div className="field-group">
              <label htmlFor="backup-gdrive-token" className="field-label">
                或直接填写 Google Drive Access Token（选填，快速直传）
              </label>
              <input
                id="backup-gdrive-token"
                data-testid="backup-gdrive-token-input"
                type="password"
                autoComplete="off"
                className="input-control"
                placeholder={
                  backupSettings?.hasAccessToken
                    ? '已配置 Access Token，留空保持不变'
                    : 'ya29....'
                }
                value={backupAccessToken}
                onChange={(e) => {
                  setBackupAccessToken(e.target.value);
                  setBackupFormDirty(true);
                }}
              />
            </div>

            <div className="field-group">
              <span className="field-label">Google OAuth 回调地址（在 Google Cloud 控制台配置）</span>
              <code className="oauth-redirect-code">
                {`${window.location.origin}/api/backups/gdrive/oauth/callback`}
              </code>
              <label className="checkbox-label checkbox-label-compact">
                <input
                  type="checkbox"
                  data-testid="backup-auto-upload-checkbox"
                  checked={backupAutoUpload}
                  onChange={(e) => {
                    setBackupAutoUpload(e.target.checked);
                    setBackupFormDirty(true);
                  }}
                />
                <span>一键备份时自动上传至 Google Drive</span>
              </label>
            </div>
          </div>

          {backupError && (
            <div className="alert alert-error" data-testid="backup-error" role="alert">
              {backupError}
            </div>
          )}
          {backupNotice && (
            <div className="alert alert-success" data-testid="backup-notice">
              {backupNotice}
            </div>
          )}

          <div className="form-actions-row">
            {backupSettings?.gdriveConnected && (
              <button
                type="button"
                data-testid="disconnect-gdrive-btn"
                className="btn btn-danger-ghost"
                disabled={backupSettingsSaving}
                onClick={handleDisconnectGoogleDrive}
              >
                断开 Google Drive
              </button>
            )}
            <button
              type="button"
              data-testid="connect-gdrive-oauth-btn"
              className="btn btn-secondary"
              disabled={!backupSettings?.gdriveClientId || !backupSettings?.hasClientSecret}
              onClick={handleConnectGoogleDriveOAuth}
            >
              授权连接 Google Drive
            </button>
            <button
              type="submit"
              data-testid="save-backup-settings-btn"
              className="btn btn-primary"
              disabled={backupSettingsSaving}
            >
              {backupSettingsSaving ? '保存中...' : '保存备份配置'}
            </button>
          </div>
        </form>

        <div className="backup-history-wrap" data-testid="backup-history-list">
          <div className="field-label">快照历史（共 {backups.length} 份）</div>
          {backups.length === 0 ? (
            <p className="muted-text">尚未创建快照，点击右上角「一键立即备份」即可生成当前账本完整快照。</p>
          ) : (
            <div className="rules-list">
              {backups.map((b) => (
                <div
                  key={b.id}
                  className="rule-row"
                  data-testid={`backup-row-${b.id}`}
                >
                  <div className="rule-main">
                    <div className="rule-badges">
                      <code className="backup-filename">{b.fileName}</code>
                      <span className="badge badge-neutral tabular-nums">
                        {formatByteSize(b.sizeBytes)}
                      </span>
                      <span className="badge badge-neutral tabular-nums">
                        {b.txCount} 笔流水 · {b.accountCount} 个账户
                      </span>
                      {b.gdriveStatus === 'uploaded' && (
                        <span className="badge badge-income">已上传 Google Drive</span>
                      )}
                      {b.gdriveStatus === 'upload_failed' && (
                        <span className="badge badge-expense">Drive 上传失败</span>
                      )}
                      {b.syncCopyPath && <span className="badge badge-transfer">已同步本地目录</span>}
                    </div>
                    <div className="cell-sub tabular-nums">
                      备份时间：{formatDisplayDateTime(b.createdAt)}
                      {b.syncCopyPath ? ` · 镜像：${b.syncCopyPath}` : ''}
                      {b.errorMessage ? ` · ${b.errorMessage}` : ''}
                    </div>
                  </div>
                  <div className="row-actions">
                    {b.gdriveWebViewLink && (
                      <a
                        href={b.gdriveWebViewLink}
                        target="_blank"
                        rel="noreferrer"
                        className="btn btn-xs btn-secondary"
                      >
                        打开 Drive ↗
                      </a>
                    )}
                    {b.gdriveStatus !== 'uploaded' && backupSettings?.gdriveConnected && (
                      <button
                        type="button"
                        data-testid={`upload-backup-gdrive-${b.id}`}
                        className="btn btn-xs btn-secondary"
                        disabled={uploadingBackupId === b.id}
                        onClick={() => handleUploadExistingBackup(b.id)}
                      >
                        {uploadingBackupId === b.id ? '上传中...' : '上传 Drive'}
                      </button>
                    )}
                    <a
                      href={api.getBackupDownloadUrl(b.id)}
                      download={b.fileName}
                      data-testid={`download-backup-${b.id}`}
                      className="btn btn-xs btn-secondary"
                    >
                      下载 .db
                    </a>
                    <button
                      type="button"
                      data-testid={`delete-backup-${b.id}`}
                      className="btn btn-xs btn-danger-ghost"
                      onClick={() => handleDeleteBackup(b.id)}
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 2. Accounts Management */}
      <section className="card section-card" data-testid="accounts-section">
        <div className="section-header">
          <div>
            <h2 className="section-title">账户管理</h2>
            <p className="section-desc">
              实时统计各资产与负债账户余额及多币种分布；点击任意账户可跳转查看该账户流水与按时间细分的收支统计。
            </p>
          </div>
          <div className="section-header-actions">
            <button
              type="button"
              data-testid="open-balance-adjust-btn"
              className="btn btn-secondary btn-sm"
              disabled={accounts.length === 0}
              onClick={() => openBalanceAdjustModal()}
            >
              余额调整
            </button>
            <label className="checkbox-label">
              <input
                type="checkbox"
                data-testid="show-archived-accounts"
                checked={showArchivedAccounts}
                onChange={(e) => setShowArchivedAccounts(e.target.checked)}
              />
              <span>显示已归档</span>
            </label>
          </div>
        </div>

        <form
          data-testid="create-account-form"
          className="inline-create-form"
          onSubmit={handleCreateAccount}
        >
          <div className="field-group">
            <label htmlFor="new-acc-name" className="field-label">
              账户名称
            </label>
            <input
              id="new-acc-name"
              data-testid="new-account-name"
              type="text"
              className="input-control"
              placeholder="例如：招商银行储蓄卡"
              value={newAccName}
              onChange={(e) => setNewAccName(e.target.value)}
            />
          </div>

          <div className="field-group">
            <label htmlFor="new-acc-kind" className="field-label">
              账户类型
            </label>
            <select
              id="new-acc-kind"
              data-testid="new-account-kind"
              className="input-control"
              value={newAccKind}
              onChange={(e) => setNewAccKind(e.target.value as AccountKind)}
            >
              {ACCOUNT_KIND_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="field-group">
            <label htmlFor="new-acc-currency" className="field-label">
              主币种
            </label>
            <input
              id="new-acc-currency"
              data-testid="new-account-currency"
              list="clearflow-currency-list"
              type="text"
              className="input-control"
              value={newAccCurrency}
              onChange={(e) => setNewAccCurrency(e.target.value.toUpperCase())}
            />
            <datalist id="clearflow-currency-list">
              <option value="CNY" />
              <option value="HKD" />
              <option value="USD" />
              <option value="AUD" />
              <option value="JPY" />
              <option value="EUR" />
              <option value="THB" />
              <option value="SEK" />
            </datalist>
          </div>

          <div className="field-group">
            <label htmlFor="new-acc-initial" className="field-label">
              期初余额
            </label>
            <input
              id="new-acc-initial"
              data-testid="new-account-initial-balance"
              type="text"
              inputMode="decimal"
              className="input-control tabular-nums"
              value={newAccInitial}
              onChange={(e) => setNewAccInitial(e.target.value)}
            />
          </div>

          <div className="field-group field-submit">
            <button
              type="submit"
              data-testid="create-account-btn"
              className="btn btn-primary"
              disabled={accSaving}
            >
              {accSaving ? '创建中...' : '+ 新增账户'}
            </button>
          </div>
        </form>

        {accError && (
          <div className="alert alert-error" role="alert">
            {accError}
          </div>
        )}
        {accNotice && (
          <div className="alert alert-success" data-testid="account-notice">
            {accNotice}
          </div>
        )}

        <div className="account-groups-grid">
          <div className="account-group-panel">
            <h3 className="group-heading">资产账户 ({assetAccounts.length})</h3>
            {assetAccounts.length === 0 ? (
              <p className="muted-text">暂无资产账户</p>
            ) : (
              <div className="account-card-list">
                {assetAccounts.map((acc) => renderAccountCard(acc, false))}
              </div>
            )}
          </div>

          <div className="account-group-panel">
            <h3 className="group-heading">负债账户 ({liabilityAccounts.length})</h3>
            {liabilityAccounts.length === 0 ? (
              <p className="muted-text">暂无负债账户</p>
            ) : (
              <div className="account-card-list">
                {liabilityAccounts.map((acc) => renderAccountCard(acc, true))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 3. Category Hierarchy */}
      <section className="card section-card" data-testid="categories-section">
        <div className="section-header">
          <div>
            <h2 className="section-title">收支分类体系</h2>
            <p className="section-desc">
              采用一级 / 二级标准树形分类，保留随手记默认分类，并标示自定义及 AI 建议新增分类。
            </p>
          </div>
          <label className="checkbox-label">
            <input
              type="checkbox"
              data-testid="show-archived-categories"
              checked={showArchivedCategories}
              onChange={(e) => setShowArchivedCategories(e.target.checked)}
            />
            <span>显示已归档</span>
          </label>
        </div>

        <div className="category-toolbar">
          <div className="segmented-tabs segmented-tabs-sm" role="tablist">
            <button
              type="button"
              data-testid="cat-tab-expense"
              className={`segmented-tab ${catTab === 'expense' ? 'is-active' : ''}`}
              onClick={() => {
                setCatTab('expense');
                setNewCatParentId('');
              }}
            >
              支出分类
            </button>
            <button
              type="button"
              data-testid="cat-tab-income"
              className={`segmented-tab ${catTab === 'income' ? 'is-active' : ''}`}
              onClick={() => {
                setCatTab('income');
                setNewCatParentId('');
              }}
            >
              收入分类
            </button>
          </div>

          <form
            data-testid="create-category-form"
            className="inline-cat-form"
            onSubmit={handleCreateCategory}
          >
            <select
              data-testid="new-category-parent"
              className="input-control"
              value={newCatParentId}
              onChange={(e) => setNewCatParentId(e.target.value)}
            >
              <option value="">作为一级分类</option>
              {activeParentCategoriesForCreate.map((p) => (
                <option key={p.id} value={p.id}>
                  归属一级：{p.name}
                </option>
              ))}
            </select>
            <input
              data-testid="new-category-name"
              type="text"
              className="input-control"
              placeholder="输入分类名称"
              value={newCatName}
              onChange={(e) => setNewCatName(e.target.value)}
            />
            <button
              type="submit"
              data-testid="create-category-btn"
              className="btn btn-primary"
              disabled={catSaving}
            >
              {catSaving ? '添加中...' : '+ 添加分类'}
            </button>
          </form>
        </div>

        {catError && (
          <div className="alert alert-error" role="alert">
            {catError}
          </div>
        )}
        {catNotice && <div className="alert alert-success">{catNotice}</div>}

        <div className="category-tree-grid">
          {parentCategories.map((parent) => {
            const children = visibleTabCategories.filter((c) => c.parentId === parent.id);
            return (
              <div
                key={parent.id}
                className={`category-parent-card ${parent.archived ? 'is-archived' : ''}`}
                data-testid={`category-parent-${parent.id}`}
              >
                <div className="category-parent-head">
                  <div className="category-name-row">
                    <span className="category-parent-name">{parent.name}</span>
                    <span className={`badge badge-source-${parent.source}`}>
                      {categorySourceLabel(parent.source)}
                    </span>
                  </div>
                  <button
                    type="button"
                    data-testid={`toggle-archive-category-${parent.id}`}
                    className="btn btn-xs btn-ghost"
                    onClick={() => handleToggleArchiveCategory(parent)}
                  >
                    {parent.archived ? '恢复' : '归档'}
                  </button>
                </div>

                {children.length === 0 ? (
                  <div className="cell-sub">暂无二级分类</div>
                ) : (
                  <ul className="category-children-list">
                    {children.map((child) => (
                      <li
                        key={child.id}
                        className={`category-child-row ${child.archived ? 'is-archived' : ''}`}
                        data-testid={`category-child-${child.id}`}
                      >
                        <div className="category-name-row">
                          <span>{child.name}</span>
                          <span className={`badge badge-source-${child.source}`}>
                            {categorySourceLabel(child.source)}
                          </span>
                        </div>
                        <button
                          type="button"
                          data-testid={`toggle-archive-category-${child.id}`}
                          className="btn btn-xs btn-ghost"
                          onClick={() => handleToggleArchiveCategory(child)}
                        >
                          {child.archived ? '恢复' : '归档'}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* 4. Category Correction Memory Rules */}
      <section className="card section-card" data-testid="rules-section">
        <div className="section-header">
          <div>
            <h2 className="section-title">分类纠偏记忆规则</h2>
            <p className="section-desc">
              在待确认清单中修改分类或勾选「记住此分类纠偏」后生成。下次 AI 识图将按「精确商家 &gt; 特征签名 &gt; 关键词」优先自动套用。
            </p>
          </div>
          <span className="badge badge-neutral tabular-nums">{rules.length} 条规则</span>
        </div>

        {rulesError && (
          <div className="alert alert-error" role="alert">
            {rulesError}
          </div>
        )}

        {rulesLoading ? (
          <p className="muted-text">正在加载规则...</p>
        ) : rules.length === 0 ? (
          <div className="empty-state" data-testid="rules-empty">
            <p className="empty-title">暂无纠偏记忆规则</p>
            <p className="empty-desc">
              当您在「智能识图与导入」中调整 AI 建议的分类并勾选「记住此分类纠偏」后，规则会在此展示。
            </p>
          </div>
        ) : (
          <div className="rules-list">
            {rules.map((rule) => (
              <div key={rule.id} className="rule-row" data-testid={`rule-row-${rule.id}`}>
                <div className="rule-main">
                  <div className="rule-badges">
                    <span className="badge badge-memory">
                      {correctionMatchTypeLabel(rule.matchType)}
                    </span>
                    <span className={`badge badge-tx-${rule.txType}`}>
                      {rule.txType === 'expense' ? '支出' : '收入'}
                    </span>
                    <span className="badge badge-neutral tabular-nums">
                      命中 {rule.hitCount} 次
                    </span>
                  </div>
                  <div className="rule-pattern-line">
                    <code>{rule.pattern}</code>
                    <span className="rule-arrow">→</span>
                    <strong>{getCategoryDisplayName(rule.targetCategoryId, categoryById)}</strong>
                  </div>
                </div>
                <button
                  type="button"
                  data-testid={`delete-rule-${rule.id}`}
                  className="btn btn-xs btn-danger-ghost"
                  onClick={() => handleDeleteRule(rule.id)}
                >
                  删除规则
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Balance Adjustment Modal */}
      {adjustModalOpen && (() => {
        const selectedAcc = accounts.find((a) => a.id === adjustAccountId) ?? null;
        const parsedInitialCents = parseDecimalToCents(adjustInitialInput);
        const parsedDeltaCents = parseDecimalToCents(adjustDeltaInput);
        const previewDeltaCents =
          selectedAcc === null
            ? null
            : adjustMode === 'initial_balance'
              ? parsedInitialCents === null
                ? null
                : parsedInitialCents - selectedAcc.initialBalanceCents
              : parsedDeltaCents;
        const previewBalanceCents =
          selectedAcc !== null && previewDeltaCents !== null
            ? selectedAcc.balanceCents + previewDeltaCents
            : null;

        return (
          <div
            className="modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-labelledby="balance-adjust-title"
            data-testid="balance-adjust-modal"
          >
            <div className="modal-card">
              <div className="modal-header">
                <h2 id="balance-adjust-title" className="modal-title">
                  余额调整
                </h2>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-label="关闭"
                  onClick={() => setAdjustModalOpen(false)}
                >
                  ✕
                </button>
              </div>

              <div className="alert alert-neutral" data-testid="balance-adjust-hint">
                余额调整专门用于修改账户初始余额或校准账面差额，<strong>不计入任何收入、支出或内部转账统计</strong>。
              </div>

              <form
                data-testid="balance-adjust-form"
                className="modal-form"
                onSubmit={handleBalanceAdjustSubmit}
              >
                <div className="field-group">
                  <label htmlFor="balance-adjust-account" className="field-label">
                    目标账户
                  </label>
                  <select
                    id="balance-adjust-account"
                    data-testid="balance-adjust-account"
                    className="input-control"
                    value={adjustAccountId}
                    onChange={(e) => handleAdjustAccountChange(e.target.value)}
                  >
                    {accounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.name} ({acc.currency})
                        {acc.archived ? ' [已归档]' : ''}
                      </option>
                    ))}
                  </select>
                </div>

                {selectedAcc && (
                  <div className="adjust-summary-strip tabular-nums">
                    <div className="adjust-summary-item">
                      <span className="field-label">当前初始余额</span>
                      <strong>
                        {formatCents(selectedAcc.initialBalanceCents, selectedAcc.currency)}
                      </strong>
                    </div>
                    <div className="adjust-summary-item">
                      <span className="field-label">当前账面余额</span>
                      <strong>{formatCents(selectedAcc.balanceCents, selectedAcc.currency)}</strong>
                    </div>
                  </div>
                )}

                <div className="segmented-tabs segmented-tabs-2" role="tablist">
                  <button
                    type="button"
                    data-testid="balance-adjust-mode-initial"
                    className={`segmented-tab ${
                      adjustMode === 'initial_balance' ? 'is-active' : ''
                    }`}
                    onClick={() => {
                      setAdjustMode('initial_balance');
                      setAdjustError(null);
                      setAdjustTargetBalanceInput('');
                      if (selectedAcc) {
                        setAdjustInitialInput(centsToPlainDecimal(selectedAcc.initialBalanceCents));
                      }
                    }}
                  >
                    更改初始余额
                  </button>
                  <button
                    type="button"
                    data-testid="balance-adjust-mode-tx"
                    className={`segmented-tab ${
                      adjustMode === 'adjustment_tx' ? 'is-active' : ''
                    }`}
                    onClick={() => {
                      setAdjustMode('adjustment_tx');
                      setAdjustError(null);
                      setAdjustTargetBalanceInput('');
                      setAdjustDeltaInput('');
                    }}
                  >
                    记一笔余额调整
                  </button>
                </div>

                {adjustMode === 'initial_balance' ? (
                  <div className="form-grid-2">
                    <div className="field-group">
                      <label htmlFor="balance-adjust-initial-input" className="field-label">
                        新的初始余额 ({selectedAcc?.currency ?? 'CNY'})
                      </label>
                      <input
                        id="balance-adjust-initial-input"
                        data-testid="balance-adjust-initial-input"
                        type="text"
                        inputMode="decimal"
                        className="input-control tabular-nums"
                        placeholder="例如：10000.00"
                        value={adjustInitialInput}
                        onChange={(e) => {
                          setAdjustInitialInput(e.target.value);
                          setAdjustTargetBalanceInput('');
                        }}
                      />
                    </div>
                    <div className="field-group">
                      <label htmlFor="balance-adjust-target-helper" className="field-label">
                        或按目标当前余额反算（选填）
                      </label>
                      <input
                        id="balance-adjust-target-helper"
                        data-testid="balance-adjust-target-helper"
                        type="text"
                        inputMode="decimal"
                        className="input-control tabular-nums"
                        placeholder="输入实际当前余额自动计算"
                        value={adjustTargetBalanceInput}
                        onChange={(e) => handleTargetBalanceHelperChange(e.target.value)}
                      />
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="form-grid-2">
                      <div className="field-group">
                        <label htmlFor="balance-adjust-delta-input" className="field-label">
                          调整差额 ({selectedAcc?.currency ?? 'CNY'}，可正可负)
                        </label>
                        <input
                          id="balance-adjust-delta-input"
                          data-testid="balance-adjust-delta-input"
                          type="text"
                          inputMode="decimal"
                          className="input-control tabular-nums"
                          placeholder="例如：+500.00 或 -200.00"
                          value={adjustDeltaInput}
                          onChange={(e) => {
                            setAdjustDeltaInput(e.target.value);
                            setAdjustTargetBalanceInput('');
                          }}
                        />
                      </div>
                      <div className="field-group">
                        <label htmlFor="balance-adjust-target-helper" className="field-label">
                          或按目标余额自动算差额（选填）
                        </label>
                        <input
                          id="balance-adjust-target-helper"
                          data-testid="balance-adjust-target-helper"
                          type="text"
                          inputMode="decimal"
                          className="input-control tabular-nums"
                          placeholder="输入调整后目标余额"
                          value={adjustTargetBalanceInput}
                          onChange={(e) => handleTargetBalanceHelperChange(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="form-grid-2">
                      <div className="field-group">
                        <label htmlFor="balance-adjust-date" className="field-label">
                          调整时间
                        </label>
                        <input
                          id="balance-adjust-date"
                          data-testid="balance-adjust-date"
                          type="datetime-local"
                          className="input-control tabular-nums"
                          value={adjustOccurredAt}
                          onChange={(e) => setAdjustOccurredAt(e.target.value)}
                        />
                      </div>
                      <div className="field-group">
                        <label htmlFor="balance-adjust-note" className="field-label">
                          备注
                        </label>
                        <input
                          id="balance-adjust-note"
                          data-testid="balance-adjust-note"
                          type="text"
                          className="input-control"
                          placeholder="例如：核对银行卡初始余额"
                          value={adjustNote}
                          onChange={(e) => setAdjustNote(e.target.value)}
                        />
                      </div>
                    </div>
                  </>
                )}

                {selectedAcc && previewBalanceCents !== null && previewDeltaCents !== null && (
                  <div
                    className="adjust-preview-box tabular-nums"
                    data-testid="balance-adjust-preview"
                  >
                    <span>
                      变动差额：
                      <strong>
                        {previewDeltaCents > 0 ? '+' : ''}
                        {formatCents(previewDeltaCents, selectedAcc.currency)}
                      </strong>
                    </span>
                    <span>
                      调整后账面余额：
                      <strong>{formatCents(previewBalanceCents, selectedAcc.currency)}</strong>
                    </span>
                  </div>
                )}

                {adjustError && (
                  <div className="alert alert-error" role="alert">
                    {adjustError}
                  </div>
                )}

                <div className="modal-footer">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setAdjustModalOpen(false)}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    data-testid="balance-adjust-submit-btn"
                    className="btn btn-primary"
                    disabled={adjustSaving}
                  >
                    {adjustSaving ? '保存中...' : '确认余额调整'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
