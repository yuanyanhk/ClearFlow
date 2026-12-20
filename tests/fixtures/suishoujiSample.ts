import ExcelJS from 'exceljs';
import type { CurrencyCode, TransactionType } from '../../src/core/types.ts';

export interface SuishoujiExpectedTypeSummary {
  count: number;
  sumCents: number;
  byCurrency: Record<CurrencyCode, { count: number; sumCents: number }>;
}

export interface SuishoujiSampleRowSpec {
  sheet: '支出' | '收入' | '转账' | '余额变更' | '负债变更';
  type: TransactionType;
  occurredAt: string;
  parentCategory: string;
  childCategory: string;
  sourceAccount: string;
  targetAccount: string;
  currency: CurrencyCode;
  amount: number;
  amountCents: number;
  member: string;
  merchant: string;
  note: string;
}

export const SUISHOUJI_SAMPLE_ROWS: readonly SuishoujiSampleRowSpec[] = [
  // 支出 (5 rows: CNY + HKD, trailing whitespace on 二级分类, IEEE-754 floats)
  {
    sheet: '支出',
    type: 'expense',
    occurredAt: '2026-01-05 08:30:00',
    parentCategory: '食品酒水',
    childCategory: '水果零食  ',
    sourceAccount: '测试电子钱包',
    targetAccount: '',
    currency: 'CNY',
    amount: 19.899999999999999,
    amountCents: 1990,
    member: '成员A',
    merchant: '测试生鲜超市',
    note: '合成测试苹果零食',
  },
  {
    sheet: '支出',
    type: 'expense',
    occurredAt: '2026-01-06 12:15:30',
    parentCategory: '食品酒水',
    childCategory: '早午晚餐  ',
    sourceAccount: '测试信用卡',
    targetAccount: '',
    currency: 'CNY',
    amount: 1307.6600000000001,
    amountCents: 130766,
    member: '成员A',
    merchant: '合成餐厅',
    note: '团队聚餐测试',
  },
  {
    sheet: '支出',
    type: 'expense',
    occurredAt: '2026-01-07 18:45:00',
    parentCategory: '行车交通',
    childCategory: '公共交通  ',
    sourceAccount: '港币储蓄卡',
    targetAccount: '',
    currency: 'HKD',
    amount: 42.5,
    amountCents: 4250,
    member: '',
    merchant: '合成地铁',
    note: '港币通勤测试',
  },
  {
    sheet: '支出',
    type: 'expense',
    occurredAt: '2026-01-08 20:00:00',
    parentCategory: '休闲娱乐',
    childCategory: '网上购物  ',
    sourceAccount: '测试信用卡',
    targetAccount: '',
    currency: 'CNY',
    amount: 19.9,
    amountCents: 1990,
    member: '',
    merchant: '合成电商',
    note: '常规日用品',
  },
  {
    sheet: '支出',
    type: 'expense',
    occurredAt: '2026-01-09 09:10:00',
    parentCategory: '居家物业',
    childCategory: '日常用品  ',
    sourceAccount: '港币储蓄卡',
    targetAccount: '',
    currency: 'HKD',
    amount: 120.05,
    amountCents: 12005,
    member: '',
    merchant: '测试便利店',
    note: '港币日用品',
  },

  // 收入 (3 rows: CNY + HKD, trailing whitespace on 二级分类)
  {
    sheet: '收入',
    type: 'income',
    occurredAt: '2026-01-10 10:00:00',
    parentCategory: '职业收入',
    childCategory: '工资收入  ',
    sourceAccount: '测试借记卡',
    targetAccount: '',
    currency: 'CNY',
    amount: 15000.0,
    amountCents: 1500000,
    member: '成员A',
    merchant: '合成科技有限公司',
    note: '一月模拟薪资',
  },
  {
    sheet: '收入',
    type: 'income',
    occurredAt: '2026-01-11 14:20:00',
    parentCategory: '投资收入',
    childCategory: '回赠  ',
    sourceAccount: '测试电子钱包',
    targetAccount: '',
    currency: 'CNY',
    amount: 38.88,
    amountCents: 3888,
    member: '',
    merchant: '合成返现',
    note: '活动返现',
  },
  {
    sheet: '收入',
    type: 'income',
    occurredAt: '2026-01-12 16:00:00',
    parentCategory: '职业收入',
    childCategory: '利息收入  ',
    sourceAccount: '港币储蓄卡',
    targetAccount: '',
    currency: 'HKD',
    amount: 250.75,
    amountCents: 25075,
    member: '',
    merchant: '合成银行',
    note: '港币利息',
  },

  // 转账 (2 rows: 1 standard asset->asset, 1 repayment asset->liability; empty categories)
  {
    sheet: '转账',
    type: 'transfer',
    occurredAt: '2026-01-13 11:00:00',
    parentCategory: '',
    childCategory: '',
    sourceAccount: '测试借记卡',
    targetAccount: '测试电子钱包',
    currency: 'CNY',
    amount: 500.0,
    amountCents: 50000,
    member: '',
    merchant: '',
    note: '借记卡充值电子钱包',
  },
  {
    sheet: '转账',
    type: 'transfer',
    occurredAt: '2026-01-14 15:30:00',
    parentCategory: '',
    childCategory: '',
    sourceAccount: '测试借记卡',
    targetAccount: '测试信用卡',
    currency: 'CNY',
    amount: 1327.56,
    amountCents: 132756,
    member: '',
    merchant: '',
    note: '信用卡账单还款',
  },

  // 余额变更 (2 rows: 1 positive, 1 negative; empty categories & targetAccount)
  {
    sheet: '余额变更',
    type: 'balance_adjustment',
    occurredAt: '2026-01-15 09:00:00',
    parentCategory: '',
    childCategory: '',
    sourceAccount: '测试借记卡',
    targetAccount: '',
    currency: 'CNY',
    amount: 2000.0,
    amountCents: 200000,
    member: '',
    merchant: '',
    note: '期初余额正向校准',
  },
  {
    sheet: '余额变更',
    type: 'balance_adjustment',
    occurredAt: '2026-01-16 09:00:00',
    parentCategory: '',
    childCategory: '',
    sourceAccount: '港币储蓄卡',
    targetAccount: '',
    currency: 'HKD',
    amount: -15.5,
    amountCents: -1550,
    member: '',
    merchant: '',
    note: '港币账户负向校准',
  },

  // 负债变更 (2 rows: 1 positive, 1 negative; empty categories & targetAccount)
  {
    sheet: '负债变更',
    type: 'liability_adjustment',
    occurredAt: '2026-01-17 10:00:00',
    parentCategory: '',
    childCategory: '',
    sourceAccount: '测试房贷账户',
    targetAccount: '',
    currency: 'CNY',
    amount: 3000.0,
    amountCents: 300000,
    member: '',
    merchant: '',
    note: '新增负债记录',
  },
  {
    sheet: '负债变更',
    type: 'liability_adjustment',
    occurredAt: '2026-01-18 10:00:00',
    parentCategory: '',
    childCategory: '',
    sourceAccount: '测试房贷账户',
    targetAccount: '',
    currency: 'CNY',
    amount: -450.25,
    amountCents: -45025,
    member: '',
    merchant: '',
    note: '负债减免调整',
  },
];

