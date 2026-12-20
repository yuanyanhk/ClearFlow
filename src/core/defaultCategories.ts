import type { CategoryType } from './types.ts';

export interface DefaultCategoryGroup {
  type: CategoryType;
  parentName: string;
  children: readonly string[];
}

export const SUISHOUJI_DEFAULT_CATEGORIES: readonly DefaultCategoryGroup[] = [
  // Expense (13 parents, 51 children)
  {
    type: 'expense',
    parentName: '食品酒水',
    children: ['水果零食', '早午晚餐', '买菜', '烟酒茶'],
  },
  {
    type: 'expense',
    parentName: '行车交通',
    children: ['油费', '停车费', '公共交通', '保养', '过路过桥', '车险', '车牌'],
  },
  {
    type: 'expense',
    parentName: '休闲娱乐',
    children: ['网上购物', '旅游度假', '休闲玩乐', '网络游戏', '电影剧场', '腐败聚会', '运动健身'],
  },
  {
    type: 'expense',
    parentName: '交流通讯',
    children: ['手机费', '上网费'],
  },
  {
    type: 'expense',
    parentName: '居家物业',
    children: ['日常用品', '水电煤气', '房贷', '物业管理', '维修保养', '差饷地租'],
  },
  {
    type: 'expense',
    parentName: '其他杂项',
    children: ['其他支出', '个人税收', '赔偿罚款', '意外丢失', '烂账损失'],
  },
  {
    type: 'expense',
    parentName: '医疗保健',
    children: ['医疗保险', '治疗费', '药品费', '保健费', '人寿危疾'],
  },
  {
    type: 'expense',
    parentName: '衣服饰品',
    children: ['衣服裤子', '化妆饰品', '鞋帽包包'],
  },
  {
    type: 'expense',
    parentName: '养儿育女',
    children: ['教育', '玩具', '女儿医疗保障', '奶粉尿布'],
  },
  {
    type: 'expense',
    parentName: '人情往来',
    children: ['送礼请客', '孝敬家长', '慈善捐助'],
  },
  {
    type: 'expense',
    parentName: '孝敬父母',
    children: ['购买礼品', '父母医疗保险', '零用钱'],
  },
  {
    type: 'expense',
    parentName: '学习进修',
    children: ['培训进修'],
  },
  {
    type: 'expense',
    parentName: '金融投资',
    children: ['投资支出'],
  },

  // Income (3 parents, 11 children)
  {
    type: 'income',
    parentName: '职业收入',
    children: ['工资收入', '利息收入', '奖金收入', '兼职收入', '投资收入1', '加班收入'],
  },
  {
    type: 'income',
    parentName: '投资收入',
    children: ['回赠', '证券'],
  },
  {
    type: 'income',
    parentName: '其他收入',
    children: ['礼金收入', '意外来钱', '经营所得'],
  },
];
