// ============================================================
// Meta Ads Analytics — manual System User token helpers (pure).
//
// The analytics connection no longer uses Facebook OAuth. Owners paste
// a System User access token (created in Meta Business Settings, with
// ads_read on the ad accounts) plus an optional ad account ID.
// All network verification lives in ./manual-verify (server-only).
// ============================================================

/** Maximum accepted token length (Meta tokens are far shorter). */
export const MANUAL_TOKEN_MAX_LENGTH = 4096;

/** Trimmed token, or null when missing/blank/oversized. Never logged. */
export function sanitizeManualToken(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (t.length === 0 || t.length > MANUAL_TOKEN_MAX_LENGTH) return null;
  return t;
}

/**
 * Normalize a manually entered ad account ID to canonical `act_<digits>`.
 * Accepts with or without the `act_` prefix. Returns null when invalid.
 */
export function normalizeManualActId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (t === "") return null;
  const m = t.match(/^(?:act_)?(\d{5,25})$/);
  return m ? `act_${m[1]}` : null;
}

/** Small read-only Insights probe proving reporting access. */
export function manualInsightsProbeParams(): Record<string, string> {
  return {
    date_preset: "last_7d",
    fields: "spend,impressions",
    limit: "1",
  };
}

/**
 * Map a verification failure to a safe, user-facing message.
 * Never includes the token or raw Meta error internals.
 */
export function manualVerifyErrorMessage(err: unknown): { message: string; status: number } {
  const code = (err as { code?: string } | null)?.code;
  if (code === "rate_limited") {
    return { message: "Meta rate limit reached. Please wait a minute and try again.", status: 429 };
  }
  if (code === "auth_error") {
    return {
      message: "This token was rejected by Meta. Check it is a valid, unexpired System User token with ads_read access.",
      status: 401,
    };
  }
  const detail = err instanceof Error ? err.message : "";
  if (/no advertising|ad account|insights|ads_read|permission/i.test(detail)) {
    return { message: detail.slice(0, 200), status: 403 };
  }
  return { message: "Token verification failed. Please check the token and try again.", status: 400 };
}
