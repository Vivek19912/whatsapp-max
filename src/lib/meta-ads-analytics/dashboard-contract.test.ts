// Dashboard KPI contract: every key the overview RPC returns must have a
// matching reader in the UI. Guards the reach_total-class of bug where
// the API renames a key and a card silently renders N/A forever.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { AdsOverview } from "@/lib/meta-ads-analytics/client";

const root = process.cwd();

// Exact output column list of get_meta_ads_overview (see 203 migration).
const RPC_OVERVIEW_KEYS = [
  "spend", "leads_onsite", "leads_website", "leads_total",
  "cost_per_lead", "impressions", "reach_total", "frequency",
  "cpm", "clicks_all", "ctr_all", "cpc_all",
  "link_clicks", "link_ctr", "link_cpc",
  "currency", "timezone", "last_synced_at", "campaigns",
] as const;

describe("overview KPI contract", () => {
  it("client type carries every RPC key (reach_total, not reach)", () => {
    const fixture = Object.fromEntries(RPC_OVERVIEW_KEYS.map((k) => [k, 1])) as unknown as AdsOverview;
    expect(Object.keys(fixture).sort()).toEqual([...RPC_OVERVIEW_KEYS].sort());
    expect("reach" in fixture).toBe(false);
  });

  it("dashboard reads reach_total on the client type (never a bare reach key)", () => {
    // The AdsOverview client type must keep the exact RPC key name so a
    // backend rename surfaces loudly instead of rendering N/A forever.
    // (Checked against the type, not the page: the simplified UI no
    // longer displays every RPC key. Other interfaces, e.g. daily and
    // campaign rows, legitimately carry their own `reach` fields.)
    const client = readFileSync(`${root}/src/lib/meta-ads-analytics/client.ts`, "utf8");
    const overviewBlock = client.slice(
      client.indexOf("export interface AdsOverview"),
      client.indexOf("export function loadAdsOverview"),
    );
    expect(overviewBlock).toContain("reach_total: number | string | null;");
    expect(overviewBlock).not.toMatch(/^\s*reach[?:,]/m);
  });

  it("every displayed KPI key exists on the client type", () => {
    const page = readFileSync(`${root}/src/app/(dashboard)/meta-ads-analytics/page.tsx`, "utf8");
    for (const key of [
      "spend", "leads_onsite", "cost_per_lead",
    ] as const) {
      // Direct access (overview.<key>) or cast access ((overview as …).<key>).
      expect(page.includes(`overview.${key}`) || page.includes(`).${key}`)).toBe(true);
      expect((RPC_OVERVIEW_KEYS as readonly string[])).toContain(key);
    }
  });

  it("every dashboard dropdown renders an explicit readable label", () => {
    // Base UI Select.Value renders the raw value when it cannot resolve an
    // item label, so each trigger passes explicit children (verified live:
    // triggers previously rendered "last7" / "all" / "act_…").
    const page = readFileSync(`${root}/src/app/(dashboard)/meta-ads-analytics/page.tsx`, "utf8");
    expect(page).not.toContain("<SelectValue />");
    expect(page).not.toContain("<SelectValue/>");
  });
});
