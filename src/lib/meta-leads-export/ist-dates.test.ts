import { describe, expect, it } from 'vitest';

import {
  EXPORT_TIME_ZONE,
  formatISTForExport,
  toExcelISTWallClock,
} from './ist-dates';

const wallOf = (d: Date) => ({
  y: d.getUTCFullYear(),
  m: d.getUTCMonth() + 1,
  day: d.getUTCDate(),
  h: d.getUTCHours(),
  min: d.getUTCMinutes(),
  s: d.getUTCSeconds(),
});

describe('toExcelISTWallClock — UTC instant to IST wall clock', () => {
  it('uses explicit Asia/Kolkata, never a hardcoded offset', () => {
    expect(EXPORT_TIME_ZONE).toBe('Asia/Kolkata');
  });

  it('05:17 AM UTC displays as 10:47 AM IST (production case)', () => {
    const out = toExcelISTWallClock(new Date('2026-11-27T05:17:29.000Z'))!;
    expect(out).toBeInstanceOf(Date);
    expect(wallOf(out)).toEqual({
      y: 2026,
      m: 11,
      day: 27,
      h: 10,
      min: 47,
      s: 29,
    });
    expect(formatISTForExport(new Date('2026-11-27T05:17:29.000Z'))).toBe(
      '27-11-2026 10:47 AM'
    );
  });

  it('03:16 AM UTC displays as 08:46 AM IST (production case)', () => {
    const out = toExcelISTWallClock(new Date('2026-11-27T03:16:41.000Z'))!;
    expect(wallOf(out)).toEqual({
      y: 2026,
      m: 11,
      day: 27,
      h: 8,
      min: 46,
      s: 41,
    });
    expect(formatISTForExport(new Date('2026-11-27T03:16:41.000Z'))).toBe(
      '27-11-2026 08:46 AM'
    );
  });

  it('handles UTC-midnight date transitions in both directions', () => {
    // 18:30 UTC Nov 27 = midnight Nov 28 IST (date flips forward).
    expect(
      wallOf(toExcelISTWallClock(new Date('2026-11-27T18:30:00.000Z'))!)
    ).toEqual({ y: 2026, m: 11, day: 28, h: 0, min: 0, s: 0 });
    // 00:15 UTC Nov 27 = 05:45 IST Nov 27 (same calendar date).
    expect(
      wallOf(toExcelISTWallClock(new Date('2026-11-27T00:15:00.000Z'))!)
    ).toEqual({ y: 2026, m: 11, day: 27, h: 5, min: 45, s: 0 });
    // Year boundary: 20:00 UTC Dec 31 = 01:30 IST Jan 1.
    expect(
      wallOf(toExcelISTWallClock(new Date('2026-12-31T20:00:00.000Z'))!)
    ).toEqual({ y: 2027, m: 1, day: 1, h: 1, min: 30, s: 0 });
  });

  it('shifts exactly once (no double conversion)', () => {
    const utc = new Date('2026-11-26T21:50:51.000Z');
    const once = toExcelISTWallClock(utc)!;
    // The shifted value's UTC fields equal the Intl IST wall clock.
    const byType = new Map(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(utc)
        .map((p) => [p.type, p.value] as const)
    );
    const pad2 = (s: string) => s.padStart(2, '0');
    const expected = [
      byType.get('year'),
      pad2(byType.get('month') ?? ''),
      pad2(byType.get('day') ?? ''),
      pad2(byType.get('hour') ?? ''),
      pad2(byType.get('minute') ?? ''),
      pad2(byType.get('second') ?? ''),
    ].join('|');
    const actual = [
      String(once.getUTCFullYear()),
      String(once.getUTCMonth() + 1).padStart(2, '0'),
      String(once.getUTCDate()).padStart(2, '0'),
      String(once.getUTCHours()).padStart(2, '0'),
      String(once.getUTCMinutes()).padStart(2, '0'),
      String(once.getUTCSeconds()).padStart(2, '0'),
    ].join('|');
    expect(actual).toBe(expected);
  });

  it('preserves milliseconds and passes through empty/invalid inputs', () => {
    const withMs = toExcelISTWallClock(new Date('2026-11-27T05:17:29.123Z'))!;
    expect(withMs.getUTCMilliseconds()).toBe(123);
    expect(toExcelISTWallClock(null)).toBeNull();
    expect(toExcelISTWallClock(undefined)).toBeUndefined();
    const invalid = new Date('not-a-date');
    expect(toExcelISTWallClock(invalid)).toBe(invalid);
    expect(formatISTForExport(null)).toBe('');
    expect(formatISTForExport(new Date('not-a-date'))).toBe('');
  });
});
