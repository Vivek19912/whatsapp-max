// ============================================================
// Meta Ads Analytics — per-tenant OAuth handshake helpers.
//
// Mirrors the Lead Ads state-machine pattern (active infrastructure):
// cryptographically random one-time state stored by hash, same-site
// HttpOnly cookie carrying the raw state, atomic single-use consume,
// account+user binding re-verified at callback. Independent tables,
// cookie name and callback path so analytics can never interfere
// with Lead Ads / CRM / WhatsApp flows.
// ============================================================

import crypto from "node:crypto";

import {
  metaAdsAnalyticsScopeString,
  type MetaAdsAnalyticsConfig,
} from "./config";

export const META_ADS_OAUTH_STATE_COOKIE = "wacrm_meta_ads_oauth_state";
export const META_ADS_OAUTH_CALLBACK_PATH =
  "/api/integrations/meta-ads-accounts/oauth/callback";
export const META_ADS_OAUTH_STATE_TTL_MS = 10 * 60_000;
export const META_ADS_OAUTH_SESSION_TTL_MS = 15 * 60_000;

/** Cryptographically random OAuth state (base64url, 256 bits). */
export function generateOAuthState(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/** Hash raw state for database storage. Raw state is never persisted. */
export function hashOAuthState(state: string): string {
  return crypto.createHash("sha256").update(state, "utf8").digest("hex");
}

/** Constant-time raw-state comparison, safe for length mismatch. */
export function oauthStatesMatch(first: string, second: string): boolean {
  const a = Buffer.from(first, "utf8");
  const b = Buffer.from(second, "utf8");
  return (
    a.length === b.length &&
    a.length > 0 &&
    crypto.timingSafeEqual(a, b)
  );
}

export function siteOriginFromRequest(request: Request): string {
  const explicit = process.env.NEXT_PUBLIC_SITE_URL;
  if (explicit) return explicit.replace(/\/$/, "");
  const proto = request.headers.get("x-forwarded-proto") ?? "https";
  const host =
    request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  return `${proto}://${host}`;
}

export function oauthRedirectUriFromRequest(request: Request): string {
  return `${siteOriginFromRequest(request)}${META_ADS_OAUTH_CALLBACK_PATH}`;
}

/** Meta OAuth authorization URL. Contains no secrets. */
export function buildOAuthDialogUrl(
  config: MetaAdsAnalyticsConfig,
  redirectUri: string,
  state: string,
): string {
  const params = new URLSearchParams({
    client_id: config.appId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: metaAdsAnalyticsScopeString(),
    state,
  });
  return `https://www.facebook.com/${config.graphVersion}/dialog/oauth?${params.toString()}`;
}

export type OAuthRedirectStatus = "select" | "cancelled" | "error";

const SAFE_STATUS: ReadonlySet<OAuthRedirectStatus> = new Set([
  "select",
  "cancelled",
  "error",
]);

const SAFE_REASONS = new Set([
  "missing_code",
  "invalid_state",
  "account_mismatch",
  "token_exchange_failed",
  "invalid_token",
  "wrong_app",
  "account_discovery_failed",
  "session_failed",
  "disabled",
  "unexpected",
]);

/** Safe redirect back to Settings → Ad Accounts tab. */
export function oauthSettingsRedirect(
  request: Request,
  status: OAuthRedirectStatus,
  reason?: string,
): URL {
  const url = new URL("/settings", siteOriginFromRequest(request));
  url.searchParams.set("tab", "meta-lead-ads");
  url.searchParams.set("ads_subtab", "ad-accounts");
  url.searchParams.set("meta_ads_oauth", SAFE_STATUS.has(status) ? status : "error");
  if (reason && SAFE_REASONS.has(reason)) {
    url.searchParams.set("meta_ads_oauth_error", reason);
  }
  return url;
}

export function isOAuthCancellation(error: string | null): boolean {
  return error === "access_denied" || error === "user_denied";
}
