// POST /api/integrations/meta-ads-accounts/disconnect
// Body: { ad_account_id }. Non-destructive: marks revoked, keeps cached
// history for audit. Never touches Lead Ads / CRM / WhatsApp. Owner-only.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { disconnectAdsConnection } from "@/lib/meta-ads-analytics/store";

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("owner");
    const body = (await request.json().catch(() => null)) as { ad_account_id?: unknown } | null;
    const raw = typeof body?.ad_account_id === "string" ? body.ad_account_id.trim() : "";
    const m = raw.match(/^(?:act_)?(\d{5,25})$/);
    if (!m) return NextResponse.json({ error: "Invalid advertising account." }, { status: 400 });
    const admin = supabaseAdmin();
    const { data } = await admin
      .from("meta_ads_account_connections")
      .select("id")
      .eq("account_id", ctx.accountId)
      .eq("ad_account_id", `act_${m[1]}`)
      .maybeSingle();
    if (!data) return NextResponse.json({ error: "Advertising account not found." }, { status: 404 });
    await disconnectAdsConnection(admin, ctx.accountId, `act_${m[1]}`);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
