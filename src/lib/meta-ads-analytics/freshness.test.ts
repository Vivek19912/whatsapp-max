import { describe, expect, it } from "vitest";

import {
  evaluateScopeFreshness,
  freshnessTodayKey,
  scopeIncludesToday,
  scopeOverlapsRecent,
} from "@/lib/meta-ads-analytics/freshness";

const NOW = Date.parse("2026-12-16T09:00:00Z");
const TODAY = "2026-12-16"; // account-local today in the test Denne

describe("freshness", () => {
  it("treats an uncovered scope as missing (needs sync)", () => {
    expect(
      evaluateScopeFreshness({ covered: false, from: "2026-12-10", to: "2026-12-16", todayKey: TODAY, newestFetchMs: NOW, nowMs: NOW }).needsSync,
    ).toBe(true);
  });

  it("treats a freshly synced today as fresh", () => {
    const r = evaluateScopeFreshness({
      covered: true, from: TODAY, to: TODAY, todayKey: TODAY,
      newestFetchMs: NOW - 10 * 60_000, nowMs: NOW,
    });
    expect(r).toMatchObject({ fresh: true, needsSync: false, reason: "fresh" });
  });

  it("treats a covered-but-old today as stale (zero does not block re-sync)", () => {
    const r = evaluateScopeFreshness({
      covered: true, from: TODAY, to: TODAY, todayKey: TODAY,
      newestFetchMs: NOW - 3 * 3_600_000, nowMs: NOW,
    });
    expect(r).toMatchObject({ fresh: false, needsSync: true, reason: "today-stale" });
  });

  it("treats a stale recent window as needing re-sync (attribution delay)", () => {
    const r = evaluateScopeFreshness({
      covered: true, from: "2026-12-13", to: "2026-12-15", todayKey: TODAY,
      newestFetchMs: NOW - 12 * 3_600_000, nowMs: NOW,
    });
    expect(r).toMatchObject({ fresh: false, reason: "recent-stale" });
  });

  it("treats old covered history as fresh (immutable)", () => {
    const r = evaluateScopeFreshness({
      covered: true, from: "2026-11-01", to: "2026-11-30", todayKey: TODAY,
      newestFetchMs: NOW - 7 * 86_400_000, nowMs: NOW,
    });
    expect(r).toMatchObject({ fresh: true, needsSync: false });
  });

  it("helpers detect today/recent overlap", () => {
    expect(scopeIncludesToday("2026-12-16", "2026-12-16", TODAY)).toBe(true);
    expect(scopeIncludesToday("2026-12-10", "2026-12-15", TODAY)).toBe(false);
    expect(scopeOverlapsRecent("2026-12-13", "2026-12-15", TODAY)).toBe(true);
    expect(scopeOverlapsRecent("2026-11-01", "2026-11-30", TODAY)).toBe(false);
    expect(freshnessTodayKey("Asia/Kolkata", NOW)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
