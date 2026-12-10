import { NextResponse } from "next/server";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";

export const dynamic = "force-dynamic";

// POST /api/plus-workspace/queue/release — release active reservation (close without submit)
export async function POST(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const runId = typeof body.flow_run_id === "string" ? body.flow_run_id : "";
    if (!runId) return NextResponse.json({ error: "flow_run_id is required." }, { status: 400 });
    await ctx.supabase
      .from("plus_workspace_reservations")
      .update({ status: "released" })
      .eq("account_id", ctx.accountId)
      .eq("flow_run_id", runId)
      .eq("agent_user_id", ctx.userId)
      .eq("status", "active");
    return NextResponse.json({ released: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
