import { describe, expect, it } from 'vitest';

import {
  EXPORT_DATE_PRESET_LABELS,
  EXPORT_DATE_PRESETS,
  resolveExportDateRange,
} from './date-presets';

const NOW = new Date('2026-11-28T15:30:00');

describe('resolveExportDateRange (Submission Time only)', () => {
  it('All Time returns null (no filter)', () => {
    expect(resolveExportDateRange('allTime', {}, NOW)).toBeNull();
  });

  it('Today covers local midnight to tomorrow', () => {
    const r = resolveExportDateRange('today', {}, NOW)!;
    expect(r.from).toBe(new Date(2026, 10, 28).toISOString());
    expect(r.to).toBe(new Date(2026, 10, 29).toISOString());
  });

  it('Yesterday covers the prior local day', () => {
    const r = resolveExportDateRange('yesterday', {}, NOW)!;
    expect(r.from).toBe(new Date(2026, 10, 27).toISOString());
    expect(r.to).toBe(new Date(2026, 10, 28).toISOString());
  });

  it('Last 7 / Last 30 are inclusive of today', () => {
    const r7 = resolveExportDateRange('last7', {}, NOW)!;
    expect(r7.from).toBe(new Date(2026, 10, 22).toISOString());
    const r30 = resolveExportDateRange('last30', {}, NOW)!;
    expect(r30.from).toBe(new Date(2026, 9, 30).toISOString());
  });

  it('This Month / Last Month resolve calendar months', () => {
    const thisM = resolveExportDateRange('thisMonth', {}, NOW)!;
    expect(thisM.from).toBe(new Date(2026, 10, 1).toISOString());
    expect(thisM.to).toBe(new Date(2026, 11, 1).toISOString());
    const lastM = resolveExportDateRange('lastMonth', {}, NOW)!;
    expect(lastM.from).toBe(new Date(2026, 9, 1).toISOString());
    expect(lastM.to).toBe(new Date(2026, 10, 1).toISOString());
  });

  it('Custom range is inclusive (to +1 day) with boundaries', () => {
    const r = resolveExportDateRange(
      'custom',
      { from: '2026-11-20', to: '2026-11-21' },
      NOW
    )!;
    expect(r.from).toBe(new Date(2026, 10, 20).toISOString());
    expect(r.to).toBe(new Date(2026, 10, 22).toISOString());
  });

  it('Custom rejects missing/inverted dates', () => {
    expect(() =>
      resolveExportDateRange('custom', { from: null, to: '2026-11-21' }, NOW)
    ).toThrow();
    expect(() =>
      resolveExportDateRange(
        'custom',
        { from: '2026-11-22', to: '2026-11-21' },
        NOW
      )
    ).toThrow();
  });

  it('every preset has a human-readable label, never the raw value', () => {
    expect(EXPORT_DATE_PRESETS).toHaveLength(8);
    expect(EXPORT_DATE_PRESET_LABELS).toEqual({
      allTime: 'All Time',
      today: 'Today',
      yesterday: 'Yesterday',
      last7: 'Last 7 Days',
      last30: 'Last 30 Days',
      thisMonth: 'This Month',
      lastMonth: 'Last Month',
      custom: 'Custom Date Range',
    });
    for (const p of EXPORT_DATE_PRESETS) {
      expect(EXPORT_DATE_PRESET_LABELS[p]).not.toBe(p);
    }
  });

  it('month boundaries handle year transitions', () => {
    const jan = new Date('2026-01-15T12:00:00');
    const thisM = resolveExportDateRange('thisMonth', {}, jan)!;
    expect(thisM.from).toBe(new Date(2026, 0, 1).toISOString());
    expect(thisM.to).toBe(new Date(2026, 1, 1).toISOString());
    const lastM = resolveExportDateRange('lastMonth', {}, jan)!;
    expect(lastM.from).toBe(new Date(2025, 11, 1).toISOString());
    expect(lastM.to).toBe(new Date(2026, 0, 1).toISOString());
  });
});
