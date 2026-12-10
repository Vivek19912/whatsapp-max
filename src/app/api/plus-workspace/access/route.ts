import { NextResponse } from "next/server";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { getPlusFeatureAccess } from "@/lib/plus-workspace/access";

export const dynamic = "force-dynamic";

// GET /api/plus-workspace/access — own feature access
export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const access = await getPlusFeatureAccess(ctx.supabase, ctx.accountId, ctx.userId, ctx.role);
    return NextResponse.json({ access, role: ctx.role });
  } catch (err) {
    return toErrorResponse(err);
  }
}
