export type TimeRangePreset =
  | 'all'
  | 'this_month'
  | 'last_month'
  | 'last_3_months'
  | 'last_6_months'
  | 'this_year'
  | 'last_year';

export type ActiveTimeRangeKey = TimeRangePreset | 'custom';

export interface TimeRangeOption {
  key: TimeRangePreset;
  label: string;
}

export interface ComputedDateRange {
  startDate: string;
  endDate: string;
}

export const TIME_RANGE_OPTIONS: readonly TimeRangeOption[] = [
  { key: 'all', label: '全部' },
  { key: 'this_month', label: '当月' },
  { key: 'last_month', label: '上月' },
  { key: 'last_3_months', label: '过去三个月' },
  { key: 'last_6_months', label: '过去半年' },
  { key: 'this_year', label: '今年' },
  { key: 'last_year', label: '去年' },
];

function formatYmd(year: number, monthIndex0: number, day: number): string {
  const yyyy = String(year).padStart(4, '0');
  const mm = String(monthIndex0 + 1).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function daysInMonth(year: number, monthIndex0: number): number {
  return new Date(year, monthIndex0 + 1, 0).getDate();
}

function shiftMonthsClamped(
  year: number,
  monthIndex0: number,
  day: number,
  deltaMonths: number,
): { year: number; monthIndex0: number; day: number } {
  const totalMonths = year * 12 + monthIndex0 + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const clampedDay = Math.min(day, daysInMonth(targetYear, targetMonth));
  return { year: targetYear, monthIndex0: targetMonth, day: clampedDay };
}

export function computeTimeRangeDates(
  preset: TimeRangePreset,
  referenceDate: Date = new Date(),
): ComputedDateRange {
  const year = referenceDate.getFullYear();
  const monthIndex0 = referenceDate.getMonth();
  const day = referenceDate.getDate();

  switch (preset) {
    case 'all':
      return { startDate: '', endDate: '' };

    case 'this_month':
      return {
        startDate: formatYmd(year, monthIndex0, 1),
        endDate: formatYmd(year, monthIndex0, daysInMonth(year, monthIndex0)),
      };

    case 'last_month': {
      const prev = shiftMonthsClamped(year, monthIndex0, 1, -1);
      return {
        startDate: formatYmd(prev.year, prev.monthIndex0, 1),
        endDate: formatYmd(prev.year, prev.monthIndex0, daysInMonth(prev.year, prev.monthIndex0)),
      };
    }

    case 'last_3_months': {
      const start = shiftMonthsClamped(year, monthIndex0, day, -3);
      return {
        startDate: formatYmd(start.year, start.monthIndex0, start.day),
        endDate: formatYmd(year, monthIndex0, day),
      };
    }

    case 'last_6_months': {
      const start = shiftMonthsClamped(year, monthIndex0, day, -6);
      return {
        startDate: formatYmd(start.year, start.monthIndex0, start.day),
        endDate: formatYmd(year, monthIndex0, day),
      };
    }

    case 'this_year':
      return {
        startDate: formatYmd(year, 0, 1),
        endDate: formatYmd(year, 11, 31),
      };

    case 'last_year':
      return {
        startDate: formatYmd(year - 1, 0, 1),
        endDate: formatYmd(year - 1, 11, 31),
      };
  }
}

export function detectTimeRangePreset(
  startDate: string,
  endDate: string,
  referenceDate: Date = new Date(),
): ActiveTimeRangeKey {
  const start = startDate.trim();
  const end = endDate.trim();
  if (!start && !end) {
    return 'all';
  }
  for (const option of TIME_RANGE_OPTIONS) {
    if (option.key === 'all') {
      continue;
    }
    const range = computeTimeRangeDates(option.key, referenceDate);
    if (range.startDate === start && range.endDate === end) {
      return option.key;
    }
  }
  return 'custom';
}

export function getTimeRangeLabel(key: ActiveTimeRangeKey): string {
  if (key === 'custom') {
    return '自定义范围';
  }
  return TIME_RANGE_OPTIONS.find((opt) => opt.key === key)?.label ?? '全部';
}

export function formatTimeRangeCaption(
  key: ActiveTimeRangeKey,
  startDate: string,
  endDate: string,
): string {
  const start = startDate.trim();
  const end = endDate.trim();
  if (!start && !end) {
    return '全部历史记录';
  }
  if (start && end) {
    return `${getTimeRangeLabel(key)}（${start} ~ ${end}）`;
  }
  if (start) {
    return `${start} 起至今`;
  }
  return `截至 ${end}`;
}
