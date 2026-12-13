// POST /api/integrations/meta-ads-accounts/select
// Body: { ad_account_ids: string[] } — connects 1+ ad accounts from the
// pending OAuth session. Verifies each ID was in the session's discovered
// list (no client-supplied IDs outside it). Owner-only.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { metaAdsAnalyticsConfig } from "@/lib/meta-ads-analytics/config";
import { adsGraphRequest } from "@/lib/meta-ads-analytics/graph-client";
import { deleteAdsOAuthSession, getAdsOAuthSession, saveAdsConnection } from "@/lib/meta-ads-analytics/store";

function normalizeActId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (!/^\d{5,25}$/.test(t)) return null;
  return `act_${t}`;
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("owner");
    const config = metaAdsAnalyticsConfig();
    if (!config) return NextResponse.json({ error: "Meta Ads Analytics is not configured on this server." }, { status: 501 });

    const body = (await request.json().catch(() => null)) as { ad_account_ids?: unknown } | null;
    const requested = Array.isArray(body?.ad_account_ids)
      ? (body.ad_account_ids as unknown[]).map(normalizeActId).filter((x): x is string => x !== null).slice(0, 10)
      : [];
    if (requested.length === 0) {
      return NextResponse.json({ error: "Select at least one advertising account." }, { status: 400 });
    }

    const admin = supabaseAdmin();
    const session = await getAdsOAuthSession(admin, ctx.accountId);
    if (!session || session.userId !== ctx.userId) {
      return NextResponse.json({ error: "Connection session expired. Reconnect and try again." }, { status: 409 });
    }
    const allowed = new Set(
      session.adAccounts.filter((a) => typeof a.id === "string").map((a) => (a.id as string).replace(/^act_/, "")),
    );
    const chosen = [...new Set(requested.map((id) => id.replace(/^act_/, "")))].filter((id) => allowed.has(id));
    if (chosen.length === 0) {
      return NextResponse.json({ error: "Selected accounts are not in this authorized session." }, { status: 403 });
    }

    const connected: Array<{ ad_account_id: string; account_name: string | null }> = [];
    for (const numericId of chosen) {
      const actId = `act_${numericId}`;
      const meta = await adsGraphRequest<{ id?: string; name?: string; currency?: string; timezone_name?: string; account_status?: number }>(
        `/${actId}`,
        { params: { fields: "id,name,account_status,currency,timezone_name" }, token: session.accessToken, config, maxAttempts: 2 },
      );
      if (!meta || (meta.account_status !== undefined && meta.account_status !== 1)) continue;
      await saveAdsConnection(admin, {
        accountId: ctx.accountId,
        adAccountId: actId,
        accountName: meta.name ?? null,
        currency: meta.currency ?? null,
        timezone: (meta as { timezone_name?: string }).timezone_name ?? null,
        accessToken: session.accessToken,
        tokenAppId: null,
        scopes: session.scopes,
        tokenExpiry: session.tokenExpiry,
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
      connected.push({ ad_account_id: actId, account_name: meta.name ?? null });
    }

    if (connected.length === 0) {
      return NextResponse.json({ error: "No accessible advertising accounts could be connected." }, { status: 403 });
    }
    await deleteAdsOAuthSession(admin, ctx.accountId);
    return NextResponse.json({ connected });
  } catch (err) {
    return toErrorResponse(err);
  }
}
