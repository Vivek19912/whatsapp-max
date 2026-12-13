// GET /api/integrations/meta-ads-accounts/oauth/callback
//
// Verifies state (cookie + hashed, single-use, account-bound), exchanges
// the code server-side, validates the token belongs to THIS platform app,
// then stores a short-lived session for ad-account selection.
// Owner-only. Never touches Lead Ads / CRM / WhatsApp rows.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { metaAdsAnalyticsConfig } from "@/lib/meta-ads-analytics/config";
import { adsGraphRequest } from "@/lib/meta-ads-analytics/graph-client";
import {
  hashOAuthState,
  isOAuthCancellation,
  META_ADS_OAUTH_SESSION_TTL_MS,
  META_ADS_OAUTH_STATE_COOKIE,
  oauthRedirectUriFromRequest,
  oauthSettingsRedirect,
  oauthStatesMatch,
  type OAuthRedirectStatus,
} from "@/lib/meta-ads-analytics/oauth";
import { consumeAdsOAuthState, createAdsOAuthSession } from "@/lib/meta-ads-analytics/store";

function readStateCookie(request: Request): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== META_ADS_OAUTH_STATE_COOKIE) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      return part.slice(index + 1).trim();
    }
  }
  return null;
}

function backTo(request: Request, status: OAuthRedirectStatus, reason?: string): NextResponse {
  const response = NextResponse.redirect(oauthSettingsRedirect(request, status, reason));
  response.cookies.set(META_ADS_OAUTH_STATE_COOKIE, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/integrations/meta-ads-accounts/oauth",
    maxAge: 0,
  });
  return response;
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const oauthError = searchParams.get("error");

  if (isOAuthCancellation(oauthError)) return backTo(request, "cancelled");
  if (oauthError) return backTo(request, "error", "unexpected");
  if (!code || !state) return backTo(request, "error", "missing_code");

  const cookieState = readStateCookie(request);
  if (!cookieState || !oauthStatesMatch(state, cookieState)) {
    return backTo(request, "error", "invalid_state");
  }

  let ctx: Awaited<ReturnType<typeof requireRole>>;
  try {
    ctx = await requireRole("owner");
  } catch (err) {
    return toErrorResponse(err);
  }

  try {
    const config = metaAdsAnalyticsConfig();
    if (!config) return backTo(request, "error", "unexpected");

    const admin = supabaseAdmin();
    const stateRow = await consumeAdsOAuthState(admin, hashOAuthState(state));
    if (!stateRow) return backTo(request, "error", "invalid_state");
    if (stateRow.accountId !== ctx.accountId || stateRow.userId !== ctx.userId) {
      return backTo(request, "error", "account_mismatch");
    }

    const redirectUri = oauthRedirectUriFromRequest(request);
    const tokenUrl = new URL(`https://graph.facebook.com/${config.graphVersion}/oauth/access_token`);
    tokenUrl.searchParams.set("client_id", config.appId);
    tokenUrl.searchParams.set("redirect_uri", redirectUri);
    tokenUrl.searchParams.set("client_secret", config.appSecret);
    tokenUrl.searchParams.set("code", code);
    let grant: { access_token?: string; expires_in?: number };
    try {
      const res = await fetch(tokenUrl.toString());
      grant = (await res.json().catch(() => null)) as typeof grant;
      if (!res.ok || !grant?.access_token) throw new Error("exchange failed");
    } catch {
      return backTo(request, "error", "token_exchange_failed");
    }

    // Verify the token was issued by THIS platform app.
    interface AdsDebugToken {
      is_valid?: boolean;
      app_id?: string | number;
      user_id?: string;
      scopes?: string[];
      expires_at?: number;
    }
    let tokenInfo: AdsDebugToken | null = null;
    try {
      const dbg = await adsGraphRequest<{ data?: Record<string, unknown> }>(
        "/debug_token",
        {
          params: {
            input_token: grant.access_token as string,
            access_token: `${config.appId}|${config.appSecret}`,
          },
          config,
          maxAttempts: 1,
        },
      );
      tokenInfo = (dbg.data ?? null) as AdsDebugToken | null;
    } catch {
      return backTo(request, "error", "token_exchange_failed");
    }
    if (!tokenInfo?.is_valid) return backTo(request, "error", "invalid_token");
    if (tokenInfo.app_id != null && String(tokenInfo.app_id) !== config.appId) {
      return backTo(request, "error", "wrong_app");
    }

    let metaUserId = (tokenInfo.user_id as string | undefined) ?? null;
    let metaUserName: string | null = null;
    try {
      const me = await adsGraphRequest<{ id?: string; name?: string }>("/me", {
        params: { fields: "id,name" },
        token: grant.access_token as string,
        config,
        maxAttempts: 1,
      });
      metaUserId = me.id ?? metaUserId;
      metaUserName = me.name ?? null;
    } catch {
      // Non-fatal; account selection still possible.
    }
    if (!metaUserId) return backTo(request, "error", "unexpected");

    let adAccounts: Array<Record<string, unknown>> = [];
    try {
      const list = await adsGraphRequest<{ data?: Array<Record<string, unknown>> }>("/me/adaccounts", {
        params: { fields: "id,name,account_status,currency,timezone_name", limit: 100 },
        token: grant.access_token as string,
        config,
        maxAttempts: 2,
      });
      adAccounts = Array.isArray(list.data) ? list.data : [];
    } catch {
      return backTo(request, "error", "account_discovery_failed");
    }

    try {
      await createAdsOAuthSession(admin, {
        accountId: ctx.accountId,
        userId: ctx.userId,
        accessToken: grant.access_token as string,
        tokenExpiry:
          typeof grant.expires_in === "number"
            ? new Date(Date.now() + grant.expires_in * 1000).toISOString()
            : null,
        scopes: Array.isArray(tokenInfo.scopes) ? tokenInfo.scopes.join(",") : "",
        metaUserId,
        metaUserName,
        adAccounts,
        expiresAt: new Date(Date.now() + META_ADS_OAUTH_SESSION_TTL_MS).toISOString(),
      });
    } catch {
      return backTo(request, "error", "session_failed");
    }

    return backTo(request, "select");
  } catch {
    return backTo(request, "error", "unexpected");
  }
}
