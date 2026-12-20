import { SUISHOUJI_DEFAULT_CATEGORIES } from './defaultCategories.ts';
import {
  attachAccountBalances,
  computeAccountBalances,
  computeTransactionBalancesAfter,
  expandDateFilterBound,
  normalizeCurrency,
} from './money.ts';
import { SystemClock, UuidGenerator } from './ports.ts';
import type { Clock, IdGenerator, LedgerStores, StorageUnitOfWork } from './ports.ts';
import { ClearFlowError } from './types.ts';
import type {
  AccountCurrencyTotals,
  AccountWithBalance,
  Category,
  CategoryType,
  CreateAccountInput,
  CreateCategoryInput,
  CreateTransactionInput,
  CurrencyCode,
  CurrencySummary,
  SummaryResult,
  Transaction,
  TransactionFilter,
  TransactionPage,
  UpdateAccountInput,
  UpdateCategoryInput,
  UpdateTransactionInput,
} from './types.ts';
import {
  assertOptionalNullableId,
  assertOptionalString,
  assertRequiredNonEmptyString,
  validateAccountFields,
  validateCategoryFields,
  validateTransactionState,
} from './validation.ts';

export interface LedgerServiceDeps {
  idGenerator?: IdGenerator;
  clock?: Clock;
}

export class LedgerService {
  private readonly uow: StorageUnitOfWork;
  private readonly idGen: IdGenerator;
  private readonly clock: Clock;

  constructor(uow: StorageUnitOfWork, deps?: LedgerServiceDeps) {
    this.uow = uow;
    this.idGen = deps?.idGenerator ?? new UuidGenerator();
    this.clock = deps?.clock ?? new SystemClock();
  }

  ensureDefaultCategories(): { createdCount: number } {
    return this.uow.runInTransaction((stores) => {
      let createdCount = 0;
      const now = this.clock.nowIso();

      for (const group of SUISHOUJI_DEFAULT_CATEGORIES) {
        let parent = stores.categories.findByParentAndName(null, group.parentName, group.type);
        if (!parent) {
          parent = stores.categories.create({
            id: this.idGen.nextId(),
            parentId: null,
            name: group.parentName,
            type: group.type,
            source: 'suishouji_default',
            archived: false,
            createdAt: now,
          });
          createdCount += 1;
        }

        for (const childName of group.children) {
          const existingChild = stores.categories.findByParentAndName(
            parent.id,
            childName,
            group.type,
          );
          if (!existingChild) {
            stores.categories.create({
              id: this.idGen.nextId(),
              parentId: parent.id,
              name: childName,
              type: group.type,
              source: 'suishouji_default',
              archived: false,
              createdAt: now,
            });
            createdCount += 1;
          }
        }
      }

      return { createdCount };
    });
  }

  listAccounts(options?: { includeArchived?: boolean }): AccountWithBalance[] {
    const accounts = this.uow.accounts.list(options);
    const posted = this.uow.transactions.listAllPosted();
    return attachAccountBalances(accounts, posted);
  }

  getAccount(id: string): AccountWithBalance {
    const accountId = assertRequiredNonEmptyString(id, 'accountId');
    const account = this.uow.accounts.getById(accountId);
    if (!account) {
      throw new ClearFlowError('NOT_FOUND', `Account not found: "${accountId}"`);
    }
    const posted = this.uow.transactions.listAllPosted({ accountId });
    const balances = computeAccountBalances(account, posted);
    return {
      ...account,
      ...balances,
    };
  }

  createAccount(input: CreateAccountInput): AccountWithBalance {
    if (!input || typeof input !== 'object') {
      throw new ClearFlowError('VALIDATION_ERROR', 'Account payload must be an object');
    }
    if (input.currency !== undefined && input.currency !== null && typeof input.currency !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'Account currency must be a string');
    }
    const validated = validateAccountFields({
      name: input.name,
      kind: input.kind,
      currency: input.currency ?? 'CNY',
      initialBalanceCents: input.initialBalanceCents ?? 0,
    });

