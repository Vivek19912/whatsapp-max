// ============================================================
// Meta Ads Analytics — Insights normalization + KPI math (pure).
//
// Money: Meta returns spend as a decimal string. Parse to Number for
// display math, but aggregate in SQL NUMERIC. Ratios are ALWAYS
// recomputed from totals, never averaged. Missing metric = null
// (N/A), never zero. Confirmed-zero (explicit "0") stays zero.
//
// Lead action types (verified 2026-12-13, API v26.0):
//   onsite_conversion.lead_grouped — on-Facebook leads (Instant Forms
//     + any other on-Facebook destination in scope)
//   offsite_conversion.fb_pixel_lead — website pixel leads
//   lead — Meta-computed aggregate (onsite + offsite)
// Never add `lead` to its components.
// ============================================================

export const ONSITE_LEAD_ACTION = "onsite_conversion.lead_grouped";
export const WEBSITE_LEAD_ACTION = "offsite_conversion.fb_pixel_lead";
export const AGGREGATE_LEAD_ACTION = "lead";

export interface NormalizedActions {
  onsite: number | null;
  website: number | null;
  aggregate: number | null;
  /** All action_type=value pairs observed (for tooltips/audit). */
  all: Array<{ type: string; value: number }>;
}

export function parseAdsAmount(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t === "") return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function parseAdsInt(raw: unknown): number | null {
  const n = parseAdsAmount(raw);
  if (n === null) return null;
  return Math.trunc(n);
}

function actionValue(actions: unknown, type: string): number | null {
  if (!Array.isArray(actions)) return null;
  for (const a of actions as Array<Record<string, unknown>>) {
    if (a && typeof a === "object" && (a as { action_type?: unknown }).action_type === type) {
      const n = parseAdsAmount((a as { value?: unknown }).value);
      if (n !== null) return Math.trunc(n);
    }
  }
  return null;
}

/** Extract the three lead action types WITHOUT combining them. */
export function extractLeadActions(actions: unknown): NormalizedActions {
  const all: Array<{ type: string; value: number }> = [];
  if (Array.isArray(actions)) {
    for (const a of actions as Array<Record<string, unknown>>) {
      if (!a || typeof a !== "object") continue;
      const t = (a as { action_type?: unknown }).action_type;
      const v = parseAdsAmount((a as { value?: unknown }).value);
      if (typeof t === "string" && v !== null) all.push({ type: t, value: Math.trunc(v) });
    }
  }
  return {
    onsite: actionValue(actions, ONSITE_LEAD_ACTION),
    website: actionValue(actions, WEBSITE_LEAD_ACTION),
    aggregate: actionValue(actions, AGGREGATE_LEAD_ACTION),
    all,
  };
}

export type LeadMetricKind = "onsite" | "website" | "total";

/** Verified first-release label: On-Meta Leads (never claim Instant Form without destination proof). */
export function leadMetricLabel(kind: LeadMetricKind, verifiedInstantForm: boolean): string {
  if (verifiedInstantForm && kind === "onsite") return "Instant Form Leads";
  if (kind === "onsite") return "On-Meta Leads";
  if (kind === "website") return "Website Leads";
  return "Total Meta Leads";
}

export function pickLeadCount(
  extracted: NormalizedActions,
  kind: LeadMetricKind,
): number | null {
  if (kind === "onsite") return extracted.onsite;
  if (kind === "website") return extracted.website;
  // total: prefer Meta's aggregate when present, else sum components.
  if (extracted.aggregate !== null) return extracted.aggregate;
  const parts = [extracted.onsite ?? 0, extracted.website ?? 0];
  const anyPresent = extracted.onsite !== null || extracted.website !== null;
  return anyPresent ? parts[0] + parts[1] : null;
}

export function calcCpl(spend: number | null, leads: number | null): number | null {
  if (spend === null || leads === null || !Number.isFinite(spend) || !Number.isFinite(leads)) return null;
  if (leads <= 0) return null;
  return spend / leads;
}

export function calcCpm(spend: number | null, impressions: number | null): number | null {
  if (spend === null || impressions === null || impressions <= 0) return null;
  return (spend / impressions) * 1000;
}

export function calcRate(numerator: number | null, denominator: number | null, pct: true): number | null;
export function calcRate(numerator: number | null, denominator: number | null, pct?: false): number | null;
export function calcRate(numerator: number | null, denominator: number | null, pct = false): number | null {
  if (numerator === null || denominator === null || denominator <= 0) return null;
  const r = numerator / denominator;
  return pct ? r * 100 : r;
}

export function calcCpc(spend: number | null, clicks: number | null): number | null {
  if (spend === null || clicks === null || clicks <= 0) return null;
  return spend / clicks;
}

/** INR-aware spend formatting; falls back gracefully for other/missing currencies. */
export function formatSpend(amount: number | null, currency: string | null | undefined): string {
  if (amount === null || !Number.isFinite(amount)) return "N/A";
  const code = (currency || "USD").toUpperCase();
  try {
    return new Intl.NumberFormat(code === "INR" ? "en-IN" : "en-US", {
      style: "currency",
      currency: code,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${code} ${amount.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  }
}

export function formatInt(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "N/A";
  return Math.trunc(n).toLocaleString("en-IN");
}

export function formatPct(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "N/A";
  return `${n.toFixed(2)}%`;
}
