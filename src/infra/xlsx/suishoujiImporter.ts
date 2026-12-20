import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import {
  normalizeCurrency,
  normalizeDateTime,
  parseAmountToCents,
} from '../../core/money.ts';
import { SystemClock, UuidGenerator } from '../../core/ports.ts';
import type { Clock, IdGenerator, StorageUnitOfWork } from '../../core/ports.ts';
import { ClearFlowError } from '../../core/types.ts';
import type {
  Account,
  AccountKind,
  Category,
  CategoryType,
  CurrencyCode,
  ImportSummary,
  Transaction,
  TransactionSource,
  TransactionType,
} from '../../core/types.ts';
import { deriveAccountGroup, validateTransactionState } from '../../core/validation.ts';

const SUISHOUJI_SHEET_NAMES = ['支出', '收入', '转账', '余额变更', '负债变更'] as const;
const CLEARFLOW_EXPORT_SHEET_NAME = '流水明细';

const CREDIT_CARD_KEYWORDS = ['信用卡', '花呗', '白条', 'credit', 'visa', 'master'];
const LOAN_KEYWORDS = ['借呗', '微粒贷', '负债', '贷款', '房贷', '车贷', 'loan'];
const CASH_KEYWORDS = ['现金', 'cash'];
const EWALLET_KEYWORDS = [
  '支付宝',
  '微信',
  'alipay',
  'wechat',
  'ewallet',
  '电子钱包',
  '钱包',
  '八达通',
  'octopus',
  'payme',
];
const DEBIT_KEYWORDS = [
  '借记卡',
  '储蓄卡',
  '银行',
  'debit',
  'bank',
  'hsbc',
  'cmb',
  'icbc',
  'ccb',
  'boc',
];
const INVESTMENT_KEYWORDS = ['投资', '证券', '股票', '基金', '理财', 'invest', 'stock', 'fund'];

export interface SuishoujiImporterDeps {
  idGenerator?: IdGenerator;
  clock?: Clock;
}

export interface SuishoujiImportOptions {
  skipDuplicates?: boolean;
}

interface ParsedImportRow {
  sheetName: string;
  rowIndex: number;
  type: TransactionType;
  occurredAt: string;
  amountCents: number;
  currency: CurrencyCode;
  sourceAccountName: string;
  targetAccountName: string | null;
  parentCategoryName: string;
  childCategoryName: string;
  merchant: string;
  note: string;
  member: string;
  source: TransactionSource;
  fromLiabilitySheet: boolean;
}

function toNodeBuffer(input: Buffer | Uint8Array): Buffer {
  if (Buffer.isBuffer(input)) {
    return input;
  }
  return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

function unwrapCellValue(raw: unknown): unknown {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (raw instanceof Date) {
    return raw;
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.richText)) {
      return obj.richText
        .map((part) => {
          if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
            return (part as Record<string, unknown>).text as string;
          }
          return '';
        })
        .join('');
    }
    if ('result' in obj && obj.result !== undefined) {
      return unwrapCellValue(obj.result);
    }
    if (typeof obj.text === 'string') {
      return obj.text;
    }
    if ('error' in obj) {
      return '';
    }
  }
  return raw;
}

function cellToTrimmedString(raw: unknown): string {
  const unwrapped = unwrapCellValue(raw);
  if (unwrapped === null || unwrapped === undefined) {
    return '';
  }
  if (unwrapped instanceof Date) {
    return normalizeDateTime(unwrapped);
  }
  return String(unwrapped).trim();
}

