import { describe, expect, it } from "vitest";

import {
  resolveAdsRange,
  resolveSelectedAccount,
  type AdsAccount,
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
