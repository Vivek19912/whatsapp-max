// ============================================================
// Meta Ads Analytics — manual System User token verification.
//
// Server-only. Validates a pasted System User access token with live
// Meta calls, WITHOUT any app-match requirement: the token may come
// from the client's own Meta app. Authorization is proven by what the
// token can actually read (/me, /me/adaccounts, /act_<id>, Insights),
// never by comparing its issuing app against the platform app.
// No debug_token call: the platform app secret is never mixed into a
// foreign app's authorization. Expiry unknown => stored NULL (unknown),
// never presented as "never expires".
// ============================================================

import type { MetaAdsAnalyticsConfig } from "./config";
import { adsGraphRequest, MetaAdsGraphError } from "./graph-client";
import { normalizeManualActId } from "./manual";

export interface ManualDiscoveredAccount {
  id: string;
  name: string | null;
  currency: string | null;
  timezone: string | null;
  account_status: number | null;
}

export interface ManualVerifyResult {
  metaUserId: string;
  metaUserName: string | null;
  /** All ad accounts the token can see (may be empty). */
  accounts: ManualDiscoveredAccount[];
  /** Present when the caller supplied an ad account ID and it verified. */
  directAccount: ManualDiscoveredAccount | null;
  /** True when the Insights probe succeeded for the direct account. */
  insightsOk: boolean;
}

export class ManualVerifyError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ManualVerifyError";
    this.status = status;
  }
}

const ACCOUNT_FIELDS = "id,name,account_status,currency,timezone_name";

function toAccount(row: Record<string, unknown>): ManualDiscoveredAccount {
  const id = typeof row.id === "string" ? row.id : "";
  return {
    id: id.startsWith("act_") ? id : `act_${id}`,
    name: typeof row.name === "string" ? row.name : null,
    currency: typeof row.currency === "string" ? row.currency : null,
    timezone: typeof row.timezone_name === "string" ? row.timezone_name : null,
    account_status: typeof row.account_status === "number" ? row.account_status : null,
  };
}

async function probeInsights(opts: {
  adAccountId: string;
  token: string;
  config: MetaAdsAnalyticsConfig;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  try {
    await adsGraphRequest<{ data?: unknown }>(`/${opts.adAccountId}/insights`, {
      params: { date_preset: "last_7d", fields: "spend,impressions", limit: 1 },
      token: opts.token,
      config: opts.config,
      maxAttempts: 2,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
  } catch (err) {
    if (err instanceof MetaAdsGraphError && err.code === "auth_error") {
      throw new ManualVerifyError(
        "This token cannot read advertising reports for this ad account. Grant it ads_read access on the account.",
        403,
      );
    }
    throw err;
  }
}

/**
 * Verify a System User token end-to-end. Throws ManualVerifyError (safe
 * message + HTTP status) or MetaAdsGraphError (mapped by the caller).
 * Never logs or returns the token.
 */
export async function verifyManualToken(opts: {
  token: string;
  adAccountId?: string | null;
  config: MetaAdsAnalyticsConfig;
  fetchImpl?: typeof fetch;
}): Promise<ManualVerifyResult> {
  const { token, config, fetchImpl } = opts;
  const requestOpts = { token, config, maxAttempts: 2 as const, ...(fetchImpl ? { fetchImpl } : {}) };

  // 1) Token validity (invalid + expired both surface as auth_error).
  let me: { id?: string; name?: string };
  try {
    me = await adsGraphRequest<{ id?: string; name?: string }>("/me", {
      ...requestOpts,
      params: { fields: "id,name" },
    });
  } catch (err) {
    if (err instanceof MetaAdsGraphError && err.code === "auth_error") {
      throw new ManualVerifyError(
        "This token was rejected by Meta. Check it is a valid, unexpired System User token.",
        401,
      );
    }
    throw err;
  }
  if (!me.id) throw new ManualVerifyError("Meta did not return a user for this token.", 401);

  // 2) Discover accessible ad accounts (empty is NOT fatal: scoped tokens
  // may only reach the explicitly supplied account — see step 3).
  let accounts: ManualDiscoveredAccount[] = [];
  try {
    const list = await adsGraphRequest<{ data?: Array<Record<string, unknown>> }>("/me/adaccounts", {
      ...requestOpts,
      params: { fields: ACCOUNT_FIELDS, limit: 100 },
    });
    accounts = (Array.isArray(list.data) ? list.data : []).map(toAccount).filter((a) => a.id !== "act_");
  } catch (err) {
    if (err instanceof MetaAdsGraphError && err.code === "auth_error") {
      throw new ManualVerifyError(
        "This token has no advertising access. Grant it ads_read on the ad account.",
        403,
      );
    }
    throw err;
  }

  // 3) Optional direct account: verify explicitly (covers scoped tokens
  // whose /me/adaccounts is empty but that can read one account).
  const directId = normalizeManualActId(opts.adAccountId ?? null);
  let directAccount: ManualDiscoveredAccount | null = null;
  let insightsOk = false;
  if (directId) {
    const known = accounts.find((a) => a.id === directId) ?? null;
    if (known) {
      directAccount = known;
    } else {
      try {
        const meta = await adsGraphRequest<Record<string, unknown>>(`/${directId}`, {
          ...requestOpts,
          params: { fields: ACCOUNT_FIELDS },
        });
        if (!meta || typeof meta.id !== "string") throw new Error("not found");
        directAccount = toAccount(meta);
      } catch (err) {
        if (err instanceof MetaAdsGraphError && err.code === "auth_error") {
          throw new ManualVerifyError(
            "This token cannot access that ad account. Check the ID and the token's asset permissions.",
            403,
          );
        }
        throw err;
      }
    }
    await probeInsights({ adAccountId: directId, token, config, fetchImpl });
    insightsOk = true;
  } else if (accounts.length === 0) {
    throw new ManualVerifyError(
      "No ad accounts are accessible with this token. Add an Ad Account ID to verify a specific account.",
      403,
    );
  }

  return { metaUserId: me.id, metaUserName: me.name ?? null, accounts, directAccount, insightsOk };
}

/** Probe one already-connected account with its stored token. */
export async function probeConnectedAccount(opts: {
  adAccountId: string;
  token: string;
  config: MetaAdsAnalyticsConfig;
  fetchImpl?: typeof fetch;
}): Promise<ManualDiscoveredAccount> {
  const { adAccountId, token, config, fetchImpl } = opts;
  const requestOpts = { token, config, maxAttempts: 2 as const, ...(fetchImpl ? { fetchImpl } : {}) };
  let meta: Record<string, unknown>;
  try {
    meta = await adsGraphRequest<Record<string, unknown>>(`/${adAccountId}`, {
      ...requestOpts,
      params: { fields: ACCOUNT_FIELDS },
    });
  } catch (err) {
    if (err instanceof MetaAdsGraphError && err.code === "auth_error") {
      throw new ManualVerifyError("The saved token no longer has access to this ad account.", 401);
    }
    throw err;
  }
  await probeInsights({ adAccountId, token, config, fetchImpl });
  return toAccount(meta);
}
