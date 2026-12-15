// POST /api/integrations/meta-ads-accounts/manual-connect
//
// Connects 1+ ad accounts using a pasted System User token (no OAuth).
// Everything is re-verified server-side: requested IDs must belong to
// the token's verified set (no client-supplied IDs outside it), and
// EACH account passes an Insights probe before anything is stored.
// Owner-only. Tokens encrypted at rest, never returned to the browser.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { metaAdsAnalyticsConfig } from "@/lib/meta-ads-analytics/config";
import { manualVerifyErrorMessage, normalizeManualActId, sanitizeManualToken } from "@/lib/meta-ads-analytics/manual";
import { ManualVerifyError, probeConnectedAccount, verifyManualToken } from "@/lib/meta-ads-analytics/manual-verify";
import { oldestConnectedAdsAccount, saveAdsConnection, setSelectedAdsAccount } from "@/lib/meta-ads-analytics/store";

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("owner");
    const config = metaAdsAnalyticsConfig();
    if (!config) return NextResponse.json({ error: "Meta Ads Analytics is not configured on this server." }, { status: 501 });

    const body = (await request.json().catch(() => null)) as { access_token?: unknown; ad_account_ids?: unknown } | null;
    const token = sanitizeManualToken(body?.access_token);
    if (!token) return NextResponse.json({ error: "Paste a valid System User access token." }, { status: 400 });
    const requested = Array.isArray(body?.ad_account_ids)
      ? [...new Set((body.ad_account_ids as unknown[]).map(normalizeManualActId).filter((x): x is string => x !== null))].slice(0, 10)
      : [];
    if (requested.length === 0) {
      return NextResponse.json({ error: "Select at least one advertising account." }, { status: 400 });
    }

    let verified: Awaited<ReturnType<typeof verifyManualToken>>;
    try {
      verified = await verifyManualToken({ token, config });
    } catch (err) {
      if (err instanceof ManualVerifyError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      const mapped = manualVerifyErrorMessage(err);
      return NextResponse.json({ error: mapped.message }, { status: mapped.status });
    }
    const allowed = new Set(verified.accounts.map((a) => a.id.replace(/^act_/, "")));
    const chosen = requested.filter((id) => allowed.has(id.replace(/^act_/, "")));
    if (chosen.length === 0) {
      return NextResponse.json({ error: "Selected accounts are not accessible with this token." }, { status: 403 });
    }

    const admin = supabaseAdmin();
    const connected: Array<{ ad_account_id: string; account_name: string | null }> = [];
    const failed: Array<{ ad_account_id: string; error: string }> = [];
    for (const actId of chosen) {
      try {
        // Insights probe per account BEFORE storing (connection requires
        // proven reporting access, not just account visibility).
        const live = await probeConnectedAccount({ adAccountId: actId, token, config });
        if (live.account_status !== undefined && live.account_status !== null && live.account_status !== 1) {
          failed.push({ ad_account_id: actId, error: "This ad account is not active in Meta." });
          continue;
        }
        await saveAdsConnection(admin, {
          accountId: ctx.accountId,
          adAccountId: actId,
          accountName: live.name ?? verified.accounts.find((a) => a.id === actId)?.name ?? null,
          currency: live.currency,
          timezone: live.timezone,
          accessToken: token,
          tokenAppId: null,
          scopes: "manual",
          tokenExpiry: null,
          connectedBy: ctx.userId,
        });
        await admin.from("meta_ads_sync_state").upsert(
          {
            account_id: ctx.accountId,
            ad_account_id: actId,
            status: "pending",
            next_run_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          { onConflict: "account_id,ad_account_id" },
        );
        connected.push({ ad_account_id: actId, account_name: live.name });
      } catch (err) {
        const message =
          err instanceof ManualVerifyError ? err.message : "Could not verify reporting access for this account.";
        failed.push({ ad_account_id: actId, error: message.slice(0, 200) });
      }
    }

    if (connected.length === 0) {
      return NextResponse.json(
        { error: "No selected account passed reporting verification.", failed },
        { status: 403 },
      );
    }
    // A lone connected account is the analytics account automatically —
    // nothing to choose between, so persist the choice (Settings and
    // the dashboard both fall back to it anyway).
    try {
      const { count } = await admin
        .from("meta_ads_account_connections")
        .select("ad_account_id", { count: "exact", head: true })
        .eq("account_id", ctx.accountId)
        .eq("status", "connected");
      if ((count ?? 0) === 1) {
        const only = await oldestConnectedAdsAccount(admin, ctx.accountId);
        if (only) await setSelectedAdsAccount(admin, ctx.accountId, only);
      }
    } catch {
      // Selection is a preference, never a connect blocker.
    }
    return NextResponse.json({ connected, failed: failed.length > 0 ? failed : undefined });
  } catch (err) {
    return toErrorResponse(err);
  }
}
