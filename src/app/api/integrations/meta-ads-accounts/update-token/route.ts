// POST /api/integrations/meta-ads-accounts/update-token
//
// Replaces the stored System User token for one connected ad account.
// The NEW token is fully verified (account access + Insights probe)
// BEFORE it replaces the existing one. Owner-only, tenant-scoped.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { metaAdsAnalyticsConfig } from "@/lib/meta-ads-analytics/config";
import { normalizeManualActId, sanitizeManualToken } from "@/lib/meta-ads-analytics/manual";
import { ManualVerifyError, probeConnectedAccount } from "@/lib/meta-ads-analytics/manual-verify";
import { saveAdsConnection } from "@/lib/meta-ads-analytics/store";

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("owner");
    const config = metaAdsAnalyticsConfig();
    if (!config) return NextResponse.json({ error: "Meta Ads Analytics is not configured on this server." }, { status: 501 });

    const body = (await request.json().catch(() => null)) as { ad_account_id?: unknown; access_token?: unknown } | null;
    const adAccountId = normalizeManualActId(body?.ad_account_id);
    if (!adAccountId) return NextResponse.json({ error: "Invalid advertising account." }, { status: 400 });
    const token = sanitizeManualToken(body?.access_token);
    if (!token) return NextResponse.json({ error: "Paste a valid System User access token." }, { status: 400 });

    const admin = supabaseAdmin();
    const { data } = await admin
      .from("meta_ads_account_connections")
      .select("id")
      .eq("account_id", ctx.accountId)
      .eq("ad_account_id", adAccountId)
      .maybeSingle();
    if (!data) return NextResponse.json({ error: "Advertising account not found." }, { status: 404 });

    let live: Awaited<ReturnType<typeof probeConnectedAccount>>;
    try {
      live = await probeConnectedAccount({ adAccountId, token, config });
    } catch (err) {
      if (err instanceof ManualVerifyError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      return NextResponse.json({ error: "Token verification failed. The existing token was left unchanged." }, { status: 400 });
    }

    await saveAdsConnection(admin, {
      accountId: ctx.accountId,
      adAccountId,
      accountName: live.name,
      currency: live.currency,
      timezone: live.timezone,
      accessToken: token,
      tokenAppId: null,
      scopes: "manual",
      tokenExpiry: null,
      connectedBy: ctx.userId,
    });
    return NextResponse.json({ ok: true, ad_account_id: adAccountId, account_name: live.name });
  } catch (err) {
    return toErrorResponse(err);
  }
}
