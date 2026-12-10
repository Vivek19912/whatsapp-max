import { NextResponse } from "next/server";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";

export const dynamic = "force-dynamic";

// POST /api/plus-workspace/queue/heartbeat — renew own active reservation (internal reliability, no UI timer)
export async function POST(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const reservationId = typeof body.reservation_id === "string" ? body.reservation_id : "";
    if (!reservationId) return NextResponse.json({ error: "reservation_id is required." }, { status: 400 });
    const { data, error } = await ctx.supabase.rpc("renew_plus_reservation", {
      p_reservation_id: reservationId,
      p_ttl_seconds: 600,
    });
    if (error) throw error;
    if (data !== true) return NextResponse.json({ error: "Session expired." }, { status: 410 });
    return NextResponse.json({ renewed: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
