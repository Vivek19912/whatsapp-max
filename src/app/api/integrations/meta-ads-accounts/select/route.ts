// POST /api/integrations/meta-ads-accounts/select
// Body: { ad_account_id }. Owner-only: choose which connected ad
// account backs Meta Ads Analytics for this tenant account.
//
// Exactly one row per tenant may carry the flag (partial unique
// index, enforced in SQL). The target must exist and be connected —
// revoked/disconnected rows are rejected, never silently revived.
// The Analytics dashboard reads the flagged account automatically.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { setSelectedAdsAccount } from "@/lib/meta-ads-analytics/store";

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("owner");
    const body = (await request.json().catch(() => null)) as { ad_account_id?: unknown } | null;
    const raw = typeof body?.ad_account_id === "string" ? body.ad_account_id.trim() : "";
    const m = raw.match(/^(?:act_)?(\d{5,25})$/);
    if (!m) return NextResponse.json({ error: "Invalid advertising account." }, { status: 400 });
    const adAccountId = `act_${m[1]}`;
    try {
      await setSelectedAdsAccount(supabaseAdmin(), ctx.accountId, adAccountId);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not select ad account.";
      const status = /not connected/i.test(message) ? 404 : /connected/i.test(message) ? 409 : 500;
      return NextResponse.json({ error: message }, { status });
    }
    return NextResponse.json({ ok: true, ad_account_id: adAccountId });
  } catch (err) {
    return toErrorResponse(err);
  }
}
