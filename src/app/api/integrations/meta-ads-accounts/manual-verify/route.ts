// POST /api/integrations/meta-ads-accounts/manual-verify
//
// Verifies a pasted System User access token server-side (no OAuth).
// Accepts tokens from ANY Meta app — no app-match check. Never stores,
// logs, or echoes the token. Owner-only.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { metaAdsAnalyticsConfig } from "@/lib/meta-ads-analytics/config";
import { manualVerifyErrorMessage, normalizeManualActId, sanitizeManualToken } from "@/lib/meta-ads-analytics/manual";
import { ManualVerifyError, verifyManualToken } from "@/lib/meta-ads-analytics/manual-verify";

export async function POST(request: Request) {
  try {
    await requireRole("owner");
    const config = metaAdsAnalyticsConfig();
    if (!config) return NextResponse.json({ error: "Meta Ads Analytics is not configured on this server." }, { status: 501 });
    const body = (await request.json().catch(() => null)) as { access_token?: unknown; ad_account_id?: unknown } | null;
    const token = sanitizeManualToken(body?.access_token);
    if (!token) return NextResponse.json({ error: "Paste a valid System User access token." }, { status: 400 });
    const rawAct = body?.ad_account_id;
    const adAccountId =
      rawAct == null || (typeof rawAct === "string" && rawAct.trim() === "")
        ? null
        : normalizeManualActId(rawAct);
    if (rawAct != null && (typeof rawAct !== "string" || rawAct.trim() !== "") && !adAccountId) {
      return NextResponse.json({ error: "Invalid Ad Account ID. Use digits, optionally prefixed with act_." }, { status: 400 });
    }
    try {
      const result = await verifyManualToken({ token, adAccountId, config });
      return NextResponse.json({
        valid: true,
        meta_user: { id: result.metaUserId, name: result.metaUserName },
        accounts: result.accounts,
        direct: result.directAccount,
        insights_ok: result.insightsOk,
      });
    } catch (err) {
      if (err instanceof ManualVerifyError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      const mapped = manualVerifyErrorMessage(err);
      return NextResponse.json({ error: mapped.message }, { status: mapped.status });
    }
  } catch (err) {
    return toErrorResponse(err);
  }
}
