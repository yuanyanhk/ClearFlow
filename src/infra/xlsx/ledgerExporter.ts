import ExcelJS from 'exceljs';
import { formatCentsToDecimal } from '../../core/money.ts';
import type { StorageUnitOfWork } from '../../core/ports.ts';
import type {
  Account,
  Category,
  Transaction,
  TransactionFilter,
  TransactionSource,
  TransactionType,
} from '../../core/types.ts';

export const EXPORT_SHEET_NAME = '流水明细';

export const EXPORT_HEADERS: readonly string[] = [
  'ID',
  '交易类型',
  '日期',
  '一级分类',
  '二级分类',
  '转出/来源账户',
  '转入账户',
  '币种',
  '金额',
  '商家',
  '备注',
  '来源',
];

function formatTransactionTypeLabel(type: TransactionType): string {
  switch (type) {
    case 'expense':
      return '支出';
    case 'income':
      return '收入';
    case 'transfer':
      return '转账';
    case 'balance_adjustment':
      return '余额变更';
    case 'liability_adjustment':
      return '负债变更';
  }
}

function formatTransactionSourceLabel(source: TransactionSource): string {
  switch (source) {
    case 'manual':
      return '手动';
    case 'suishouji_import':
      return '随手记导入';
    case 'ai_screenshot':
      return 'AI识图';
  }
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function buildExportRows(
  uow: StorageUnitOfWork,
  filter?: TransactionFilter,
): string[][] {
  const effectiveFilter: TransactionFilter = filter
    ? {
        startDate: filter.startDate,
        endDate: filter.endDate,
        type: filter.type,
        accountId: filter.accountId,
        categoryId: filter.categoryId,
        currency: filter.currency,
        search: filter.search,
        // Explicitly omit limit and offset so all matching rows are exported
      }
    : {};

  const { items } = uow.transactions.list(effectiveFilter);
  const accounts = uow.accounts.list({ includeArchived: true });
  const categories = uow.categories.list({ includeArchived: true });

  const accountById = new Map<string, Account>(accounts.map((a) => [a.id, a]));
  const categoryById = new Map<string, Category>(categories.map((c) => [c.id, c]));

  return items.map((tx: Transaction) => {
    let parentCategoryName = '';
    let childCategoryName = '';

    if (tx.categoryId) {
      const cat = categoryById.get(tx.categoryId);
      if (cat) {
        if (cat.parentId === null) {
          parentCategoryName = cat.name;
        } else {
          const parent = categoryById.get(cat.parentId);
          parentCategoryName = parent?.name ?? '';
          childCategoryName = cat.name;
        }
      }
    }

    const sourceAccountName = accountById.get(tx.sourceAccountId)?.name ?? tx.sourceAccountId;
    const targetAccountName = tx.targetAccountId
      ? (accountById.get(tx.targetAccountId)?.name ?? tx.targetAccountId)
      : '';

    return [
      tx.id,
      formatTransactionTypeLabel(tx.type),
      tx.occurredAt,
      parentCategoryName,
      childCategoryName,
      sourceAccountName,
      targetAccountName,
      tx.currency,
      formatCentsToDecimal(tx.amountCents),
      tx.merchant,
      tx.note,
      formatTransactionSourceLabel(tx.source),
    ];
  });
}

export class LedgerExporter {
  private readonly uow: StorageUnitOfWork;

  constructor(uow: StorageUnitOfWork) {
    this.uow = uow;
  }

  async exportXlsx(filter?: TransactionFilter): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(EXPORT_SHEET_NAME);

    sheet.addRow([...EXPORT_HEADERS]);
    const rows = buildExportRows(this.uow, filter);
    for (const row of rows) {
      sheet.addRow(row);
    }

    const raw = await workbook.xlsx.writeBuffer();
    return Buffer.from(raw as ArrayBuffer);
  }

  exportCsv(filter?: TransactionFilter): string {
    const rows = buildExportRows(this.uow, filter);
    const lines = [
      EXPORT_HEADERS.map((cell) => escapeCsvCell(cell)).join(','),
      ...rows.map((row) => row.map((cell) => escapeCsvCell(cell)).join(',')),
    ];
    return `\uFEFF${lines.join('\r\n')}`;
  }

  exportCsvBuffer(filter?: TransactionFilter): Buffer {
    return Buffer.from(this.exportCsv(filter), 'utf8');
  }
}

export async function exportLedgerToXlsx(
  uow: StorageUnitOfWork,
  filter?: TransactionFilter,
): Promise<Buffer> {
  return new LedgerExporter(uow).exportXlsx(filter);
}

export function exportLedgerToCsv(
  uow: StorageUnitOfWork,
  filter?: TransactionFilter,
): string {
  return new LedgerExporter(uow).exportCsv(filter);
}