function parseExcelDate(raw: unknown, sheetName: string, rowIndex: number): string {
  const unwrapped = unwrapCellValue(raw);
  if (unwrapped instanceof Date) {
    return normalizeDateTime(unwrapped);
  }
  if (typeof unwrapped === 'number' && Number.isFinite(unwrapped)) {
    const utcSeconds = Math.round((unwrapped - 25569) * 86400);
    return normalizeDateTime(new Date(utcSeconds * 1000));
  }
  if (typeof unwrapped === 'string') {
    const trimmed = unwrapped.trim();
    if (!trimmed) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Missing date at sheet "${sheetName}" row ${rowIndex}`,
      );
    }
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const serial = Number(trimmed);
      if (Number.isFinite(serial)) {
        const utcSeconds = Math.round((serial - 25569) * 86400);
        return normalizeDateTime(new Date(utcSeconds * 1000));
      }
    }
    return normalizeDateTime(trimmed);
  }
  throw new ClearFlowError(
    'VALIDATION_ERROR',
    `Invalid date value at sheet "${sheetName}" row ${rowIndex}`,
  );
}

function parseExcelAmountCents(raw: unknown, sheetName: string, rowIndex: number): number {
  const unwrapped = unwrapCellValue(raw);
  if (typeof unwrapped === 'number' || typeof unwrapped === 'string') {
    return parseAmountToCents(unwrapped);
  }
  throw new ClearFlowError(
    'VALIDATION_ERROR',
    `Invalid monetary amount at sheet "${sheetName}" row ${rowIndex}`,
  );
}

function mapChineseTxType(rawType: string, sheetName: string, rowIndex: number): TransactionType {
  const trimmed = rawType.trim();
  switch (trimmed) {
    case '支出':
    case 'expense':
      return 'expense';
    case '收入':
    case 'income':
      return 'income';
    case '转账':
    case 'transfer':
      return 'transfer';
    case '余额变更':
    case 'balance_adjustment':
      return 'balance_adjustment';
    case '负债变更':
    case 'liability_adjustment':
      return 'liability_adjustment';
    default:
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Unknown transaction type "${trimmed}" at sheet "${sheetName}" row ${rowIndex}`,
      );
  }
}

function mapChineseSource(rawSource: string): TransactionSource {
  const trimmed = rawSource.trim();
  switch (trimmed) {
    case '手动':
    case 'manual':
      return 'manual';
    case 'AI识图':
    case 'ai_screenshot':
      return 'ai_screenshot';
    case '随手记导入':
    case 'suishouji_import':
    case '':
    default:
      return 'suishouji_import';
  }
}

function inferAccountKind(name: string, seenInLiabilitySheet: boolean): AccountKind {
  const lower = name.trim().toLowerCase();
  if (CREDIT_CARD_KEYWORDS.some((kw) => lower.includes(kw))) {
    return 'credit_card';
  }
  if (seenInLiabilitySheet || LOAN_KEYWORDS.some((kw) => lower.includes(kw))) {
    return 'loan_liability';
  }
  if (CASH_KEYWORDS.some((kw) => lower.includes(kw))) {
    return 'cash';
  }
  if (EWALLET_KEYWORDS.some((kw) => lower.includes(kw))) {
    return 'ewallet';
  }
  if (DEBIT_KEYWORDS.some((kw) => lower.includes(kw))) {
    return 'debit_card';
  }
  if (INVESTMENT_KEYWORDS.some((kw) => lower.includes(kw))) {
    return 'investment';
  }
  return 'other';
}

function pickPrimaryCurrency(counts: Map<CurrencyCode, number> | undefined): CurrencyCode {
  if (!counts || counts.size === 0) {
    return 'CNY';
  }
  const entries = [...counts.entries()];
  entries.sort((a, b) => {
    if (b[1] !== a[1]) {
      return b[1] - a[1];
    }
    if (a[0] === 'CNY' && b[0] !== 'CNY') {
      return -1;
    }
    if (b[0] === 'CNY' && a[0] !== 'CNY') {
      return 1;
    }
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });
  return entries[0]?.[0] ?? 'CNY';
}

