// GET /api/integrations/meta-ads-accounts/oauth/session
//
// Returns the pending ad-account list for selection (no tokens).
// Owner-only, session must belong to the caller's account.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { getAdsOAuthSession } from "@/lib/meta-ads-analytics/store";

export async function GET() {
  try {
    const ctx = await requireRole("owner");
    const admin = supabaseAdmin();
    const session = await getAdsOAuthSession(admin, ctx.accountId);
    if (!session || session.userId !== ctx.userId) {
      return NextResponse.json({ accounts: [], expired: true });
    }
    return NextResponse.json({
      expired: false,
      accounts: session.adAccounts
        .filter((a) => typeof a.id === "string" && a.id)
        .map((a) => ({ id: a.id, name: a.name ?? null })),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
