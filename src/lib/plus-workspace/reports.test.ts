import { describe, expect, it } from 'vitest';

import { connectionRate, plusReportsWindow, resolvePlusReportsTimeZone } from './reports';

const NOW = Date.parse('2026-12-13T12:00:00Z');

describe('plus reports ranges', () => {
  it('today covers midnight to now', () => {
    const w = plusReportsWindow('today', NOW, 'Asia/Kolkata');
    expect(w.singleDay).toBe(true);
    expect(Date.parse(w.toISO)).toBe(NOW);
    expect(Date.parse(w.fromISO)).toBeLessThan(NOW);
  });
  it('last7 excludes today (completed days)', () => {
    const w = plusReportsWindow('last7', NOW, 'Asia/Kolkata');
    expect(w.days).toBe(7);
    expect(w.singleDay).toBe(false);
    // to == today midnight IST
    expect(w.toISO).toBe(new Date(Date.parse('2026-12-13T00:00:00+05:30')).toISOString());
    expect(w.fromISO).toBe(new Date(Date.parse('2026-12-06T00:00:00+05:30')).toISOString());
  });
  it('last30 excludes today', () => {
    const w = plusReportsWindow('last30', NOW, 'Asia/Kolkata');
    expect(w.days).toBe(30);
    expect(w.fromISO).toBe(new Date(Date.parse('2026-11-13T00:00:00+05:30')).toISOString());
    expect(w.toISO).toBe(new Date(Date.parse('2026-12-13T00:00:00+05:30')).toISOString());
  });
  it('thisMonth includes today', () => {
    const w = plusReportsWindow('thisMonth', NOW, 'Asia/Kolkata');
    expect(w.fromISO).toBe(new Date(Date.parse('2026-12-01T00:00:00+05:30')).toISOString());
    expect(Date.parse(w.toISO)).toBe(NOW);
  });
  it('falls back to Asia/Kolkata on bad tz', () => {
    expect(resolvePlusReportsTimeZone('Nope/Zone')).toBe('Asia/Kolkata');
    expect(resolvePlusReportsTimeZone(null)).toBe('Asia/Kolkata');
  });
  it('connection rate is weighted, zero-safe', () => {
    expect(connectionRate(2, 4)).toBeCloseTo(50);
    expect(connectionRate(0, 0)).toBeNull();
    expect(connectionRate(0, 5)).toBe(0);
  });
});
