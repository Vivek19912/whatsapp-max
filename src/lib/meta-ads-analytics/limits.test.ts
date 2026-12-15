import { describe, expect, it } from "vitest";

import {
  META_ADS_FETCH_SLICE_DAYS,
  META_ADS_MAX_LOOKBACK_MONTHS,
  META_ADS_MAX_RANGE_DAYS,
  splitRangeByDays,
  subtractMonths,
} from "./limits";

describe("meta ads limits", () => {
  it("exposes the documented ceilings", () => {
    expect(META_ADS_MAX_LOOKBACK_MONTHS).toBe(37);
    expect(META_ADS_MAX_RANGE_DAYS).toBe(1200);
    expect(META_ADS_FETCH_SLICE_DAYS).toBe(400);
  });

  it("subtracts calendar months with day clamping", () => {
    expect(subtractMonths("2026-12-15", 37)).toBe("2023-11-15");
    expect(subtractMonths("2026-03-31", 1)).toBe("2026-02-28");
    expect(subtractMonths("2024-03-31", 1)).toBe("2024-02-29");
    expect(subtractMonths("2026-01-01", 1)).toBe("2025-12-01");
  });

  it("rejects malformed keys", () => {
    expect(() => subtractMonths("not-a-date", 3)).toThrow();
  });

  it("keeps small ranges in a single slice", () => {
    expect(splitRangeByDays("2026-12-01", "2026-12-13", 400)).toEqual([
      { from: "2026-12-01", to: "2026-12-13" },
    ]);
  });

  it("walks large ranges newest-slice arithmetic in ascending slices", () => {
    const slices = splitRangeByDays("2023-11-15", "2026-12-15", 400);
    expect(slices[0].from).toBe("2023-11-15");
    expect(slices[slices.length - 1].to).toBe("2026-12-15");
    for (const s of slices) {
      const days = (Date.parse(`${s.to}T00:00:00Z`) - Date.parse(`${s.from}T00:00:00Z`)) / 86_400_000 + 1;
      expect(days).toBeLessThanOrEqual(400);
    }
    // Contiguous, no gaps or overlaps.
    for (let i = 1; i < slices.length; i++) {
      const prevEnd = Date.parse(`${slices[i - 1].to}T00:00:00Z`);
      const curStart = Date.parse(`${slices[i].from}T00:00:00Z`);
      expect(curStart - prevEnd).toBe(86_400_000);
    }
  });

  it("rejects bad ranges and slice sizes", () => {
    expect(() => splitRangeByDays("2026-12-13", "2026-12-01", 400)).toThrow();
    expect(() => splitRangeByDays("2026-12-01", "2026-12-13", 0)).toThrow();
  });
});
