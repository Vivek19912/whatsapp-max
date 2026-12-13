// POST /api/integrations/meta-ads-accounts/select
//
// DISABLED: the OAuth-session selection step no longer exists. Connect
// with a System User access token via /manual-verify + /manual-connect.
// File retained (not deleted) so callers fail closed with guidance.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";

export async function POST() {
  try {
    await requireRole("owner");
    return NextResponse.json(
      { error: "OAuth-based selection is disabled. Verify a System User access token first, then connect from the verified list." },
      { status: 410 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
