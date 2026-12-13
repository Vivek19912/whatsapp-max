// GET /api/integrations/meta-ads-accounts/oauth/connect
//
// DISABLED: Meta Ads Analytics no longer uses Facebook login. Connect
// with a System User access token in Settings > Meta > Ad Accounts.
// File retained (not deleted) so existing references keep failing
// closed with a clear message instead of 404ing.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";

export async function GET() {
  try {
    await requireRole("owner");
    return NextResponse.json(
      { error: "Facebook login is disabled for Meta Ads Analytics. Connect with a System User access token in Settings > Meta > Ad Accounts." },
      { status: 410 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
