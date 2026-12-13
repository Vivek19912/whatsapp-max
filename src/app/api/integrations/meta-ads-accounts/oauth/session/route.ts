// GET /api/integrations/meta-ads-accounts/oauth/session
//
// DISABLED: no OAuth sessions are issued anymore (manual System User
// tokens replaced the flow). Always reports no pending session.
// File retained (not deleted) so callers fail closed.
import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";

export async function GET() {
  try {
    await requireRole("owner");
    return NextResponse.json({ accounts: [], expired: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