function computeExternalHash(row: ParsedImportRow): string {
  const payload = JSON.stringify([
    row.sheetName,
    row.rowIndex,
    row.occurredAt,
    row.amountCents,
    row.currency,
    row.sourceAccountName,
    row.targetAccountName ?? '',
  ]);
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function createEmptyImportSummary(): ImportSummary {
  return {
    totalImported: 0,
    skippedCount: 0,
    byType: {
      expense: { count: 0, sumCents: 0, byCurrency: {} },
      income: { count: 0, sumCents: 0, byCurrency: {} },
      transfer: { count: 0, sumCents: 0, byCurrency: {} },
      balance_adjustment: { count: 0, sumCents: 0, byCurrency: {} },
      liability_adjustment: { count: 0, sumCents: 0, byCurrency: {} },
    },
  };
}

function buildHeaderIndex(headerRow: ExcelJS.Row): Map<string, number> {
  const map = new Map<string, number>();
  headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const headerText = cellToTrimmedString(cell.value);
    if (headerText && !map.has(headerText)) {
      map.set(headerText, colNumber);
    }
  });
  return map;
}

function isRowEmpty(row: ExcelJS.Row, maxCol: number): boolean {
  for (let col = 1; col <= maxCol; col += 1) {
    if (cellToTrimmedString(row.getCell(col).value) !== '') {
      return false;
    }
  }
  return true;
}

function parseSuishoujiSheet(
  ws: ExcelJS.Worksheet,
  sheetName: (typeof SUISHOUJI_SHEET_NAMES)[number],
): ParsedImportRow[] {
  const rows: ParsedImportRow[] = [];
  let headerMap: Map<string, number> | null = null;
  let maxCol = 0;

  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (!headerMap) {
      const candidate = buildHeaderIndex(row);
      if (candidate.size > 0) {
        headerMap = candidate;
        maxCol = Math.max(...candidate.values(), row.cellCount);
      }
      return;
    }

    if (isRowEmpty(row, maxCol)) {
      return;
    }

    const getRaw = (colName: string): unknown => {
      const idx = headerMap?.get(colName);
      return idx ? row.getCell(idx).value : null;
    };
    const getStr = (...colNames: string[]): string => {
      for (const name of colNames) {
        const idx = headerMap?.get(name);
        if (idx) {
          const val = cellToTrimmedString(row.getCell(idx).value);
          if (val) {
            return val;
          }
        }
      }
      return '';
    };

    const occurredAt = parseExcelDate(getRaw('日期'), sheetName, rowNumber);
    const amountCents = parseExcelAmountCents(getRaw('金额'), sheetName, rowNumber);
    const currency = normalizeCurrency(getStr('账户币种', '币种'), 'CNY');
    const merchant = getStr('商家');
    const note = getStr('备注');
    const member = getStr('成员');

    let type: TransactionType;
    let sourceAccountName = '';
    let targetAccountName: string | null = null;
    let parentCategoryName = '';
    let childCategoryName = '';

    switch (sheetName) {
      case '支出':
        type = 'expense';
        sourceAccountName = getStr('支出账户', '账户1', '转出/来源账户');
        parentCategoryName = getStr('一级分类');
        childCategoryName = getStr('二级分类');
        break;
      case '收入':
        type = 'income';
        sourceAccountName = getStr('收入账户', '账户1', '转出/来源账户');
        parentCategoryName = getStr('一级分类');
        childCategoryName = getStr('二级分类');
        break;
      case '转账':
        type = 'transfer';
        sourceAccountName = getStr('转出账户', '账户1', '转出/来源账户');
        targetAccountName = getStr('转入账户', '账户2') || null;
        break;
      case '余额变更':
        type = 'balance_adjustment';
        sourceAccountName = getStr('账户1', '转出/来源账户', '账户');
        break;
      case '负债变更':
        type = 'liability_adjustment';
        sourceAccountName = getStr('账户1', '转出/来源账户', '账户');
        break;
    }

    if (!sourceAccountName) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Missing source account at sheet "${sheetName}" row ${rowNumber}`,
      );
    }
    if (type === 'transfer' && (!targetAccountName || targetAccountName === sourceAccountName)) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Invalid transfer target account at sheet "${sheetName}" row ${rowNumber}`,
      );
    }

    rows.push({
      sheetName,
      rowIndex: rowNumber,
      type,
      occurredAt,
      amountCents,
      currency,
      sourceAccountName,
      targetAccountName,
      parentCategoryName,
      childCategoryName,
      merchant,
      note,
      member,
      source: 'suishouji_import',
      fromLiabilitySheet: sheetName === '负债变更',
    });
  });

  return rows;
}

