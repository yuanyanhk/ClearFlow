import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeTimeRangeDates,
  detectTimeRangePreset,
  formatTimeRangeCaption,
} from '../../src/web/dateRange.ts';

describe('dateRange presets', () => {
  it('computes calendar and rolling ranges accurately', () => {
    const ref = new Date(2026, 11, 20); // 2026-12-20

    assert.deepEqual(computeTimeRangeDates('all', ref), {
      startDate: '',
      endDate: '',
    });
    assert.deepEqual(computeTimeRangeDates('this_month', ref), {
      startDate: '2026-12-01',
      endDate: '2026-12-31',
    });
    assert.deepEqual(computeTimeRangeDates('last_month', ref), {
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    assert.deepEqual(computeTimeRangeDates('last_3_months', ref), {
      startDate: '2026-09-20',
      endDate: '2026-12-20',
    });
    assert.deepEqual(computeTimeRangeDates('last_6_months', ref), {
      startDate: '2026-06-20',
      endDate: '2026-12-20',
    });
    assert.deepEqual(computeTimeRangeDates('this_year', ref), {
      startDate: '2026-01-01',
      endDate: '2026-12-31',
    });
    assert.deepEqual(computeTimeRangeDates('last_year', ref), {
      startDate: '2025-01-01',
      endDate: '2025-12-31',
    });
  });

  it('clamps month-end dates and crosses year boundaries cleanly', () => {
    // May 31, 2026 -> -3 months clamps to Feb 28, 2026 (non-leap year)
    const may31 = new Date(2026, 4, 31);
    assert.deepEqual(computeTimeRangeDates('last_3_months', may31), {
      startDate: '2026-02-28',
      endDate: '2026-05-31',
    });

    // May 31, 2024 -> -3 months clamps to Feb 29, 2024 (leap year)
    const may31Leap = new Date(2024, 4, 31);
    assert.deepEqual(computeTimeRangeDates('last_3_months', may31Leap), {
      startDate: '2024-02-29',
      endDate: '2024-05-31',
    });

    // Jan 15, 2026 -> last_month crosses into Dec 2025
    const jan15 = new Date(2026, 0, 15);
    assert.deepEqual(computeTimeRangeDates('last_month', jan15), {
      startDate: '2025-12-01',
      endDate: '2025-12-31',
    });
    assert.deepEqual(computeTimeRangeDates('last_3_months', jan15), {
      startDate: '2025-10-15',
      endDate: '2026-01-15',
    });
  });

  it('detects active preset and formats human-readable captions', () => {
    const ref = new Date(2026, 11, 20);
    assert.equal(detectTimeRangePreset('', '', ref), 'all');
    assert.equal(detectTimeRangePreset('2026-12-01', '2026-12-31', ref), 'this_month');
    assert.equal(detectTimeRangePreset('2026-09-20', '2026-12-20', ref), 'last_3_months');
    assert.equal(detectTimeRangePreset('2026-01-01', '2026-12-31', ref), 'this_year');
    assert.equal(detectTimeRangePreset('2026-02-01', '2026-02-15', ref), 'custom');

    assert.equal(formatTimeRangeCaption('all', '', ''), '全部历史记录');
    assert.equal(
      formatTimeRangeCaption('this_month', '2026-12-01', '2026-12-31'),
      '当月（2026-12-01 ~ 2026-12-31）',
    );
    assert.equal(formatTimeRangeCaption('custom', '2026-03-01', ''), '2026-03-01 起至今');
  });
});
