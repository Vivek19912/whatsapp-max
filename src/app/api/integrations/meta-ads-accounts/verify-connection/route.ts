// POST /api/integrations/meta-ads-accounts/verify-connection
//
// Live verification of one connected account using its STORED token
// (decrypted server-side, never leaves the server). Reports account
// metadata + Insights readability. On authorization failure the
// connection is marked needs_reauth. Owner-only, tenant-scoped.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { metaAdsAnalyticsConfig } from "@/lib/meta-ads-analytics/config";
import { normalizeManualActId } from "@/lib/meta-ads-analytics/manual";
import { ManualVerifyError, probeConnectedAccount } from "@/lib/meta-ads-analytics/manual-verify";
import { getAdsConnectionToken, markAdsNeedsReauth } from "@/lib/meta-ads-analytics/store";

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("owner");
    const config = metaAdsAnalyticsConfig();
    if (!config) return NextResponse.json({ error: "Meta Ads Analytics is not configured on this server." }, { status: 501 });

    const body = (await request.json().catch(() => null)) as { ad_account_id?: unknown } | null;
    const adAccountId = normalizeManualActId(body?.ad_account_id);
    if (!adAccountId) return NextResponse.json({ error: "Invalid advertising account." }, { status: 400 });

    const admin = supabaseAdmin();
    const { data } = await admin
      .from("meta_ads_account_connections")
      .select("id")
      .eq("account_id", ctx.accountId)
      .eq("ad_account_id", adAccountId)
      .maybeSingle();
    if (!data) return NextResponse.json({ error: "Advertising account not found." }, { status: 404 });

    const tokenRow = await getAdsConnectionToken(admin, ctx.accountId, adAccountId);
    if (!tokenRow) {
      return NextResponse.json({ error: "No usable token stored. Update the token, then verify again." }, { status: 409 });
    }
    try {
      const live = await probeConnectedAccount({ adAccountId, token: tokenRow.token, config });
      return NextResponse.json({
        ok: true,
        account: {
          ad_account_id: adAccountId,
          account_name: live.name,
          currency: live.currency,
          timezone: live.timezone,
          account_status: live.account_status,
        },
        insights_ok: true,
      });
    } catch (err) {
      if (err instanceof ManualVerifyError) {
        if (err.status === 401) {
          await markAdsNeedsReauth(admin, ctx.accountId, adAccountId, err.message).catch(() => {});
        }
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      return NextResponse.json({ error: "Verification failed. Please try again." }, { status: 400 });
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}
