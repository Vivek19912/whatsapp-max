import { describe, expect, it } from "vitest";

import {
  calcCpc,
  calcCpl,
  calcCpm,
  calcRate,
  extractLeadActions,
  formatInt,
  formatPct,
  formatSpend,
  leadMetricLabel,
  parseAdsAmount,
  parseAdsInt,
  pickLeadCount,
} from "@/lib/meta-ads-analytics/insights";
import { accountLocalDay, resolveAdsRange } from "@/lib/meta-ads-analytics/client";
import { backfillRange } from "@/lib/meta-ads-analytics/sync";
import { oauthStatesMatch } from "@/lib/meta-ads-analytics/oauth";

describe("parseAdsAmount / parseAdsInt", () => {
  it("parses Meta decimal strings", () => {
    expect(parseAdsAmount("2889.29")).toBe(2889.29);
    expect(parseAdsAmount("0")).toBe(0);
    expect(parseAdsInt("14542")).toBe(14542);
  });
  it("returns null for missing values (never zero)", () => {
    expect(parseAdsAmount(null)).toBeNull();
    expect(parseAdsAmount(undefined)).toBeNull();
    expect(parseAdsAmount("")).toBeNull();
    expect(parseAdsInt(null)).toBeNull();
  });
  it("rejects non-numeric junk", () => {
    expect(parseAdsAmount("N/A")).toBeNull();
    expect(parseAdsAmount("abc")).toBeNull();
  });
});

describe("extractLeadActions — no double counting", () => {
  const verifiedShape = [
    { action_type: "onsite_conversion.lead_grouped", value: "17" },
    { action_type: "lead", value: "17" },
    { action_type: "link_click", value: "108" },
    { action_type: "offsite_conversion.fb_pixel_lead", value: "0" },
  ];
  it("extracts each type independently", () => {
    const r = extractLeadActions(verifiedShape);
    expect(r.onsite).toBe(17);
    expect(r.website).toBe(0);
    expect(r.aggregate).toBe(17);
    expect(r.all.map((a) => a.type)).toContain("link_click");
  });
  it("handles missing actions as null (not zero)", () => {
    const r = extractLeadActions([]);
    expect(r.onsite).toBeNull();
    expect(r.website).toBeNull();
    expect(r.aggregate).toBeNull();
  });
  it("handles website-only mix without inventing onsite", () => {
    const r = extractLeadActions([
      { action_type: "lead", value: "5" },
      { action_type: "offsite_conversion.fb_pixel_lead", value: "5" },
    ]);
    expect(r.onsite).toBeNull();
    expect(r.website).toBe(5);
    expect(r.aggregate).toBe(5);
  });
});

describe("lead labels and denominators", () => {
  it("defaults to the accurate broader label", () => {
    expect(leadMetricLabel("onsite", false)).toBe("On-Meta Leads");
    expect(leadMetricLabel("website", false)).toBe("Website Leads");
    expect(leadMetricLabel("total", false)).toBe("Total Meta Leads");
  });
  it("uses Instant Form Leads only when verified", () => {
    expect(leadMetricLabel("onsite", true)).toBe("Instant Form Leads");
    expect(leadMetricLabel("total", true)).toBe("Total Meta Leads");
  });
  it("picks the matching denominator without summing aggregates", () => {
    const r = extractLeadActions([
      { action_type: "onsite_conversion.lead_grouped", value: "19" },
      { action_type: "lead", value: "19" },
      { action_type: "offsite_conversion.fb_pixel_lead", value: "0" },
    ]);
    // onsite + aggregate both 19: onsite denominator must be 19, not 38.
    expect(pickLeadCount(r, "onsite")).toBe(19);
    expect(pickLeadCount(r, "total")).toBe(19);
    expect(pickLeadCount(extractLeadActions([]), "onsite")).toBeNull();
  });
});

