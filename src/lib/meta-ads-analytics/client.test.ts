import { describe, expect, it } from "vitest";

import {
  expandDailySeries,
  resolveAdsRange,
  resolveSelectedAccount,
  type AdsAccount,
  type AdsDay,
} from "./client";

const BASE: AdsAccount = {
  id: "1",
  ad_account_id: "act_10001",
  account_name: "Shop",
  currency: "USD",
  timezone: "Asia/Kolkata",
  status: "connected",
  last_error: null,
  last_synced_at: null,
  has_scopes: true,
  is_selected: false,
};

describe("resolveAdsRange maximum", () => {
  it("spans the 37-month retention window through today", () => {
    // 2026-12-15 Asia/Kolkata.
    const nowMs = Date.UTC(2026, 11, 15, 4, 0, 0);
    const r = resolveAdsRange("maximum", "Asia/Kolkata", undefined, undefined, nowMs);
    expect(r).toEqual({ from: "2023-11-15", to: "2026-12-15", label: "Maximum" });
    const days = (Date.parse(`${r.to}T00:00:00Z`) - Date.parse(`${r.from}T00:00:00Z`)) / 86_400_000;
    expect(days).toBeLessThanOrEqual(1200);
  });

  it("includes today (unlike trailing presets)", () => {
    const nowMs = Date.UTC(2026, 11, 15, 4, 0, 0);
    const r = resolveAdsRange("maximum", "UTC", undefined, undefined, nowMs);
    expect(r.to).toBe("2026-12-15");
    expect(r.from < r.to).toBe(true);
  });
});

describe("expandDailySeries", () => {
  const day = (d: string, spend: unknown, leads: unknown): AdsDay => ({
    day: d,
    spend: spend as number | null,
    leads_onsite: leads as number | null,
    cost_per_lead: null,
    impressions: null,
    reach: null,
    frequency: null,
  });
  const fmt = (key: string) => key;

  it("emits every calendar day in the range", () => {
    const pts = expandDailySeries("2026-12-01", "2026-12-07", [], (d) => d.spend, fmt, false);
    expect(pts).toHaveLength(7);
    expect(pts[0]).toEqual({ date: "2026-12-01", value: null });
  });

  it("keeps cached values and leaves missing dates as gaps when uncovered", () => {
    const pts = expandDailySeries(
      "2026-12-08",
      "2026-12-10",
      [day("2026-12-08", 100, 3)],
      (d) => d.spend,
      fmt,
      false,
    );
    expect(pts.map((p) => p.value)).toEqual([100, null, null]);
  });

  it("renders verified zeros only when the scope is covered", () => {
    const rows = [day("2026-12-08", 100, 3)];
    const uncovered = expandDailySeries("2026-12-08", "2026-12-09", rows, (d) => d.spend, fmt, false);
    expect(uncovered.map((p) => p.value)).toEqual([100, null]);
    const covered = expandDailySeries("2026-12-08", "2026-12-09", rows, (d) => d.spend, fmt, true);
    expect(covered.map((p) => p.value)).toEqual([100, 0]);
  });

  it("rejects inverted ranges", () => {
    expect(expandDailySeries("2026-12-10", "2026-12-01", [], (d) => d.spend, fmt, true)).toEqual([]);
  });
});

describe("resolveSelectedAccount", () => {
  it("returns null with no accounts", () => {
    expect(resolveSelectedAccount([])).toBeNull();
  });

  it("prefers the explicitly selected account", () => {
    const a = { ...BASE, ad_account_id: "act_10001", is_selected: false };
    const b = { ...BASE, ad_account_id: "act_10002", is_selected: true };
    expect(resolveSelectedAccount([a, b])?.ad_account_id).toBe("act_10002");
  });

  it("falls back to the single connected account", () => {
    expect(resolveSelectedAccount([BASE])?.ad_account_id).toBe("act_10001");
  });
});