function buildExpectedSummary(): {
  totalImported: number;
  byType: Record<TransactionType, SuishoujiExpectedTypeSummary>;
} {
  const byType: Record<TransactionType, SuishoujiExpectedTypeSummary> = {
    expense: { count: 0, sumCents: 0, byCurrency: {} },
    income: { count: 0, sumCents: 0, byCurrency: {} },
    transfer: { count: 0, sumCents: 0, byCurrency: {} },
    balance_adjustment: { count: 0, sumCents: 0, byCurrency: {} },
    liability_adjustment: { count: 0, sumCents: 0, byCurrency: {} },
  };

  for (const row of SUISHOUJI_SAMPLE_ROWS) {
    const bucket = byType[row.type];
    bucket.count += 1;
    bucket.sumCents += row.amountCents;
    const curBucket = bucket.byCurrency[row.currency] ?? { count: 0, sumCents: 0 };
    curBucket.count += 1;
    curBucket.sumCents += row.amountCents;
    bucket.byCurrency[row.currency] = curBucket;
  }

  return {
    totalImported: SUISHOUJI_SAMPLE_ROWS.length,
    byType,
  };
}

export const SUISHOUJI_SAMPLE_EXPECTED = buildExpectedSummary();

export async function buildSuishoujiSampleBuffer(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();

  const sheetDefs: Array<{
    name: SuishoujiSampleRowSpec['sheet'];
    headers: string[];
  }> = [
    {
      name: '支出',
      headers: [
        '交易类型',
        '日期',
        '一级分类',
        '二级分类',
        '支出账户',
        '账户币种',
        '金额',
        '成员',
        '商家',
        '项目分类',
        '项目',
        '记账人',
        '备注',
      ],
    },
    {
      name: '收入',
      headers: [
        '交易类型',
        '日期',
        '一级分类',
        '二级分类',
        '收入账户',
        '账户币种',
        '金额',
        '成员',
        '商家',
        '项目分类',
        '项目',
        '记账人',
        '备注',
      ],
    },
    {
      name: '转账',
      headers: [
        '交易类型',
        '日期',
        '一级分类',
        '二级分类',
        '转出账户',
        '转入账户',
        '账户币种',
        '金额',
        '成员',
        '商家',
        '项目分类',
        '项目',
        '记账人',
        '备注',
      ],
    },
    {
      name: '余额变更',
      headers: [
        '交易类型',
        '日期',
        '一级分类',
        '二级分类',
        '账户1',
        '账户2',
        '账户币种',
        '金额',
        '成员',
        '商家',
        '项目分类',
        '项目',
        '记账人',
        '备注',
      ],
    },
    {
      name: '负债变更',
      headers: [
        '交易类型',
        '日期',
        '一级分类',
        '二级分类',
        '账户1',
        '账户2',
        '账户币种',
        '金额',
        '成员',
        '商家',
        '项目分类',
        '项目',
        '记账人',
        '备注',
      ],
    },
  ];

  for (const def of sheetDefs) {
    const ws = workbook.addWorksheet(def.name);
    ws.addRow(def.headers);

    const rows = SUISHOUJI_SAMPLE_ROWS.filter((r) => r.sheet === def.name);
    for (const row of rows) {
      if (def.name === '支出' || def.name === '收入') {
        ws.addRow([
          def.name,
          row.occurredAt,
          row.parentCategory,
          row.childCategory,
          row.sourceAccount,
          row.currency,
          row.amount,
          row.member,
          row.merchant,
          '',
          '',
          '测试员',
          row.note,
        ]);
      } else {
        ws.addRow([
          def.name,
          row.occurredAt,
          row.parentCategory,
          row.childCategory,
          row.sourceAccount,
          row.targetAccount,
          row.currency,
          row.amount,
          row.member,
          row.merchant,
          '',
          '',
          '测试员',
          row.note,
        ]);
      }
    }
  }

  const raw = await workbook.xlsx.writeBuffer();
  return Buffer.from(raw);
}