function parseClearFlowSheet(ws: ExcelJS.Worksheet): ParsedImportRow[] {
  const rows: ParsedImportRow[] = [];
  let headerMap: Map<string, number> | null = null;
  let maxCol = 0;

  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (!headerMap) {
      const candidate = buildHeaderIndex(row);
      if (candidate.size > 0) {
        headerMap = candidate;
        maxCol = Math.max(...candidate.values(), row.cellCount);
      }
      return;
    }

    if (isRowEmpty(row, maxCol)) {
      return;
    }

    const getRaw = (colName: string): unknown => {
      const idx = headerMap?.get(colName);
      return idx ? row.getCell(idx).value : null;
    };
    const getStr = (...colNames: string[]): string => {
      for (const name of colNames) {
        const idx = headerMap?.get(name);
        if (idx) {
          const val = cellToTrimmedString(row.getCell(idx).value);
          if (val) {
            return val;
          }
        }
      }
      return '';
    };

    const type = mapChineseTxType(getStr('交易类型'), CLEARFLOW_EXPORT_SHEET_NAME, rowNumber);
    const occurredAt = parseExcelDate(getRaw('日期'), CLEARFLOW_EXPORT_SHEET_NAME, rowNumber);
    const amountCents = parseExcelAmountCents(getRaw('金额'), CLEARFLOW_EXPORT_SHEET_NAME, rowNumber);
    const currency = normalizeCurrency(getStr('币种', '账户币种'), 'CNY');
    const sourceAccountName = getStr('转出/来源账户');
    const rawTarget = getStr('转入账户');
    const targetAccountName = type === 'transfer' ? rawTarget || null : null;
    const parentCategoryName = type === 'expense' || type === 'income' ? getStr('一级分类') : '';
    const childCategoryName = type === 'expense' || type === 'income' ? getStr('二级分类') : '';
    const merchant = getStr('商家');
    const note = getStr('备注');
    const member = getStr('成员');
    const source = mapChineseSource(getStr('来源'));

    if (!sourceAccountName) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Missing source account at sheet "${CLEARFLOW_EXPORT_SHEET_NAME}" row ${rowNumber}`,
      );
    }
    if (type === 'transfer' && (!targetAccountName || targetAccountName === sourceAccountName)) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        `Invalid transfer target account at sheet "${CLEARFLOW_EXPORT_SHEET_NAME}" row ${rowNumber}`,
      );
    }

    rows.push({
      sheetName: CLEARFLOW_EXPORT_SHEET_NAME,
      rowIndex: rowNumber,
      type,
      occurredAt,
      amountCents,
      currency,
      sourceAccountName,
      targetAccountName,
      parentCategoryName,
      childCategoryName,
      merchant,
      note,
      member,
      source,
      fromLiabilitySheet: type === 'liability_adjustment',
    });
  });

  return rows;
}

export class SuishoujiImporter {
  private readonly uow: StorageUnitOfWork;
  private readonly idGen: IdGenerator;
  private readonly clock: Clock;

  constructor(uow: StorageUnitOfWork, deps?: SuishoujiImporterDeps) {
    this.uow = uow;
    this.idGen = deps?.idGenerator ?? new UuidGenerator();
    this.clock = deps?.clock ?? new SystemClock();
  }

  async importBuffer(
    input: Buffer | Uint8Array,
    options?: SuishoujiImportOptions,
  ): Promise<ImportSummary> {
    const skipDuplicates = options?.skipDuplicates ?? true;
    const workbook = new ExcelJS.Workbook();
    const buf = toNodeBuffer(input);

    try {
      await workbook.xlsx.load(buf as unknown as ExcelJS.Buffer);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ClearFlowError('VALIDATION_ERROR', `Failed to parse XLSX file: ${msg}`);
    }

    const sheetsByName = new Map<string, ExcelJS.Worksheet>();
    for (const ws of workbook.worksheets) {
      sheetsByName.set(ws.name.trim(), ws);
    }

    const hasSuishoujiSheets = SUISHOUJI_SHEET_NAMES.some((name) => sheetsByName.has(name));
    const hasClearFlowSheet = sheetsByName.has(CLEARFLOW_EXPORT_SHEET_NAME);

    if (!hasSuishoujiSheets && !hasClearFlowSheet) {
      throw new ClearFlowError(
        'VALIDATION_ERROR',
        'Unsupported workbook format: expected Suishouji sheets (支出/收入/转账/余额变更/负债变更) or ClearFlow 流水明细 sheet',
      );
    }

    const parsedRows: ParsedImportRow[] = [];
    if (hasSuishoujiSheets) {
      for (const sheetName of SUISHOUJI_SHEET_NAMES) {
        const ws = sheetsByName.get(sheetName);
        if (ws) {
          parsedRows.push(...parseSuishoujiSheet(ws, sheetName));
        }
      }
    } else {
      const ws = sheetsByName.get(CLEARFLOW_EXPORT_SHEET_NAME)!;
      parsedRows.push(...parseClearFlowSheet(ws));
    }

    const accountCurrencyCounts = new Map<string, Map<CurrencyCode, number>>();
    const liabilityAccountNames = new Set<string>();

    const recordAccountUsage = (accountName: string, currency: CurrencyCode, isLiability: boolean): void => {
      let curMap = accountCurrencyCounts.get(accountName);
      if (!curMap) {
        curMap = new Map<CurrencyCode, number>();
        accountCurrencyCounts.set(accountName, curMap);
      }
      curMap.set(currency, (curMap.get(currency) ?? 0) + 1);
      if (isLiability) {
        liabilityAccountNames.add(accountName);
      }
    };

    for (const row of parsedRows) {
      recordAccountUsage(row.sourceAccountName, row.currency, row.fromLiabilitySheet);
      if (row.targetAccountName) {
        recordAccountUsage(row.targetAccountName, row.currency, false);
      }
    }

    const summary = createEmptyImportSummary();

    return this.uow.runInTransaction((stores) => {
      const now = this.clock.nowIso();

      const accountByName = new Map<string, Account>();
      const accountById = new Map<string, Account>();
      for (const acc of stores.accounts.list({ includeArchived: true })) {
        accountByName.set(acc.name.trim(), acc);
        accountById.set(acc.id, acc);
      }

      const ensureAccount = (name: string): Account => {
        const trimmed = name.trim();
        const existing = accountByName.get(trimmed);
        if (existing) {
          return existing;
        }
        const kind = inferAccountKind(trimmed, liabilityAccountNames.has(trimmed));
        const created = stores.accounts.create({
          id: this.idGen.nextId(),
          name: trimmed,
          kind,
          accountGroup: deriveAccountGroup(kind),
          currency: pickPrimaryCurrency(accountCurrencyCounts.get(trimmed)),
          initialBalanceCents: 0,
          archived: false,
          createdAt: now,
          updatedAt: now,
        });
        accountByName.set(trimmed, created);
        accountById.set(created.id, created);
        return created;
      };

      const categoryById = new Map<string, Category>();
      const rootCategoryMap = new Map<string, Category>();
      const childCategoryMap = new Map<string, Category>();

      const indexCategory = (cat: Category): void => {
        categoryById.set(cat.id, cat);
        const normName = cat.name.trim().toLowerCase();
        if (cat.parentId === null) {
          rootCategoryMap.set(`${cat.type}::${normName}`, cat);
        } else {
          childCategoryMap.set(`${cat.type}::${cat.parentId}::${normName}`, cat);
        }
      };

      for (const cat of stores.categories.list({ includeArchived: true })) {
        indexCategory(cat);
      }

      const ensureCategory = (
        type: CategoryType,
        parentName: string,
        childName: string,
      ): string | null => {
        const pName = parentName.trim();
        const cName = childName.trim();
        if (!pName && !cName) {
          return null;
        }

        const effectiveParentName = pName || (type === 'expense' ? '其他杂项' : '其他收入');
        const rootKey = `${type}::${effectiveParentName.toLowerCase()}`;
        let parent = rootCategoryMap.get(rootKey);
        if (!parent) {
          parent =
            stores.categories.findByParentAndName(null, effectiveParentName, type) ??
            stores.categories.create({
              id: this.idGen.nextId(),
              parentId: null,
              name: effectiveParentName,
              type,
              source: 'suishouji_default',
              archived: false,
              createdAt: now,
            });
          indexCategory(parent);
        }

        if (!cName) {
          return parent.id;
        }

        const childKey = `${type}::${parent.id}::${cName.toLowerCase()}`;
        let child = childCategoryMap.get(childKey);
        if (!child) {
          child =
            stores.categories.findByParentAndName(parent.id, cName, type) ??
            stores.categories.create({
              id: this.idGen.nextId(),
              parentId: parent.id,
              name: cName,
              type,
              source: 'suishouji_default',
              archived: false,
              createdAt: now,
            });
          indexCategory(child);
        }
        return child.id;
      };

      // Pre-create all referenced accounts so even if all rows are skipped or used, accounts are consistent;
      // actually create accounts lazily for imported rows or before validation.
      // Wait: if all rows are duplicates and skipped, should accounts be created?
      // If a file was already imported, those accounts already exist. Creating on demand per non-skipped row avoids side effects when 0 rows import.
      for (const row of parsedRows) {
        const externalHash = computeExternalHash(row);
        if (skipDuplicates && stores.transactions.hasExternalHash(externalHash)) {
          summary.skippedCount += 1;
          continue;
        }

        const sourceAccount = ensureAccount(row.sourceAccountName);
        const targetAccount = row.targetAccountName ? ensureAccount(row.targetAccountName) : null;

        let categoryId: string | null = null;
        if (row.type === 'expense' || row.type === 'income') {
          categoryId = ensureCategory(row.type, row.parentCategoryName, row.childCategoryName);
        }

        const transferKind =
          row.type === 'transfer' && targetAccount
            ? targetAccount.accountGroup === 'liability'
              ? 'repayment'
              : 'standard'
            : null;

        const candidate: Transaction = {
          id: this.idGen.nextId(),
          type: row.type,
          transferKind,
          status: 'posted',
          occurredAt: row.occurredAt,
          amountCents: row.amountCents,
          currency: row.currency,
          sourceAccountId: sourceAccount.id,
          targetAccountId: targetAccount?.id ?? null,
          categoryId,
          merchant: row.merchant,
          note: row.note,
          member: row.member,
          source: row.source,
          externalHash,
          createdAt: now,
          updatedAt: now,
        };

        const validated = validateTransactionState(candidate, {
          getAccount: (id) => accountById.get(id) ?? stores.accounts.getById(id),
          getCategory: (id) => categoryById.get(id) ?? stores.categories.getById(id),
        });

        stores.transactions.create(validated);

        summary.totalImported += 1;
        const typeBucket = summary.byType[validated.type];
        typeBucket.count += 1;
        typeBucket.sumCents += validated.amountCents;
        const curBucket = typeBucket.byCurrency[validated.currency] ?? { count: 0, sumCents: 0 };
        curBucket.count += 1;
        curBucket.sumCents += validated.amountCents;
        typeBucket.byCurrency[validated.currency] = curBucket;
      }

      return summary;
    });
  }
}

export async function importSuishoujiXlsx(
  uow: StorageUnitOfWork,
  input: Buffer | Uint8Array,
  options?: SuishoujiImportOptions & SuishoujiImporterDeps,
): Promise<ImportSummary> {
  const importer = new SuishoujiImporter(uow, {
    idGenerator: options?.idGenerator,
    clock: options?.clock,
  });
  return importer.importBuffer(input, { skipDuplicates: options?.skipDuplicates });
}
