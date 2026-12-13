// GET /api/integrations/meta-ads-accounts/oauth/callback
//
// DISABLED: Meta Ads Analytics no longer uses Facebook login, so this
// callback never initiates a connection. Any visit (bookmarks, stale
// Meta redirects) lands back in Settings with a clear status.
// No token exchange, no session creation. File retained (not deleted).
import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { oauthSettingsRedirect } from "@/lib/meta-ads-analytics/oauth";

export async function GET(request: Request) {
  try {
    const response = NextResponse.redirect(oauthSettingsRedirect(request, "error", "disabled"));
    response.cookies.set("wacrm_meta_ads_oauth_state", "", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/api/integrations/meta-ads-accounts/oauth",
      maxAge: 0,
    });
    return response;
  } catch (err) {
    return toErrorResponse(err);
  }
}
