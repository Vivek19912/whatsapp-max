// ============================================================
// Meta Ads Analytics — server-side configuration.
//
// Reuses the platform Meta app credentials (same app as Lead Ads)
// plus the shared graph version. The analytics OAuth requests ONLY
// the minimum read-only scope: ads_read. Existing Lead Ads scopes
// are preserved untouched.
// ============================================================

import {
  appAccessToken as leadAdsAppToken,
  graphBase,
  metaGraphVersion,
  type MetaLeadAdsConfig,
} from "@/lib/meta-lead-ads/config";

/** Minimum read-only permission for advertising Insights. */
export const META_ADS_ANALYTICS_SCOPES = ["ads_read"] as const;

/**
 * Canonical reporting-configuration key. Written by the sync engine and
 * pinned by every SQL read (see 203 header comment), so different
 * attribution configurations can never mix. A new configuration requires
 * a new key on BOTH sides — never silently reuse this one.
 */
export const META_ADS_ATTRIBUTION_KEY = "att7d_click_1d_view";

/**
 * Explicit reporting configuration sent on EVERY Insights request so the
 * cached key above always matches the actual Meta request. Never rely on
 * account/API defaults: a silent default change must fail closed (sync
 * error, no partial publish) rather than silently mixing configurations.
 */
export const META_ADS_ACTION_ATTRIBUTION_WINDOWS = ["7d_click", "1d_view"] as const;
export const META_ADS_ACTION_REPORT_TIME = "conversion" as const;

/** Query params pinning the canonical reporting configuration. */
export function metaAdsReportingParams(): Record<string, string> {
  return {
    // Comma-separated list form; Meta rejects unknown values (fail closed).
    action_attribution_windows: [...META_ADS_ACTION_ATTRIBUTION_WINDOWS].join(","),
    action_report_time: META_ADS_ACTION_REPORT_TIME,
    use_unified_attribution_setting: "false",
  };
}

export function metaAdsAnalyticsScopeString(): string {
  return META_ADS_ANALYTICS_SCOPES.join(" ");
}

export interface MetaAdsAnalyticsConfig {
  appId: string;
  appSecret: string;
  graphVersion: string;
}

/**
 * Resolve analytics config from the environment. Returns null when
 * the platform app credentials or graph version are missing —
 * callers treat null as "not configured" (501).
 */
export function metaAdsAnalyticsConfig(
  env: NodeJS.ProcessEnv = process.env,
): MetaAdsAnalyticsConfig | null {
  const appId = env.META_LEAD_ADS_APP_ID?.trim();
  const appSecret = env.META_LEAD_ADS_APP_SECRET?.trim();
  const graphVersion = metaGraphVersion(env);
  if (!appId || !appSecret || !graphVersion) return null;
  return { appId, appSecret, graphVersion };
}

/** Graph host root for the configured version. */
export function metaAdsGraphBase(config: Pick<MetaLeadAdsConfig, "graphVersion">): string {
  return graphBase(config.graphVersion);
}

/** App access token for debug_token calls (never logged). */
export function metaAdsAppToken(config: MetaLeadAdsConfig): string {
  return leadAdsAppToken(config as MetaLeadAdsConfig);
}

/** Display currency formatting for a spend value (minor-safe). */
export function formatAdsSpend(amount: number | null | undefined, currency: string | null | undefined): string {
  if (amount == null || !Number.isFinite(amount)) return "N/A";
  try {
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: (currency || "USD").toUpperCase(),
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${currency ?? ""} ${amount.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`.trim();
  }
}