    const existing = this.uow.accounts.findByName(validated.name);
    if (existing) {
      throw new ClearFlowError('CONFLICT', `Account already exists: "${validated.name}"`);
    }

    const now = this.clock.nowIso();
    const created = this.uow.accounts.create({
      id: this.idGen.nextId(),
      name: validated.name,
      kind: validated.kind,
      accountGroup: validated.accountGroup,
      currency: validated.currency,
      initialBalanceCents: validated.initialBalanceCents,
      archived: false,
      createdAt: now,
      updatedAt: now,
    });

    return {
      ...created,
      balanceCents: created.initialBalanceCents,
      balancesByCurrency: { [created.currency]: created.initialBalanceCents },
    };
  }

  updateAccount(id: string, patch: UpdateAccountInput): AccountWithBalance {
    const accountId = assertRequiredNonEmptyString(id, 'accountId');
    if (!patch || typeof patch !== 'object') {
      throw new ClearFlowError('VALIDATION_ERROR', 'Account update payload must be an object');
    }
    if (patch.archived !== undefined && typeof patch.archived !== 'boolean') {
      throw new ClearFlowError('VALIDATION_ERROR', 'archived must be a boolean');
    }

    const existing = this.uow.accounts.getById(accountId);
    if (!existing) {
      throw new ClearFlowError('NOT_FOUND', `Account not found: "${accountId}"`);
    }

    const nextName = patch.name !== undefined ? patch.name : existing.name;
    const nextKind = patch.kind !== undefined ? patch.kind : existing.kind;
    const nextInitial =
      patch.initialBalanceCents !== undefined
        ? patch.initialBalanceCents
        : existing.initialBalanceCents;
    const nextArchived = patch.archived !== undefined ? patch.archived : existing.archived;

    const validated = validateAccountFields({
      name: nextName,
      kind: nextKind,
      currency: existing.currency,
      initialBalanceCents: nextInitial,
    });

    const duplicate = this.uow.accounts.findByName(validated.name);
    if (duplicate && duplicate.id !== accountId) {
      throw new ClearFlowError('CONFLICT', `Account already exists: "${validated.name}"`);
    }

    const updated = this.uow.accounts.update(accountId, {
      name: validated.name,
      kind: validated.kind,
      accountGroup: validated.accountGroup,
      initialBalanceCents: validated.initialBalanceCents,
      archived: nextArchived,
      updatedAt: this.clock.nowIso(),
    });

    if (!updated) {
      throw new ClearFlowError('NOT_FOUND', `Account not found: "${accountId}"`);
    }

    const posted = this.uow.transactions.listAllPosted({ accountId });
    return {
      ...updated,
      ...computeAccountBalances(updated, posted),
    };
  }

  listCategories(options?: { type?: CategoryType; includeArchived?: boolean }): Category[] {
    return this.uow.categories.list(options);
  }

  createCategory(input: CreateCategoryInput): Category {
    if (!input || typeof input !== 'object') {
      throw new ClearFlowError('VALIDATION_ERROR', 'Category payload must be an object');
    }
    const validated = validateCategoryFields(
      {
        parentId: input.parentId ?? null,
        name: input.name,
        type: input.type,
        source: input.source ?? 'user_custom',
      },
      (catId) => this.uow.categories.getById(catId),
    );

    const existing = this.uow.categories.findByParentAndName(
      validated.parentId,
      validated.name,
      validated.type,
    );
    if (existing) {
      throw new ClearFlowError('CONFLICT', `Category already exists: "${validated.name}"`);
    }

    return this.uow.categories.create({
      id: this.idGen.nextId(),
      parentId: validated.parentId,
      name: validated.name,
      type: validated.type,
      source: validated.source,
      archived: false,
      createdAt: this.clock.nowIso(),
    });
  }

  updateCategory(id: string, patch: UpdateCategoryInput): Category {
    const categoryId = assertRequiredNonEmptyString(id, 'categoryId');
    if (!patch || typeof patch !== 'object') {
      throw new ClearFlowError('VALIDATION_ERROR', 'Category update payload must be an object');
    }
    if (patch.archived !== undefined && typeof patch.archived !== 'boolean') {
      throw new ClearFlowError('VALIDATION_ERROR', 'archived must be a boolean');
    }

    const existing = this.uow.categories.getById(categoryId);
    if (!existing) {
      throw new ClearFlowError('NOT_FOUND', `Category not found: "${categoryId}"`);
    }

    const nextParentId =
      patch.parentId !== undefined
        ? assertOptionalNullableId(patch.parentId, 'parentId')
        : existing.parentId;
    if (nextParentId !== null && existing.parentId === null) {
      const hasChildren = this.uow.categories
        .list({ type: existing.type, includeArchived: true })
        .some((c) => c.parentId === categoryId);
      if (hasChildren) {
        throw new ClearFlowError(
          'VALIDATION_ERROR',
          'Cannot assign a parent to a 1st-level category that already has child categories',
        );
      }
    }

    const validated = validateCategoryFields(
      {
        id: categoryId,
        parentId: nextParentId,
        name: patch.name !== undefined ? patch.name : existing.name,
        type: existing.type,
        source: existing.source,
      },
      (catId) => this.uow.categories.getById(catId),
    );

    const duplicate = this.uow.categories.findByParentAndName(
      validated.parentId,
      validated.name,
      validated.type,
    );
    if (duplicate && duplicate.id !== categoryId) {
      throw new ClearFlowError('CONFLICT', `Category already exists: "${validated.name}"`);
    }

    const updated = this.uow.categories.update(categoryId, {
      name: validated.name,
      parentId: validated.parentId,
      archived: patch.archived !== undefined ? patch.archived : existing.archived,
    });

    if (!updated) {
      throw new ClearFlowError('NOT_FOUND', `Category not found: "${categoryId}"`);
    }
    return updated;
  }

  listTransactions(filter?: TransactionFilter): TransactionPage {
    const normalized: TransactionFilter = {};
    if (filter?.startDate !== undefined) {
      if (typeof filter.startDate !== 'string') {
        throw new ClearFlowError('VALIDATION_ERROR', 'startDate must be a string');
      }
      if (filter.startDate.trim()) {
        normalized.startDate = expandDateFilterBound(filter.startDate, 'start');
      }
    }
    if (filter?.endDate !== undefined) {
      if (typeof filter.endDate !== 'string') {
        throw new ClearFlowError('VALIDATION_ERROR', 'endDate must be a string');
      }
      if (filter.endDate.trim()) {
        normalized.endDate = expandDateFilterBound(filter.endDate, 'end');
      }
    }
    if (filter?.type !== undefined) {
      normalized.type = filter.type;
    }
    if (filter?.accountId !== undefined) {
      if (typeof filter.accountId !== 'string') {
        throw new ClearFlowError('VALIDATION_ERROR', 'accountId must be a string');
      }
      if (filter.accountId.trim()) {
        normalized.accountId = filter.accountId.trim();
      }
    }
    if (filter?.categoryId !== undefined) {
      if (typeof filter.categoryId !== 'string') {
        throw new ClearFlowError('VALIDATION_ERROR', 'categoryId must be a string');
      }
      if (filter.categoryId.trim()) {
        normalized.categoryId = filter.categoryId.trim();
      }
    }
    if (filter?.currency !== undefined) {
      if (typeof filter.currency !== 'string') {
        throw new ClearFlowError('VALIDATION_ERROR', 'currency must be a string');
      }
      if (filter.currency.trim() && filter.currency.trim().toUpperCase() !== 'ALL') {
        normalized.currency = normalizeCurrency(filter.currency);
      }
    }
    if (filter?.search !== undefined) {
      if (typeof filter.search !== 'string') {
        throw new ClearFlowError('VALIDATION_ERROR', 'search must be a string');
      }
      const trimmed = filter.search.trim();
      if (trimmed) {
        normalized.search = trimmed;
      }
    }
    if (filter?.limit !== undefined) {
      if (!Number.isSafeInteger(filter.limit) || filter.limit < 0) {
        throw new ClearFlowError('VALIDATION_ERROR', 'limit must be a non-negative integer');
      }
      normalized.limit = filter.limit;
    }
    if (filter?.offset !== undefined) {
      if (!Number.isSafeInteger(filter.offset) || filter.offset < 0) {
        throw new ClearFlowError('VALIDATION_ERROR', 'offset must be a non-negative integer');
      }
      normalized.offset = filter.offset;
    }

    const page = this.uow.transactions.list(normalized);
    if (page.items.length === 0) {
      return {
        ...page,
        balancesAfterByTxId: {},
      };
    }

    const neededAccountIds = new Set<string>();
    const targetTxIds = new Set<string>();
    let maxOccurredAt = page.items[0]!.occurredAt;

    for (const tx of page.items) {
      targetTxIds.add(tx.id);
      neededAccountIds.add(tx.sourceAccountId);
      if (tx.targetAccountId) {
        neededAccountIds.add(tx.targetAccountId);
      }
      if (tx.occurredAt > maxOccurredAt) {
        maxOccurredAt = tx.occurredAt;
      }
    }

    const scopedAccounts = this.uow.accounts
      .list({ includeArchived: true })
      .filter((acc) => neededAccountIds.has(acc.id));

    const postedUpToPage =
      neededAccountIds.size === 1
        ? this.uow.transactions.listAllPosted({
            accountId: [...neededAccountIds][0],
            endDate: maxOccurredAt,
          })
        : this.uow.transactions.listAllPosted({ endDate: maxOccurredAt });

    const balancesAfterByTxId = computeTransactionBalancesAfter(
      scopedAccounts,
      postedUpToPage,
      targetTxIds,
    );

    return {
      ...page,
      balancesAfterByTxId,
    };
  }

  getTransaction(id: string): Transaction {
    const txId = assertRequiredNonEmptyString(id, 'transactionId');
    const tx = this.uow.transactions.getById(txId);
    if (!tx) {
      throw new ClearFlowError('NOT_FOUND', `Transaction not found: "${txId}"`);
    }
    return tx;
  }

  createTransaction(input: CreateTransactionInput): Transaction {
    return this.uow.runInTransaction((stores) => {
      return this.createTransactionInStores(stores, input);
    });
  }

  createTransactionInStores(stores: LedgerStores, input: CreateTransactionInput): Transaction {
    if (!input || typeof input !== 'object') {
      throw new ClearFlowError('VALIDATION_ERROR', 'Transaction payload must be an object');
    }

    const sourceAccountId = assertRequiredNonEmptyString(input.sourceAccountId, 'sourceAccountId');
    const targetAccountId = assertOptionalNullableId(input.targetAccountId, 'targetAccountId');
    const categoryId = assertOptionalNullableId(input.categoryId, 'categoryId');
    const externalHash = assertOptionalNullableId(input.externalHash, 'externalHash');

    if (input.currency !== undefined && input.currency !== null && typeof input.currency !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'currency must be a string');
    }
    const merchant = assertOptionalString(input.merchant, 'merchant');
    const note = assertOptionalString(input.note, 'note');
    const member = assertOptionalString(input.member, 'member');

    const sourceAccount = stores.accounts.getById(sourceAccountId);
    const defaultCurrency = sourceAccount ? sourceAccount.currency : 'CNY';
    const now = this.clock.nowIso();

    const candidate: Transaction = {
      id: this.idGen.nextId(),
      type: input.type,
      transferKind: input.transferKind ?? null,
      status: 'posted',
      occurredAt: input.occurredAt,
      amountCents: input.amountCents,
      currency: input.currency ? normalizeCurrency(input.currency) : defaultCurrency,
      sourceAccountId,
      targetAccountId,
      categoryId,
      merchant,
      note,
      member,
      source: input.source ?? 'manual',
      externalHash,
      createdAt: now,
      updatedAt: now,
    };

    const validated = validateTransactionState(candidate, {
      getAccount: (id) => stores.accounts.getById(id),
      getCategory: (id) => stores.categories.getById(id),
    });

    return stores.transactions.create(validated);
  }

  updateTransaction(id: string, patch: UpdateTransactionInput): Transaction {
    const txId = assertRequiredNonEmptyString(id, 'transactionId');
    if (!patch || typeof patch !== 'object') {
      throw new ClearFlowError('VALIDATION_ERROR', 'Transaction update payload must be an object');
    }

    return this.uow.runInTransaction((stores) => {
      const existing = stores.transactions.getById(txId);
      if (!existing) {
        throw new ClearFlowError('NOT_FOUND', `Transaction not found: "${txId}"`);
      }

      if (patch.currency !== undefined && typeof patch.currency !== 'string') {
        throw new ClearFlowError('VALIDATION_ERROR', 'currency must be a string');
      }

      const nextType = patch.type !== undefined ? patch.type : existing.type;
      const nextSourceAccountId =
        patch.sourceAccountId !== undefined
          ? assertRequiredNonEmptyString(patch.sourceAccountId, 'sourceAccountId')
          : existing.sourceAccountId;
      const nextTargetAccountId =
        patch.targetAccountId !== undefined
          ? assertOptionalNullableId(patch.targetAccountId, 'targetAccountId')
          : existing.targetAccountId;
      const nextCategoryId =
        patch.categoryId !== undefined
          ? assertOptionalNullableId(patch.categoryId, 'categoryId')
          : existing.categoryId;
      const nextMerchant =
        patch.merchant !== undefined ? assertOptionalString(patch.merchant, 'merchant') : existing.merchant;
      const nextNote =
        patch.note !== undefined ? assertOptionalString(patch.note, 'note') : existing.note;
      const nextMember =
        patch.member !== undefined ? assertOptionalString(patch.member, 'member') : existing.member;

      if (patch.merchant !== undefined && typeof patch.merchant !== 'string') {
        throw new ClearFlowError('VALIDATION_ERROR', 'merchant must be a string');
      }
      if (patch.note !== undefined && typeof patch.note !== 'string') {
        throw new ClearFlowError('VALIDATION_ERROR', 'note must be a string');
      }
      if (patch.member !== undefined && typeof patch.member !== 'string') {
        throw new ClearFlowError('VALIDATION_ERROR', 'member must be a string');
      }

      const merged: Transaction = {
        ...existing,
        type: nextType,
        transferKind:
          patch.transferKind !== undefined ? patch.transferKind : existing.transferKind,
        occurredAt: patch.occurredAt !== undefined ? patch.occurredAt : existing.occurredAt,
        amountCents: patch.amountCents !== undefined ? patch.amountCents : existing.amountCents,
        currency:
          patch.currency !== undefined ? normalizeCurrency(patch.currency) : existing.currency,
        sourceAccountId: nextSourceAccountId,
        targetAccountId: nextTargetAccountId,
        categoryId: nextCategoryId,
        merchant: nextMerchant,
        note: nextNote,
        member: nextMember,
        updatedAt: this.clock.nowIso(),
      };

      const validated = validateTransactionState(merged, {
        getAccount: (accId) => stores.accounts.getById(accId),
        getCategory: (catId) => stores.categories.getById(catId),
      });

      const updated = stores.transactions.update(txId, {
        type: validated.type,
        transferKind: validated.transferKind,
        occurredAt: validated.occurredAt,
        amountCents: validated.amountCents,
        currency: validated.currency,
        sourceAccountId: validated.sourceAccountId,
        targetAccountId: validated.targetAccountId,
        categoryId: validated.categoryId,
        merchant: validated.merchant,
        note: validated.note,
        member: validated.member,
        updatedAt: validated.updatedAt,
      });

      if (!updated) {
        throw new ClearFlowError('NOT_FOUND', `Transaction not found: "${txId}"`);
      }
      return updated;
    });
  }

  deleteTransaction(id: string): void {
    const txId = assertRequiredNonEmptyString(id, 'transactionId');
    const deleted = this.uow.transactions.delete(txId);
    if (!deleted) {
      throw new ClearFlowError('NOT_FOUND', `Transaction not found: "${txId}"`);
    }
  }

  getSummary(filter?: {
    startDate?: string;
    endDate?: string;
    currency?: CurrencyCode;
    accountId?: string;
  }): SummaryResult {
    if (filter?.startDate !== undefined && typeof filter.startDate !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'startDate must be a string');
    }
    if (filter?.endDate !== undefined && typeof filter.endDate !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'endDate must be a string');
    }
    if (filter?.currency !== undefined && typeof filter.currency !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'currency must be a string');
    }
    if (filter?.accountId !== undefined && typeof filter.accountId !== 'string') {
      throw new ClearFlowError('VALIDATION_ERROR', 'accountId must be a string');
    }

    const currencyFilter =
      filter?.currency && filter.currency.trim().toUpperCase() !== 'ALL'
        ? normalizeCurrency(filter.currency)
        : undefined;
    const accountIdFilter = filter?.accountId?.trim() || undefined;

    const startDate = filter?.startDate
      ? expandDateFilterBound(filter.startDate, 'start')
      : undefined;
    const endDate = filter?.endDate ? expandDateFilterBound(filter.endDate, 'end') : undefined;

    const postedFiltered = this.uow.transactions.listAllPosted({
      startDate,
      endDate,
      currency: currencyFilter,
      accountId: accountIdFilter,
    });

    const totalsByCurrency: Record<CurrencyCode, CurrencySummary> = {};

    for (const tx of postedFiltered) {
      if (tx.status !== 'posted') {
        continue;
      }
      let bucket = totalsByCurrency[tx.currency];
      if (!bucket) {
        bucket = {
          incomeCents: 0,
          expenseCents: 0,
          netCents: 0,
          transferCents: 0,
          ...(accountIdFilter ? { transferInCents: 0, transferOutCents: 0 } : {}),
          txCount: 0,
        };
        totalsByCurrency[tx.currency] = bucket;
      }

      if (tx.type === 'income') {
        bucket.incomeCents += tx.amountCents;
      } else if (tx.type === 'expense') {
        bucket.expenseCents += tx.amountCents;
      } else if (tx.type === 'transfer') {
        bucket.transferCents += tx.amountCents;
        if (accountIdFilter) {
          if (tx.targetAccountId === accountIdFilter) {
            bucket.transferInCents = (bucket.transferInCents ?? 0) + tx.amountCents;
          }
          if (tx.sourceAccountId === accountIdFilter) {
            bucket.transferOutCents = (bucket.transferOutCents ?? 0) + tx.amountCents;
          }
        }
      }
      // balance_adjustment & liability_adjustment are NEVER added to income, expense, or transfer
      bucket.txCount += 1;
      bucket.netCents = bucket.incomeCents - bucket.expenseCents;
    }

    const allAccounts = this.uow.accounts.list({ includeArchived: true });
    const scopedAccounts = accountIdFilter
      ? allAccounts.filter((account) => account.id === accountIdFilter)
      : allAccounts;
    const allPosted = accountIdFilter
      ? this.uow.transactions.listAllPosted({ accountId: accountIdFilter })
      : this.uow.transactions.listAllPosted();
    const accountsWithBalances = attachAccountBalances(scopedAccounts, allPosted);

    const accountTotalsByCurrency: Record<CurrencyCode, AccountCurrencyTotals> = {};

    for (const account of accountsWithBalances) {
      for (const [cur, balance] of Object.entries(account.balancesByCurrency)) {
        if (currencyFilter && cur !== currencyFilter) {
          continue;
        }
        if (account.archived && balance === 0) {
          continue;
        }
        if (cur !== account.currency && balance === 0) {
          continue;
        }

        let curTotals = accountTotalsByCurrency[cur];
        if (!curTotals) {
          curTotals = { assetCents: 0, liabilityCents: 0, netWorthCents: 0 };
          accountTotalsByCurrency[cur] = curTotals;
        }

        if (account.accountGroup === 'liability') {
          curTotals.liabilityCents += balance;
        } else {
          curTotals.assetCents += balance;
        }
        curTotals.netWorthCents = curTotals.assetCents + curTotals.liabilityCents;
      }
    }

    return {
      totalsByCurrency,
      accountTotalsByCurrency,
    };
  }
}
