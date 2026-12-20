import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type {
  AccountWithBalance,
  Category,
  SummaryResult,
  Transaction,
  TransactionFilter,
  TransactionPage,
  TransactionType,
  TransferKind,
} from '../../core/types.ts';
import { ApiError, api } from '../api.ts';
import {
  TIME_RANGE_OPTIONS,
  computeTimeRangeDates,
  detectTimeRangePreset,
  formatTimeRangeCaption,
} from '../dateRange.ts';
import type { TimeRangePreset } from '../dateRange.ts';
import {
  accountKindLabel,
  centsToPlainDecimal,
  formatCents,
  formatDisplayDateTime,
  fromDatetimeLocalValue,
  getCategoryDisplayName,
  nowLocalDatetimeValue,
  parseDecimalToCents,
  toDatetimeLocalValue,
  txSourceLabel,
  txTypeLabel,
} from '../format.ts';
import { CategorySelect } from './CategorySelect.tsx';

interface LedgerViewProps {
  accounts: AccountWithBalance[];
  categories: Category[];
  onDataMutated: () => Promise<void>;
  refreshNonce: number;
  selectedAccountId?: string;
  onSelectedAccountChange?: (accountId: string) => void;
  onNavigateToAccounts?: () => void;
}

const PAGE_SIZE = 20;

