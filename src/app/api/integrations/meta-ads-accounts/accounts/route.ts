// GET /api/integrations/meta-ads-accounts/accounts
//
// Owner-visible ad account list (non-secret metadata only).
// Actual tokens stay server-side. Owner-only.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";

export async function GET() {
  try {
    const ctx = await requireRole("owner");
    const admin = supabaseAdmin();
    const { data, error } = await admin
      .from("meta_ads_account_list")
      .select("id,ad_account_id,account_name,currency,timezone,status,last_error,last_synced_at,has_scopes,is_selected,created_at")
      .eq("account_id", ctx.accountId)
      .order("created_at", { ascending: true });
    if (error) throw error;
    return NextResponse.json({ accounts: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}
