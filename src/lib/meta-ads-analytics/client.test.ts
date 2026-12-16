import { describe, expect, it } from "vitest";

import {
  buildStackedDaily,
  formatDisplayDate,
  formatLastSynced,
  pickTopCampaigns,
  resolveAdsRange,
  resolveSelectedAccount,
  type AdsAccount,
  type AdsCampaignRow,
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

describe("display date format (DD/MM/YYYY, UI-only)", () => {
  it("rearranges YYYY-MM-DD keys to DD/MM/YYYY without touching the key", () => {
    expect(formatDisplayDate("2026-12-16")).toBe("16/12/2026");
    expect(formatDisplayDate("2026-01-05")).toBe("05/01/2026");
    expect(formatDisplayDate("2023-11-15")).toBe("15/11/2023");
  });

  it("passes invalid keys through unchanged", () => {
    expect(formatDisplayDate("")).toBe("");
    expect(formatDisplayDate("16/12/2026")).toBe("16/12/2026");
    expect(formatDisplayDate("not-a-date")).toBe("not-a-date");
  });

  it("formats Last Synced as DD/MM/YYYY, hh:mm:ss AM/PM in local time", () => {
    // Local-time construction keeps the expectation timezone-independent:
    // whatever zone the runner is in, parts must read back identically.
    const local = new Date(2026, 11, 16, 22, 5, 8);
    expect(formatLastSynced(local.toISOString())).toBe("16/12/2026, 10:05:08 PM");
    const morning = new Date(2026, 0, 5, 9, 7, 3);
    expect(formatLastSynced(morning.toISOString())).toBe("05/01/2026, 09:07:03 AM");
    const midnight = new Date(2026, 11, 16, 0, 0, 0);
    expect(formatLastSynced(midnight.toISOString())).toBe("16/12/2026, 12:00:00 AM");
    const noon = new Date(2026, 11, 16, 12, 0, 0);
    expect(formatLastSynced(noon.toISOString())).toBe("16/12/2026, 12:00:00 PM");
  });

  it("passes invalid timestamps through unchanged", () => {
    expect(formatLastSynced("")).toBe("");
    expect(formatLastSynced("garbage")).toBe("garbage");
  });
});

describe("pickTopCampaigns", () => {
  const row = (id: string, spend: unknown, leads: unknown, name: string | null = null): AdsCampaignRow => ({
    campaign_id: id,
    campaign_name: name ?? id,
    status: "ACTIVE",
    spend: spend as number | null,
    leads_onsite: leads as number | null,
    cost_per_lead: null,
    impressions: null,
    reach: null,
    frequency: null,
    cpm: null,
    link_clicks: null,
    link_ctr: null,
    link_cpc: null,
    total_count: null,
  });

  it("returns top-N by metric, skipping zero-activity campaigns", () => {
    const rows = [
      row("c1", 100, 2),
      row("c2", 0, 0),
      row("c3", 50, 9),
      row("c4", null, null),
    ];
    expect(pickTopCampaigns(rows, "spend", 7).map((c) => c.id)).toEqual(["c1", "c3"]);
    expect(pickTopCampaigns(rows, "leads_onsite", 7).map((c) => c.id)).toEqual(["c3", "c1"]);
  });

  it("orders ties deterministically by id", () => {
    const rows = [row("c9", 10, 1), row("c2", 10, 1)];
    expect(pickTopCampaigns(rows, "spend", 7).map((c) => c.id)).toEqual(["c2", "c9"]);
  });
});

describe("buildStackedDaily", () => {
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
  const base = {
    from: "2026-12-08",
    to: "2026-12-10",
    accountDays: [day("2026-12-08", 100, 3)],
    formatDay: fmt,
    covered: false,
    hasOther: false,
    roundCents: true,
  };

  it("emits every calendar day with per-campaign values", () => {
    const rows = buildStackedDaily({
      ...base,
      perCampaign: { c1: [day("2026-12-08", 60, 2)], c2: [day("2026-12-09", 40, 1)] },
      campaignIds: ["c1", "c2"],
      metric: "spend",
    });
    expect(rows.map((r) => r.date)).toEqual(["2026-12-08", "2026-12-09", "2026-12-10"]);
    expect(rows[0]).toEqual({ date: "2026-12-08", total: 100, values: { c1: 60, c2: null }, other: null });
    expect(rows[1]).toEqual({ date: "2026-12-09", total: null, values: { c1: null, c2: 40 }, other: null });
  });

  it("computes Other only when every input is known", () => {
    const args = {
      ...base,
      perCampaign: { c1: [day("2026-12-08", 60, 2)] },
      campaignIds: ["c1"],
      metric: "spend" as const,
      hasOther: true,
    };
    const uncovered = buildStackedDaily(args);
    expect(uncovered[0].other).toBe(40);
    expect(uncovered[1].other).toBeNull();
    const covered = buildStackedDaily({ ...args, covered: true, accountDays: [day("2026-12-08", 100, 3)] });
    // Day 2: account total verified 0, campaign verified 0 → Other 0.
    expect(covered[1]).toEqual({ date: "2026-12-09", total: 0, values: { c1: 0 }, other: 0 });
  });

  it("never fabricates zeros on uncovered ranges", () => {
    const rows = buildStackedDaily({
      ...base,
      perCampaign: {},
      campaignIds: [],
      metric: "spend",
      hasOther: false,
    });
    expect(rows.map((r) => r.total)).toEqual([100, null, null]);
  });

  it("clamps rounding residue instead of negative slivers", () => {
    const rows = buildStackedDaily({
      ...base,
      accountDays: [day("2026-12-08", 99.99, 3)],
      perCampaign: { c1: [day("2026-12-08", 60, 2)], c2: [day("2026-12-08", 40, 1)] },
      campaignIds: ["c1", "c2"],
      metric: "spend",
      hasOther: true,
    });
    // 99.99 - 100 = -0.01 → clamped to 0.
    expect(rows[0].other).toBe(0);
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