export function LedgerView({
  accounts,
  categories,
  onDataMutated,
  refreshNonce,
  selectedAccountId,
  onSelectedAccountChange,
  onNavigateToAccounts,
}: LedgerViewProps) {
  const activeAccounts = useMemo(() => accounts.filter((a) => !a.archived), [accounts]);
  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const categoryById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);

  // Summary state
  const [summary, setSummary] = useState<SummaryResult>({
    totalsByCurrency: {},
    accountTotalsByCurrency: {},
  });
  const [summaryCurrency, setSummaryCurrency] = useState<string>('CNY');
  const currencyUserSelectedRef = useRef(false);

  // Filters & pagination state
  const [search, setSearch] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [filterType, setFilterType] = useState<string>('');
  const [filterAccountId, setFilterAccountId] = useState<string>(selectedAccountId ?? '');
  const [filterCategoryId, setFilterCategoryId] = useState<string>('');
  const [filterCurrency, setFilterCurrency] = useState<string>('ALL');
  const [pageIndex, setPageIndex] = useState(0);

  const [txPage, setTxPage] = useState<TransactionPage>({ items: [], totalCount: 0 });
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Quick Add modal state
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [qaType, setQaType] = useState<'expense' | 'income' | 'transfer'>('expense');
  const [qaTransferKind, setQaTransferKind] = useState<TransferKind>('standard');
  const [qaAmount, setQaAmount] = useState('');
  const [qaOccurredAt, setQaOccurredAt] = useState(() => nowLocalDatetimeValue());
  const [qaSourceAccountId, setQaSourceAccountId] = useState('');
  const [qaTargetAccountId, setQaTargetAccountId] = useState('');
  const [qaCategoryId, setQaCategoryId] = useState('');
  const [qaMerchant, setQaMerchant] = useState('');
  const [qaNote, setQaNote] = useState('');
  const [qaError, setQaError] = useState<string | null>(null);
  const [qaSubmitting, setQaSubmitting] = useState(false);

  // Edit modal state
  const [editingTx, setEditingTx] = useState<Transaction | null>(null);
  const [editType, setEditType] = useState<TransactionType>('expense');
  const [editTransferKind, setEditTransferKind] = useState<TransferKind>('standard');
  const [editAmount, setEditAmount] = useState('');
  const [editOccurredAt, setEditOccurredAt] = useState('');
  const [editSourceAccountId, setEditSourceAccountId] = useState('');
  const [editTargetAccountId, setEditTargetAccountId] = useState('');
  const [editCategoryId, setEditCategoryId] = useState('');
  const [editCurrency, setEditCurrency] = useState('CNY');
  const [editMerchant, setEditMerchant] = useState('');
  const [editNote, setEditNote] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [editSubmitting, setEditSubmitting] = useState(false);

  // Delete confirmation modal state
  const [deletingTx, setDeletingTx] = useState<Transaction | null>(null);
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);

  // Default quick-add source account when accounts load
  useEffect(() => {
    if (!qaSourceAccountId && activeAccounts.length > 0) {
      const preferred =
        activeAccounts.find((a) => a.accountGroup === 'asset') ?? activeAccounts[0];
      if (preferred) {
        setQaSourceAccountId(preferred.id);
      }
    }
  }, [activeAccounts, qaSourceAccountId]);

  const currentFilter: TransactionFilter = useMemo(
    () => ({
      startDate: startDate || undefined,
      endDate: endDate || undefined,
      type: (filterType as TransactionType) || undefined,
      accountId: filterAccountId || undefined,
      categoryId: filterCategoryId || undefined,
      currency: filterCurrency !== 'ALL' ? filterCurrency : undefined,
      search: search.trim() || undefined,
      limit: PAGE_SIZE,
      offset: pageIndex * PAGE_SIZE,
    }),
    [
      startDate,
      endDate,
      filterType,
      filterAccountId,
      filterCategoryId,
      filterCurrency,
      search,
      pageIndex,
    ],
  );

  const selectedAccount = useMemo(
    () => (filterAccountId ? accountById.get(filterAccountId) ?? null : null),
    [filterAccountId, accountById],
  );

  // Sync account filter when navigated from Accounts Management or sidebar reset
  useEffect(() => {
    if (selectedAccountId !== undefined && selectedAccountId !== filterAccountId) {
      setFilterAccountId(selectedAccountId);
      setPageIndex(0);
      currencyUserSelectedRef.current = false;
    }
  }, [selectedAccountId, filterAccountId]);

  // Prefer the selected account's primary currency when scoping to a specific account
  useEffect(() => {
    if (selectedAccount && !currencyUserSelectedRef.current) {
      setSummaryCurrency(selectedAccount.currency);
    }
  }, [selectedAccount]);

  const activeTimeRange = useMemo(
    () => detectTimeRangePreset(startDate, endDate),
    [startDate, endDate],
  );

  const timeRangeCaption = useMemo(
    () => formatTimeRangeCaption(activeTimeRange, startDate, endDate),
    [activeTimeRange, startDate, endDate],
  );

  const handleSelectTimeRange = (preset: TimeRangePreset) => {
    const next = computeTimeRangeDates(preset);
    setStartDate(next.startDate);
    setEndDate(next.endDate);
    setPageIndex(0);
  };

  const handleAccountFilterChange = (nextAccountId: string) => {
    setFilterAccountId(nextAccountId);
    setPageIndex(0);
    currencyUserSelectedRef.current = false;
    onSelectedAccountChange?.(nextAccountId);
  };

  const loadLedgerData = async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [pageData, summaryData] = await Promise.all([
        api.listTransactions(currentFilter),
        api.getSummary({
          startDate: startDate || undefined,
          endDate: endDate || undefined,
          accountId: filterAccountId || undefined,
        }),
      ]);
      setTxPage(pageData);
      setSummary(summaryData);
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '加载账本数据失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadLedgerData();
  }, [currentFilter, refreshNonce]);

  const observedCurrencies = useMemo(() => {
    const set = new Set<string>();
    for (const cur of Object.keys(summary.totalsByCurrency)) {
      set.add(cur);
    }
    for (const cur of Object.keys(summary.accountTotalsByCurrency)) {
      set.add(cur);
    }
    for (const acc of accounts) {
      set.add(acc.currency);
    }
    if (set.size === 0) {
      set.add('CNY');
    }
    return Array.from(set).sort((a, b) => {
      if (a === 'CNY') return -1;
      if (b === 'CNY') return 1;
      return a.localeCompare(b);
    });
  }, [summary, accounts]);

  useEffect(() => {
    const keys = Object.keys(summary.totalsByCurrency);
    if (!observedCurrencies.includes(summaryCurrency)) {
      if (keys.includes('CNY')) {
        setSummaryCurrency('CNY');
      } else if (keys[0]) {
        setSummaryCurrency(keys[0]);
      } else if (observedCurrencies[0]) {
        setSummaryCurrency(observedCurrencies[0]);
      }
      return;
    }
    if (!currencyUserSelectedRef.current && keys.length > 0 && !keys.includes(summaryCurrency)) {
      setSummaryCurrency(keys.includes('CNY') ? 'CNY' : keys[0]!);
    }
  }, [summary, observedCurrencies, summaryCurrency]);

  const activeKpi = summary.totalsByCurrency[summaryCurrency] ?? {
    incomeCents: 0,
    expenseCents: 0,
    netCents: 0,
    transferCents: 0,
    txCount: 0,
  };

  const activeAccountTotals = summary.accountTotalsByCurrency[summaryCurrency] ?? {
    assetCents: 0,
    liabilityCents: 0,
    netWorthCents: 0,
  };

  const openQuickAdd = () => {
    setQaError(null);
    setQaOccurredAt(nowLocalDatetimeValue());
    if (selectedAccount && !selectedAccount.archived) {
      setQaSourceAccountId(selectedAccount.id);
    } else if (!qaSourceAccountId && activeAccounts.length > 0 && activeAccounts[0]) {
      setQaSourceAccountId(activeAccounts[0].id);
    }
    setQuickAddOpen(true);
  };

  const handleQaSourceChange = (nextSourceId: string) => {
    setQaSourceAccountId(nextSourceId);
    if (nextSourceId === qaTargetAccountId) {
      setQaTargetAccountId('');
    }
  };

  const handleQaTargetChange = (nextTargetId: string) => {
    setQaTargetAccountId(nextTargetId);
    const targetAcc = accountById.get(nextTargetId);
    if (targetAcc?.accountGroup === 'liability') {
      setQaTransferKind('repayment');
    } else if (targetAcc) {
      setQaTransferKind('standard');
    }
  };

  const handleQuickAddSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setQaError(null);

    const amountCents = parseDecimalToCents(qaAmount);
    if (amountCents === null || amountCents <= 0) {
      setQaError('请输入大于 0 的有效金额');
      return;
    }
    if (!qaSourceAccountId) {
      setQaError('请选择账户');
      return;
    }

    const sourceAcc = accountById.get(qaSourceAccountId);
    if (!sourceAcc) {
      setQaError('无效的来源账户');
      return;
    }

    if (qaType === 'transfer') {
      if (!qaTargetAccountId) {
        setQaError('请选择转入/还款目标账户');
        return;
      }
      if (qaTargetAccountId === qaSourceAccountId) {
        setQaError('转出账户和转入账户不能相同');
        return;
      }
      const targetAcc = accountById.get(qaTargetAccountId);
      if (targetAcc && targetAcc.currency !== sourceAcc.currency) {
        setQaError(
          `手动转账要求转出与转入账户币种一致（当前：${sourceAcc.currency} -> ${targetAcc.currency}）`,
        );
        return;
      }
    }

    setQaSubmitting(true);
    try {
      await api.createTransaction({
        type: qaType,
        transferKind: qaType === 'transfer' ? qaTransferKind : null,
        occurredAt: fromDatetimeLocalValue(qaOccurredAt),
        amountCents,
        currency: sourceAcc.currency,
        sourceAccountId: qaSourceAccountId,
        targetAccountId: qaType === 'transfer' ? qaTargetAccountId : null,
        categoryId: qaType === 'transfer' ? null : qaCategoryId || null,
        merchant: qaMerchant.trim(),
        note: qaNote.trim(),
        source: 'manual',
      });

      setQaAmount('');
      setQaMerchant('');
      setQaNote('');
      setQuickAddOpen(false);
      setPageIndex(0);
      await onDataMutated();
      await loadLedgerData();
    } catch (err) {
      setQaError(err instanceof ApiError ? err.message : '保存流水失败');
    } finally {
      setQaSubmitting(false);
    }
  };

  const openEditModal = (tx: Transaction) => {
    setEditingTx(tx);
    setEditType(tx.type);
    setEditTransferKind(tx.transferKind ?? 'standard');
    setEditAmount(centsToPlainDecimal(tx.amountCents));
    setEditOccurredAt(toDatetimeLocalValue(tx.occurredAt));
    setEditSourceAccountId(tx.sourceAccountId);
    setEditTargetAccountId(tx.targetAccountId ?? '');
    setEditCategoryId(tx.categoryId ?? '');
    setEditCurrency(tx.currency);
    setEditMerchant(tx.merchant);
    setEditNote(tx.note);
    setEditError(null);
  };

  const handleEditTargetChange = (nextTargetId: string) => {
    setEditTargetAccountId(nextTargetId);
    const targetAcc = accountById.get(nextTargetId);
    if (targetAcc?.accountGroup === 'liability') {
      setEditTransferKind('repayment');
    }
  };

  const handleEditSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingTx) return;
    setEditError(null);

    const amountCents = parseDecimalToCents(editAmount);
    const isAdjustment =
      editType === 'balance_adjustment' || editType === 'liability_adjustment';
    if (amountCents === null || (isAdjustment ? amountCents === 0 : amountCents <= 0)) {
      setEditError(isAdjustment ? '调整金额不能为 0' : '请输入大于 0 的有效金额');
      return;
    }

    if (editType === 'transfer') {
      if (!editTargetAccountId) {
        setEditError('转账流水必须指定目标账户');
        return;
      }
      if (editTargetAccountId === editSourceAccountId) {
        setEditError('转出与转入账户不能相同');
        return;
      }
    }

    setEditSubmitting(true);
    try {
      await api.updateTransaction(editingTx.id, {
        type: editType,
        transferKind: editType === 'transfer' ? editTransferKind : null,
        occurredAt: fromDatetimeLocalValue(editOccurredAt),
        amountCents,
        currency: editCurrency,
        sourceAccountId: editSourceAccountId,
        targetAccountId: editType === 'transfer' ? editTargetAccountId : null,
        categoryId:
          editType === 'expense' || editType === 'income' ? editCategoryId || null : null,
        merchant: editMerchant.trim(),
        note: editNote.trim(),
      });
      setEditingTx(null);
      await onDataMutated();
      await loadLedgerData();
    } catch (err) {
      setEditError(err instanceof ApiError ? err.message : '更新流水失败');
    } finally {
      setEditSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingTx) return;
    setDeleteSubmitting(true);
    try {
      await api.deleteTransaction(deletingTx.id);
      setDeletingTx(null);
      await onDataMutated();
      await loadLedgerData();
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '删除流水失败');
      setDeletingTx(null);
    } finally {
      setDeleteSubmitting(false);
    }
  };

  const resetFilters = () => {
    setSearch('');
    setStartDate('');
    setEndDate('');
    setFilterType('');
    setFilterAccountId('');
    setFilterCategoryId('');
    setFilterCurrency('ALL');
    setPageIndex(0);
    currencyUserSelectedRef.current = false;
    onSelectedAccountChange?.('');
  };

  const totalPages = Math.max(1, Math.ceil(txPage.totalCount / PAGE_SIZE));
  const qaSourceAcc = accountById.get(qaSourceAccountId);

  return (
    <div className="view-stack" data-testid="ledger-view">
      {/* Header Row */}
      <div className="page-header">
        <div>
          <h1 className="page-title">账本流水</h1>
          <p className="page-subtitle">
            真实收支与内部转账严格分离，所有金额均以分（Integer Cents）精确核算。
          </p>
        </div>
        <div className="page-header-actions">
          <div className="currency-picker">
            <label htmlFor="summary-currency-select" className="sr-only">
              统计币种
            </label>
            <select
              id="summary-currency-select"
              data-testid="summary-currency-select"
              className="input-control input-compact"
              value={summaryCurrency}
              onChange={(e) => {
                currencyUserSelectedRef.current = true;
                setSummaryCurrency(e.target.value);
              }}
            >
              {observedCurrencies.map((cur) => (
                <option key={cur} value={cur}>
                  统计币种：{cur}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            data-testid="open-quick-add-btn"
            className="btn btn-primary"
            onClick={openQuickAdd}
          >
            + 记一笔
          </button>
        </div>
      </div>

      {/* Account Context Banner when scoped to a specific account */}
      {selectedAccount && (
        <section
          className="card account-context-banner"
          data-testid="account-context-banner"
          aria-label="当前筛选账户"
        >
          <div className="account-context-main">
            <div className="account-context-title-row">
              <span className="badge badge-transfer">账户明细</span>
              <h2 className="account-context-name" data-testid="account-context-name">
                {selectedAccount.name}
              </h2>
              {selectedAccount.archived && <span className="badge badge-neutral">已归档</span>}
            </div>
            <div className="account-context-meta tabular-nums">
              <span>
                {accountKindLabel(selectedAccount.kind)} · 主币种 {selectedAccount.currency}
              </span>
              <span className="account-context-balance">
                当前余额：
                <strong
                  className={
                    selectedAccount.accountGroup === 'liability' && selectedAccount.balanceCents < 0
                      ? 'text-expense'
                      : ''
                  }
                >
                  {formatCents(selectedAccount.balanceCents, selectedAccount.currency)}
                </strong>
              </span>
            </div>
            {Object.keys(selectedAccount.balancesByCurrency).length > 1 && (
              <div className="currency-pills">
                {Object.entries(selectedAccount.balancesByCurrency).map(([cur, bal]) => (
                  <span key={cur} className="badge badge-neutral tabular-nums">
                    {cur}: {formatCents(bal, cur)}
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="account-context-actions">
            {onNavigateToAccounts && (
              <button
                type="button"
                data-testid="back-to-accounts-btn"
                className="btn btn-secondary btn-sm"
                onClick={onNavigateToAccounts}
              >
                ← 返回账户管理
              </button>
            )}
            <button
              type="button"
              data-testid="clear-account-scope-btn"
              className="btn btn-ghost btn-sm"
              onClick={() => handleAccountFilterChange('')}
            >
              查看全部账户
            </button>
          </div>
        </section>
      )}

      {/* Time Range Selector for KPI Summary & Ledger */}
      <section className="summary-toolbar" data-testid="summary-time-range-bar" aria-label="统计时间范围">
        <div className="time-range-pills" role="group" aria-label="快捷时间范围">
          {TIME_RANGE_OPTIONS.map((option) => (
            <button
              key={option.key}
              type="button"
              data-testid={`time-range-${option.key}`}
              aria-pressed={activeTimeRange === option.key}
              className={`time-range-pill ${activeTimeRange === option.key ? 'is-active' : ''}`}
              onClick={() => handleSelectTimeRange(option.key)}
            >
              {option.label}
            </button>
          ))}
          {activeTimeRange === 'custom' && (
            <span className="badge badge-ai" data-testid="time-range-custom-badge">
              自定义
            </span>
          )}
        </div>
        <div className="summary-range-caption tabular-nums" data-testid="summary-time-range-caption">
          {selectedAccount ? `${selectedAccount.name} · ` : ''}
          {timeRangeCaption}
        </div>
      </section>

      {/* KPI Cards */}
      <section className="kpi-grid" aria-label="收支概览">
        <article className="kpi-card kpi-income" data-testid="kpi-income">
          <div className="kpi-label-row">
            <span className="kpi-label">{selectedAccount ? '账户收入' : '真实总收入'}</span>
            <span className="badge badge-income">{summaryCurrency}</span>
          </div>
          <div className="kpi-value tabular-nums">
            {formatCents(activeKpi.incomeCents, summaryCurrency)}
          </div>
          <div className="kpi-foot">
            {timeRangeCaption} · {selectedAccount ? '仅统计该账户收入流水' : '仅统计正式入账收入流水'}
          </div>
        </article>

        <article className="kpi-card kpi-expense" data-testid="kpi-expense">
          <div className="kpi-label-row">
            <span className="kpi-label">{selectedAccount ? '账户支出' : '真实总支出'}</span>
            <span className="badge badge-expense">{summaryCurrency}</span>
          </div>
          <div className="kpi-value tabular-nums">
            {formatCents(activeKpi.expenseCents, summaryCurrency)}
          </div>
          <div className="kpi-foot">{timeRangeCaption} · 不含转账、还款与余额调整</div>
        </article>

        <article className="kpi-card kpi-net" data-testid="kpi-net">
          <div className="kpi-label-row">
            <span className="kpi-label">{selectedAccount ? '账户净收支' : '净结余'}</span>
            <span className="badge badge-neutral">收入 - 支出</span>
          </div>
          <div
            className={`kpi-value tabular-nums ${
              activeKpi.netCents >= 0 ? 'text-income' : 'text-expense'
            }`}
          >
            {formatCents(activeKpi.netCents, summaryCurrency)}
          </div>
          <div className="kpi-foot tabular-nums">
            {selectedAccount ? (
              <>
                当前余额{' '}
                {formatCents(
                  selectedAccount.balancesByCurrency[summaryCurrency] ?? 0,
                  summaryCurrency,
                )}
                （范围内 {activeKpi.txCount} 笔）
              </>
            ) : (
              <>
                净资产 {formatCents(activeAccountTotals.netWorthCents, summaryCurrency)}（资产{' '}
                {formatCents(activeAccountTotals.assetCents, summaryCurrency)} / 负债{' '}
                {formatCents(activeAccountTotals.liabilityCents, summaryCurrency)}）
              </>
            )}
          </div>
        </article>

        <article className="kpi-card kpi-transfer" data-testid="kpi-transfer">
          <div className="kpi-label-row">
            <span className="kpi-label">{selectedAccount ? '账户转账/还款' : '内部转账对冲'}</span>
            <span className="badge badge-transfer" data-testid="kpi-transfer-badge">
              不计入收支
            </span>
          </div>
          <div className="kpi-value tabular-nums">
            {formatCents(activeKpi.transferCents, summaryCurrency)}
          </div>
          <div className="kpi-foot tabular-nums">
            {selectedAccount ? (
              <>
                转入 {formatCents(activeKpi.transferInCents ?? 0, summaryCurrency)} · 转出{' '}
                {formatCents(activeKpi.transferOutCents ?? 0, summaryCurrency)}
              </>
            ) : (
              '含账户互转与信用卡/贷款还款'
            )}
          </div>
        </article>
      </section>

      {/* Filter & Export Bar */}
      <section className="card filter-card" data-testid="ledger-filters">
        <div className="filter-grid">
          <div className="field-group field-search">
            <label htmlFor="filter-search" className="field-label">
              搜索商家 / 备注
            </label>
            <input
              id="filter-search"
              data-testid="filter-search"
              type="search"
              className="input-control"
              placeholder="关键词搜索..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPageIndex(0);
              }}
            />
          </div>

          <div className="field-group">
            <label htmlFor="filter-start-date" className="field-label">
              开始日期
            </label>
            <input
              id="filter-start-date"
              data-testid="filter-start-date"
              type="date"
              className="input-control"
              value={startDate}
              onChange={(e) => {
                setStartDate(e.target.value);
                setPageIndex(0);
              }}
            />
          </div>

          <div className="field-group">
            <label htmlFor="filter-end-date" className="field-label">
              结束日期
            </label>
            <input
              id="filter-end-date"
              data-testid="filter-end-date"
              type="date"
              className="input-control"
              value={endDate}
              onChange={(e) => {
                setEndDate(e.target.value);
                setPageIndex(0);
              }}
            />
          </div>

          <div className="field-group">
            <label htmlFor="filter-type" className="field-label">
              交易类型
            </label>
            <select
              id="filter-type"
              data-testid="filter-type"
              className="input-control"
              value={filterType}
              onChange={(e) => {
                setFilterType(e.target.value);
                setPageIndex(0);
              }}
            >
              <option value="">全部类型</option>
              <option value="expense">支出</option>
              <option value="income">收入</option>
              <option value="transfer">内部转账 / 还款</option>
              <option value="balance_adjustment">余额调整</option>
              <option value="liability_adjustment">负债变更</option>
            </select>
          </div>

          <div className="field-group">
            <label htmlFor="filter-account" className="field-label">
              账户
            </label>
            <select
              id="filter-account"
              data-testid="filter-account"
              className="input-control"
              value={filterAccountId}
              onChange={(e) => {
                handleAccountFilterChange(e.target.value);
              }}
            >
              <option value="">全部账户</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.name} ({acc.currency})
                  {acc.archived ? ' [已归档]' : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="field-group">
            <label htmlFor="filter-category" className="field-label">
              分类（支持一/二级）
            </label>
            <CategorySelect
              id="filter-category"
              testId="filter-category"
              className="input-control"
              value={filterCategoryId}
              onChange={(val) => {
                setFilterCategoryId(val);
                setPageIndex(0);
              }}
              categories={categories}
              txType={
                filterType === 'expense' || filterType === 'income' ? filterType : undefined
              }
              includeParentsInFilterMode
              emptyLabel="全部分类"
            />
          </div>

          <div className="field-group">
            <label htmlFor="filter-currency" className="field-label">
              币种
            </label>
            <select
              id="filter-currency"
              data-testid="filter-currency"
              className="input-control"
              value={filterCurrency}
              onChange={(e) => {
                setFilterCurrency(e.target.value);
                setPageIndex(0);
              }}
            >
              <option value="ALL">全部币种</option>
              {observedCurrencies.map((cur) => (
                <option key={cur} value={cur}>
                  {cur}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="filter-actions-row">
          <div className="filter-meta tabular-nums">
            共 <strong>{txPage.totalCount}</strong> 条流水
            {loading ? <span className="muted-inline"> · 加载中...</span> : null}
          </div>
          <div className="filter-buttons">
            <button
              type="button"
              data-testid="filter-reset-btn"
              className="btn btn-ghost"
              onClick={resetFilters}
            >
              重置筛选
            </button>
            <a
              data-testid="export-xlsx-btn"
              className="btn btn-secondary"
              href={api.getExportUrl('xlsx', currentFilter)}
              download="clearflow-ledger.xlsx"
            >
              导出 Excel
            </a>
            <a
              data-testid="export-csv-btn"
              className="btn btn-secondary"
              href={api.getExportUrl('csv', currentFilter)}
              download="clearflow-ledger.csv"
            >
              导出 CSV
            </a>
          </div>
        </div>
      </section>

      {errorMsg && (
        <div className="alert alert-error" role="alert">
          {errorMsg}
        </div>
      )}

      {/* Transaction List */}
      <section className="card list-card">
        {txPage.items.length === 0 ? (
          <div className="empty-state" data-testid="ledger-empty">
            <p className="empty-title">暂无符合条件的流水记录</p>
            <p className="empty-desc">
              您可以点击右上角「记一笔」手动入账，或前往「智能识图与导入」批量导入账单。
            </p>
          </div>
        ) : (
          <>
            {/* Desktop Table */}
            <div className="desktop-only table-wrap">
              <table className="ledger-table" data-testid="transactions-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>类型</th>
                    <th>分类</th>
                    <th>账户流向</th>
                    <th>商家 / 备注</th>
                    <th className="num-col">金额</th>
                    <th className="num-col">账户余额</th>
                    <th className="actions-col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {txPage.items.map((tx) => {
                    const sourceAcc = accountById.get(tx.sourceAccountId);
                    const targetAcc = tx.targetAccountId
                      ? accountById.get(tx.targetAccountId)
                      : null;
                    const catDisplay =
                      tx.type === 'expense' || tx.type === 'income'
                        ? getCategoryDisplayName(tx.categoryId, categoryById)
                        : '—';
                    const amountSign =
                      tx.type === 'expense'
                        ? '-'
                        : tx.type === 'income'
                          ? '+'
                          : '';
                    const amountClass =
                      tx.type === 'income'
                        ? 'text-income'
                        : tx.type === 'expense'
                          ? 'text-expense'
                          : tx.type === 'transfer'
                            ? 'text-transfer'
                            : 'text-neutral';
                    const balanceSnap = txPage.balancesAfterByTxId?.[tx.id];

                    return (
                      <tr key={tx.id} className="tx-row" data-testid={`tx-row-${tx.id}`}>
                        <td className="tabular-nums nowrap-cell">
                          <div>{formatDisplayDateTime(tx.occurredAt)}</div>
                          <div className="cell-sub">{txSourceLabel(tx.source)}</div>
                        </td>
                        <td>
                          <span className={`badge badge-tx-${tx.type}`}>
                            {txTypeLabel(tx.type, tx.transferKind)}
                          </span>
                        </td>
                        <td>{catDisplay}</td>
                        <td>
                          {tx.type === 'transfer' ? (
                            <span>
                              {sourceAcc?.name ?? tx.sourceAccountId} →{' '}
                              {targetAcc?.name ?? tx.targetAccountId}
                            </span>
                          ) : (
                            <span>{sourceAcc?.name ?? tx.sourceAccountId}</span>
                          )}
                        </td>
                        <td className="merchant-cell">
                          <div className="merchant-primary">{tx.merchant || '—'}</div>
                          {tx.note ? <div className="cell-sub">{tx.note}</div> : null}
                        </td>
                        <td className={`num-col tabular-nums amount-cell ${amountClass}`}>
                          {amountSign}
                          {formatCents(tx.amountCents, tx.currency)}
                        </td>
                        <td
                          className="num-col tabular-nums balance-cell"
                          data-testid={`tx-balance-${tx.id}`}
                        >
                          {!balanceSnap ? (
                            '—'
                          ) : tx.type === 'transfer' &&
                            balanceSnap.targetBalanceAfterCents !== null ? (
                            filterAccountId === tx.sourceAccountId ? (
                              <div>
                                <div>
                                  {formatCents(balanceSnap.sourceBalanceAfterCents, tx.currency)}
                                </div>
                                <div className="cell-sub">转出后</div>
                              </div>
                            ) : filterAccountId === tx.targetAccountId ? (
                              <div>
                                <div>
                                  {formatCents(balanceSnap.targetBalanceAfterCents, tx.currency)}
                                </div>
                                <div className="cell-sub">转入后</div>
                              </div>
                            ) : (
                              <div className="balance-transfer-stack">
                                <div>
                                  <span className="cell-sub">出 </span>
                                  {formatCents(balanceSnap.sourceBalanceAfterCents, tx.currency)}
                                </div>
                                <div>
                                  <span className="cell-sub">入 </span>
                                  {formatCents(balanceSnap.targetBalanceAfterCents, tx.currency)}
                                </div>
                              </div>
                            )
                          ) : (
                            formatCents(balanceSnap.sourceBalanceAfterCents, tx.currency)
                          )}
                        </td>
                        <td className="actions-col">
                          <div className="row-actions">
                            <button
                              type="button"
                              className="btn btn-xs btn-ghost"
                              data-testid={`edit-tx-${tx.id}`}
                              onClick={() => openEditModal(tx)}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="btn btn-xs btn-danger-ghost"
                              data-testid={`delete-tx-${tx.id}`}
                              onClick={() => setDeletingTx(tx)}
                            >
                              删除
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile Cards */}
            <div className="mobile-only mobile-tx-list" data-testid="transactions-mobile-list">
              {txPage.items.map((tx) => {
                const sourceAcc = accountById.get(tx.sourceAccountId);
                const targetAcc = tx.targetAccountId
                  ? accountById.get(tx.targetAccountId)
                  : null;
                const catDisplay =
                  tx.type === 'expense' || tx.type === 'income'
                    ? getCategoryDisplayName(tx.categoryId, categoryById)
                    : txTypeLabel(tx.type, tx.transferKind);
                const amountSign =
                  tx.type === 'expense' ? '-' : tx.type === 'income' ? '+' : '';
                const amountClass =
                  tx.type === 'income'
                    ? 'text-income'
                    : tx.type === 'expense'
                      ? 'text-expense'
                      : tx.type === 'transfer'
                        ? 'text-transfer'
                        : 'text-neutral';
                const balanceSnap = txPage.balancesAfterByTxId?.[tx.id];

                return (
                  <article
                    key={tx.id}
                    className="mobile-tx-card tx-row"
                    data-testid={`tx-card-${tx.id}`}
                  >
                    <div className="mobile-tx-top">
                      <div className="mobile-tx-title-wrap">
                        <span className={`badge badge-tx-${tx.type}`}>
                          {txTypeLabel(tx.type, tx.transferKind)}
                        </span>
                        <span className="mobile-tx-category">{catDisplay}</span>
                      </div>
                      <div className={`mobile-tx-amount tabular-nums ${amountClass}`}>
                        {amountSign}
                        {formatCents(tx.amountCents, tx.currency)}
                      </div>
                    </div>

                    <div className="mobile-tx-meta">
                      <span>
                        {tx.type === 'transfer'
                          ? `${sourceAcc?.name ?? ''} → ${targetAcc?.name ?? ''}`
                          : sourceAcc?.name ?? ''}
                      </span>
                      <span className="tabular-nums">{formatDisplayDateTime(tx.occurredAt)}</span>
                    </div>

                    {balanceSnap && (
                      <div
                        className="mobile-tx-balance tabular-nums"
                        data-testid={`mobile-tx-balance-${tx.id}`}
                      >
                        {tx.type === 'transfer' &&
                        balanceSnap.targetBalanceAfterCents !== null ? (
                          filterAccountId === tx.sourceAccountId ? (
                            <>
                              账户余额：
                              <strong>
                                {formatCents(balanceSnap.sourceBalanceAfterCents, tx.currency)}
                              </strong>{' '}
                              <span className="muted-inline">（转出后）</span>
                            </>
                          ) : filterAccountId === tx.targetAccountId ? (
                            <>
                              账户余额：
                              <strong>
                                {formatCents(balanceSnap.targetBalanceAfterCents, tx.currency)}
                              </strong>{' '}
                              <span className="muted-inline">（转入后）</span>
                            </>
                          ) : (
                            <>
                              账户余额：出后{' '}
                              <strong>
                                {formatCents(balanceSnap.sourceBalanceAfterCents, tx.currency)}
                              </strong>{' '}
                              · 入后{' '}
                              <strong>
                                {formatCents(balanceSnap.targetBalanceAfterCents, tx.currency)}
                              </strong>
                            </>
                          )
                        ) : (
                          <>
                            账户余额：
                            <strong>
                              {formatCents(balanceSnap.sourceBalanceAfterCents, tx.currency)}
                            </strong>
                          </>
                        )}
                      </div>
                    )}

                    {(tx.merchant || tx.note) && (
                      <div className="mobile-tx-note">
                        {tx.merchant ? <strong>{tx.merchant}</strong> : null}
                        {tx.merchant && tx.note ? ' · ' : ''}
                        {tx.note}
                      </div>
                    )}

                    <div className="mobile-tx-actions">
                      <span className="cell-sub">{txSourceLabel(tx.source)}</span>
                      <div className="row-actions">
                        <button
                          type="button"
                          data-testid={`mobile-edit-tx-${tx.id}`}
                          className="btn btn-xs btn-ghost"
                          onClick={() => openEditModal(tx)}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          data-testid={`mobile-delete-tx-${tx.id}`}
                          className="btn btn-xs btn-danger-ghost"
                          onClick={() => setDeletingTx(tx)}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </>
        )}

        {/* Pagination */}
        {txPage.totalCount > 0 && (
          <div className="pagination-bar" data-testid="pagination-bar">
            <span className="tabular-nums pagination-info">
              第 {pageIndex + 1} / {totalPages} 页
            </span>
            <div className="pagination-buttons">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="pagination-prev"
                disabled={pageIndex <= 0}
                onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
              >
                上一页
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="pagination-next"
                disabled={pageIndex + 1 >= totalPages}
                onClick={() => setPageIndex((p) => p + 1)}
              >
                下一页
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Quick Add Modal */}
      {quickAddOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="quick-add-title"
        >
          <div className="modal-card">
            <div className="modal-header">
              <h2 id="quick-add-title" className="modal-title">
                记一笔
              </h2>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setQuickAddOpen(false)}
                aria-label="关闭"
              >
                ✕
              </button>
            </div>

            <form data-testid="quick-add-form" className="modal-form" onSubmit={handleQuickAddSubmit}>
              <div className="segmented-tabs" role="tablist">
                <button
                  type="button"
                  data-testid="quick-add-type-expense"
                  className={`segmented-tab ${qaType === 'expense' ? 'is-active' : ''}`}
                  onClick={() => {
                    setQaType('expense');
                    setQaCategoryId('');
                  }}
                >
                  支出
                </button>
                <button
                  type="button"
                  data-testid="quick-add-type-income"
                  className={`segmented-tab ${qaType === 'income' ? 'is-active' : ''}`}
                  onClick={() => {
                    setQaType('income');
                    setQaCategoryId('');
                  }}
                >
                  收入
                </button>
                <button
                  type="button"
                  data-testid="quick-add-type-transfer"
                  className={`segmented-tab ${qaType === 'transfer' ? 'is-active' : ''}`}
                  onClick={() => setQaType('transfer')}
                >
                  内部转账 / 还款
                </button>
              </div>

              <div className="form-grid-2">
                <div className="field-group">
                  <label htmlFor="qa-amount" className="field-label">
                    金额 ({qaSourceAcc?.currency ?? 'CNY'})
                  </label>
                  <input
                    id="qa-amount"
                    data-testid="quick-add-amount"
                    type="text"
                    inputMode="decimal"
                    className="input-control tabular-nums"
                    placeholder="0.00"
                    value={qaAmount}
                    onChange={(e) => setQaAmount(e.target.value)}
                    required
                  />
                </div>

                <div className="field-group">
                  <label htmlFor="qa-occurred-at" className="field-label">
                    日期时间
                  </label>
                  <input
                    id="qa-occurred-at"
                    data-testid="quick-add-occurred-at"
                    type="datetime-local"
                    className="input-control tabular-nums"
                    value={qaOccurredAt}
                    onChange={(e) => setQaOccurredAt(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="form-grid-2">
                <div className="field-group">
                  <label htmlFor="qa-source-account" className="field-label">
                    {qaType === 'transfer'
                      ? '转出账户'
                      : qaType === 'income'
                        ? '收入账户'
                        : '支出账户'}
                  </label>
                  <select
                    id="qa-source-account"
                    data-testid="quick-add-source-account"
                    className="input-control"
                    value={qaSourceAccountId}
                    onChange={(e) => handleQaSourceChange(e.target.value)}
                    required
                  >
                    <option value="">请选择账户</option>
                    {activeAccounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.name} ({acc.currency})
                      </option>
                    ))}
                  </select>
                </div>

                {qaType === 'transfer' ? (
                  <div className="field-group">
                    <label htmlFor="qa-target-account" className="field-label">
                      转入 / 还款账户
                    </label>
                    <select
                      id="qa-target-account"
                      data-testid="quick-add-target-account"
                      className="input-control"
                      value={qaTargetAccountId}
                      onChange={(e) => handleQaTargetChange(e.target.value)}
                      required
                    >
                      <option value="">请选择目标账户</option>
                      {activeAccounts
                        .filter((a) => a.id !== qaSourceAccountId)
                        .map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            {acc.name} ({acc.currency}
                            {acc.accountGroup === 'liability' ? ' · 负债' : ''})
                          </option>
                        ))}
                    </select>
                  </div>
                ) : (
                  <div className="field-group">
                    <label htmlFor="qa-category" className="field-label">
                      收支分类
                    </label>
                    <CategorySelect
                      id="qa-category"
                      testId="quick-add-category"
                      className="input-control"
                      value={qaCategoryId}
                      onChange={setQaCategoryId}
                      categories={categories}
                      txType={qaType}
                      emptyLabel="选择分类（可选）"
                    />
                  </div>
                )}
              </div>

              {qaType === 'transfer' && (
                <div className="field-group">
                  <label htmlFor="qa-transfer-kind" className="field-label">
                    转账性质（不计入收支）
                  </label>
                  <select
                    id="qa-transfer-kind"
                    data-testid="quick-add-transfer-kind"
                    className="input-control"
                    value={qaTransferKind}
                    onChange={(e) => setQaTransferKind(e.target.value as TransferKind)}
                  >
                    <option value="standard">标准账户互转（对冲）</option>
                    <option value="repayment">信用卡 / 贷款还款（对冲）</option>
                  </select>
                </div>
              )}

              <div className="form-grid-2">
                <div className="field-group">
                  <label htmlFor="qa-merchant" className="field-label">
                    商家 / 交易方
                  </label>
                  <input
                    id="qa-merchant"
                    data-testid="quick-add-merchant"
                    type="text"
                    className="input-control"
                    placeholder="例如：瑞幸咖啡"
                    value={qaMerchant}
                    onChange={(e) => setQaMerchant(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="qa-note" className="field-label">
                    备注
                  </label>
                  <input
                    id="qa-note"
                    data-testid="quick-add-note"
                    type="text"
                    className="input-control"
                    placeholder="可选备注"
                    value={qaNote}
                    onChange={(e) => setQaNote(e.target.value)}
                  />
                </div>
              </div>

              {qaError && (
                <div className="alert alert-error" role="alert">
                  {qaError}
                </div>
              )}

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setQuickAddOpen(false)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  data-testid="quick-add-submit-btn"
                  className="btn btn-primary"
                  disabled={qaSubmitting}
                >
                  {qaSubmitting ? '保存中...' : '保存入账'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Transaction Modal */}
      {editingTx && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-tx-title"
        >
          <div className="modal-card" data-testid="edit-tx-modal">
            <div className="modal-header">
              <h2 id="edit-tx-title" className="modal-title">
                编辑流水
              </h2>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setEditingTx(null)}
                aria-label="关闭"
              >
                ✕
              </button>
            </div>

            <form className="modal-form" onSubmit={handleEditSubmit}>
              <div className="form-grid-2">
                <div className="field-group">
                  <label htmlFor="edit-tx-type" className="field-label">
                    类型
                  </label>
                  <select
                    id="edit-tx-type"
                    data-testid="edit-tx-type"
                    className="input-control"
                    value={editType}
                    onChange={(e) => {
                      const next = e.target.value as TransactionType;
                      setEditType(next);
                      if (next !== 'expense' && next !== 'income') {
                        setEditCategoryId('');
                      }
                    }}
                  >
                    <option value="expense">支出</option>
                    <option value="income">收入</option>
                    <option value="transfer">内部转账 / 还款</option>
                    <option value="balance_adjustment">余额调整</option>
                    <option value="liability_adjustment">负债变更</option>
                  </select>
                </div>

                <div className="field-group">
                  <label htmlFor="edit-tx-amount" className="field-label">
                    金额 ({editCurrency})
                  </label>
                  <input
                    id="edit-tx-amount"
                    data-testid="edit-tx-amount"
                    type="text"
                    inputMode="decimal"
                    className="input-control tabular-nums"
                    value={editAmount}
                    onChange={(e) => setEditAmount(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="form-grid-2">
                <div className="field-group">
                  <label htmlFor="edit-tx-occurred-at" className="field-label">
                    日期时间
                  </label>
                  <input
                    id="edit-tx-occurred-at"
                    data-testid="edit-tx-occurred-at"
                    type="datetime-local"
                    className="input-control tabular-nums"
                    value={editOccurredAt}
                    onChange={(e) => setEditOccurredAt(e.target.value)}
                    required
                  />
                </div>

                <div className="field-group">
                  <label htmlFor="edit-tx-source" className="field-label">
                    {editType === 'transfer' ? '转出账户' : '账户'}
                  </label>
                  <select
                    id="edit-tx-source"
                    data-testid="edit-tx-source"
                    className="input-control"
                    value={editSourceAccountId}
                    onChange={(e) => setEditSourceAccountId(e.target.value)}
                    required
                  >
                    {accounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.name} ({acc.currency})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {editType === 'transfer' ? (
                <div className="form-grid-2">
                  <div className="field-group">
                    <label htmlFor="edit-tx-target" className="field-label">
                      转入账户
                    </label>
                    <select
                      id="edit-tx-target"
                      data-testid="edit-tx-target"
                      className="input-control"
                      value={editTargetAccountId}
                      onChange={(e) => handleEditTargetChange(e.target.value)}
                      required
                    >
                      <option value="">请选择目标账户</option>
                      {accounts
                        .filter((a) => a.id !== editSourceAccountId)
                        .map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            {acc.name} ({acc.currency})
                          </option>
                        ))}
                    </select>
                  </div>
                  <div className="field-group">
                    <label htmlFor="edit-tx-transfer-kind" className="field-label">
                      转账性质
                    </label>
                    <select
                      id="edit-tx-transfer-kind"
                      className="input-control"
                      value={editTransferKind}
                      onChange={(e) => setEditTransferKind(e.target.value as TransferKind)}
                    >
                      <option value="standard">标准账户互转</option>
                      <option value="repayment">还款转账</option>
                    </select>
                  </div>
                </div>
              ) : editType === 'expense' || editType === 'income' ? (
                <div className="field-group">
                  <label htmlFor="edit-tx-category" className="field-label">
                    分类
                  </label>
                  <CategorySelect
                    id="edit-tx-category"
                    testId="edit-tx-category"
                    className="input-control"
                    value={editCategoryId}
                    onChange={setEditCategoryId}
                    categories={categories}
                    txType={editType}
                    emptyLabel="未分类"
                  />
                </div>
              ) : null}

              <div className="form-grid-2">
                <div className="field-group">
                  <label htmlFor="edit-tx-merchant" className="field-label">
                    商家
                  </label>
                  <input
                    id="edit-tx-merchant"
                    data-testid="edit-tx-merchant"
                    type="text"
                    className="input-control"
                    value={editMerchant}
                    onChange={(e) => setEditMerchant(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label htmlFor="edit-tx-note" className="field-label">
                    备注
                  </label>
                  <input
                    id="edit-tx-note"
                    data-testid="edit-tx-note"
                    type="text"
                    className="input-control"
                    value={editNote}
                    onChange={(e) => setEditNote(e.target.value)}
                  />
                </div>
              </div>

              {editError && (
                <div className="alert alert-error" role="alert">
                  {editError}
                </div>
              )}

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setEditingTx(null)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  data-testid="edit-tx-save-btn"
                  className="btn btn-primary"
                  disabled={editSubmitting}
                >
                  {editSubmitting ? '更新中...' : '保存修改'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deletingTx && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-tx-title"
        >
          <div className="modal-card modal-card-sm" data-testid="confirm-delete-modal">
            <div className="modal-header">
              <h2 id="delete-tx-title" className="modal-title">
                确认删除流水
              </h2>
            </div>
            <p className="modal-body-text">
              确定删除这笔「{txTypeLabel(deletingTx.type, deletingTx.transferKind)} ·{' '}
              <span className="tabular-nums">
                {formatCents(deletingTx.amountCents, deletingTx.currency)}
              </span>
              」流水吗？删除后账户余额与收支统计将实时重新计算。
            </p>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setDeletingTx(null)}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="confirm-delete-btn"
                className="btn btn-danger"
                disabled={deleteSubmitting}
                onClick={handleConfirmDelete}
              >
                {deleteSubmitting ? '删除中...' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