describe("ratio math", () => {
  it("CPL = spend / matching leads (verified snapshot)", () => {
    expect(calcCpl(2889.29, 19)).toBeCloseTo(152.067895, 4);
    expect(calcCpl(2211.78, 17)).toBeCloseTo(130.104706, 4);
    expect(calcCpl(677.51, 2)).toBeCloseTo(338.755, 3);
  });
  it("returns null on zero denominator (never Infinity)", () => {
    expect(calcCpl(100, 0)).toBeNull();
    expect(calcCpl(100, null)).toBeNull();
    expect(calcRate(5, 0, true)).toBeNull();
    expect(calcCpc(10, 0)).toBeNull();
  });
  it("CPM = spend / impressions * 1000", () => {
    expect(calcCpm(2889.29, 14542)).toBeCloseTo(198.685875, 3);
  });
  it("link CTR/CPC use link clicks, all-CTR uses all clicks", () => {
    expect(calcRate(182, 14542, true)).toBeCloseTo(1.251547, 4);
    expect(calcCpc(2889.29, 182)).toBeCloseTo(15.87522, 3);
    expect(calcRate(268, 14542, true)).toBeCloseTo(1.842938, 4);
  });
});

describe("formatting", () => {
  it("formats INR without hardcoding other currencies", () => {
    expect(formatSpend(2889.29, "INR")).toContain("2,889.29");
    expect(formatSpend(100, "USD")).toContain("100");
    expect(formatSpend(null, "INR")).toBe("N/A");
  });
  it("missing metrics render N/A, confirmed zero renders 0", () => {
    expect(formatInt(null)).toBe("N/A");
    expect(formatInt(0)).toBe("0");
    expect(formatPct(null)).toBe("N/A");
  });
});

describe("date ranges use the selected account timezone", () => {
  const tz = "Asia/Kolkata";
  const now = Date.parse("2026-06-15T12:00:00Z");
  it("last-7d spans 7 completed days back, ending yesterday (Meta parity)", () => {
    const r = resolveAdsRange("last7", tz, undefined, undefined, now);
    expect(r.to).toBe(accountLocalDay(1, tz, now));
    expect(r.from).toBe(accountLocalDay(7, tz, now));
  });
  it("last-14/last-30 also exclude today", () => {
    expect(resolveAdsRange("last14", tz, undefined, undefined, now).to).toBe(accountLocalDay(1, tz, now));
    expect(resolveAdsRange("last14", tz, undefined, undefined, now).from).toBe(accountLocalDay(14, tz, now));
    expect(resolveAdsRange("last30", tz, undefined, undefined, now).to).toBe(accountLocalDay(1, tz, now));
    expect(resolveAdsRange("last30", tz, undefined, undefined, now).from).toBe(accountLocalDay(30, tz, now));
  });
  it("matches Meta's Dec 6-12 window on Dec 13 (IST)", () => {
    const dec13 = Date.parse("2026-12-13T06:30:00Z"); // 12:00 IST
    expect(resolveAdsRange("last7", tz, undefined, undefined, dec13)).toMatchObject({
      from: "2026-12-06", to: "2026-12-12", label: "Last 7 Days",
    });
    expect(resolveAdsRange("last14", tz, undefined, undefined, dec13)).toMatchObject({
      from: "2026-11-29", to: "2026-12-12",
    });
    expect(resolveAdsRange("last30", tz, undefined, undefined, dec13)).toMatchObject({
      from: "2026-11-13", to: "2026-12-12",
    });
  });
  it("today window is a single local day", () => {
    const r = resolveAdsRange("today", tz, undefined, undefined, now);
    expect(r.from).toBe(r.to);
  });
  it("custom range validated, invalid falls back to completed-days last7", () => {
    expect(resolveAdsRange("custom", tz, "2026-06-01", "2026-06-07", now)).toMatchObject({ from: "2026-06-01", to: "2026-06-07" });
    const bad = resolveAdsRange("custom", tz, "oops", "2026-06-07", now);
    expect(bad.from).not.toBe("oops");
    expect(bad.to).toBe(accountLocalDay(1, tz, now));
  });
  it("backfill window is bounded", () => {
    const r = backfillRange(30, tz, now);
    expect(r.from < r.to).toBe(true);
  });
});

describe("oauth state comparison", () => {
  it("constant-time equality with length check", () => {
    expect(oauthStatesMatch("abc", "abc")).toBe(true);
    expect(oauthStatesMatch("abc", "abd")).toBe(false);
    expect(oauthStatesMatch("abc", "abcd")).toBe(false);
    expect(oauthStatesMatch("", "")).toBe(false);
  });
});
