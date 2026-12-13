// GET /api/integrations/meta-ads-accounts/oauth/connect
//
// Starts the per-tenant ads_read OAuth flow. Independent state table,
// cookie and callback path from Lead Ads — analytics can never consume
// or clobber Lead Ads grants. Owner-only.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { metaAdsAnalyticsConfig } from "@/lib/meta-ads-analytics/config";
import {
  buildOAuthDialogUrl,
  generateOAuthState,
  hashOAuthState,
  META_ADS_OAUTH_STATE_COOKIE,
  META_ADS_OAUTH_STATE_TTL_MS,
  oauthRedirectUriFromRequest,
} from "@/lib/meta-ads-analytics/oauth";
import { createAdsOAuthState } from "@/lib/meta-ads-analytics/store";

export async function GET(request: Request) {
  try {
    const ctx = await requireRole("owner");
    const config = metaAdsAnalyticsConfig();
    if (!config) {
      return NextResponse.json({ error: "Meta Ads Analytics is not configured on this server." }, { status: 501 });
    }
    const state = generateOAuthState();
    const redirectUri = oauthRedirectUriFromRequest(request);
    const admin = supabaseAdmin();
    await createAdsOAuthState(admin, {
      accountId: ctx.accountId,
      userId: ctx.userId,
      stateHash: hashOAuthState(state),
      expiresAt: new Date(Date.now() + META_ADS_OAUTH_STATE_TTL_MS).toISOString(),
    });
    const response = NextResponse.redirect(buildOAuthDialogUrl(config, redirectUri, state));
    response.cookies.set(META_ADS_OAUTH_STATE_COOKIE, state, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/api/integrations/meta-ads-accounts/oauth",
      maxAge: META_ADS_OAUTH_STATE_TTL_MS / 1000,
    });
    return response;
  } catch (err) {
    return toErrorResponse(err);
  }
}
