import { NextResponse } from "next/server";
import { requireRole, getCurrentAccount, toErrorResponse } from "@/lib/auth/account";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GET /api/plus-workspace/members-access — roster with plus flags (admin+)
export async function GET() {
  try {
    const ctx = await requireRole("admin");
    const { data: members, error } = await ctx.supabase
      .from("profiles")
      .select("user_id, full_name, email, account_role")
      .eq("account_id", ctx.accountId)
      .order("full_name", { ascending: true });
    if (error) throw error;
    const { data: accessRows } = await ctx.supabase
      .from("plus_workspace_feature_access")
      .select("user_id, workspace_enabled, plus_enabled")
      .eq("account_id", ctx.accountId);
    const byUser = new Map(
      ((accessRows ?? []) as Array<{ user_id: string; workspace_enabled: boolean; plus_enabled: boolean }>).map((r) => [r.user_id, r])
    );
    return NextResponse.json({
      members: ((members ?? []) as Array<{ user_id: string; full_name: string | null; email: string | null; account_role: string }>).map((m) => ({
        ...m,
        workspace_enabled: byUser.get(m.user_id)?.workspace_enabled ?? true,
        plus_enabled: byUser.get(m.user_id)?.plus_enabled ?? (m.account_role === "owner" || m.account_role === "admin"),
      })),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

// PUT /api/plus-workspace/members-access — individual or bulk update
// Body: { user_id?, workspace_enabled?, plus_enabled?, apply_to_all?, workspace_only?: boolean, plus_only?: boolean, both?: boolean }
export async function PUT(request: Request) {
  try {
    const ctx = await requireRole("admin");
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });

    if (body.apply_to_all === true) {
      const w = body.workspace_enabled;
      const p = body.plus_enabled;
      if (typeof w !== "boolean" && typeof p !== "boolean")
        return NextResponse.json({ error: "Provide workspace_enabled and/or plus_enabled." }, { status: 400 });
      // Only agents are bulk-updated; owners/admins keep full access.
      const { data: agents } = await ctx.supabase
        .from("profiles")
        .select("user_id")
        .eq("account_id", ctx.accountId)
        .eq("account_role", "agent");
      const rows = ((agents ?? []) as Array<{ user_id: string }>).map((a) => ({
        account_id: ctx.accountId,
        user_id: a.user_id,
        ...(typeof w === "boolean" ? { workspace_enabled: w } : {}),
        ...(typeof p === "boolean" ? { plus_enabled: p } : {}),
        updated_by: ctx.userId,
      }));
      if (rows.length > 0) {
        const { error } = await ctx.supabase
          .from("plus_workspace_feature_access")
          .upsert(rows, { onConflict: "account_id,user_id" });
        if (error) throw error;
      }
      return NextResponse.json({ updated: rows.length });
    }

    const userId = body.user_id;
    if (typeof userId !== "string" || !UUID_RE.test(userId))
      return NextResponse.json({ error: "user_id must be a valid member id." }, { status: 400 });
    const patch: Record<string, boolean> = {};
    if (typeof body.workspace_enabled === "boolean") patch.workspace_enabled = body.workspace_enabled;
    if (typeof body.plus_enabled === "boolean") patch.plus_enabled = body.plus_enabled;
    if (Object.keys(patch).length === 0)
      return NextResponse.json({ error: "Nothing to update." }, { status: 400 });

    // Verify target belongs to this account
    const { data: profile } = await ctx.supabase
      .from("profiles")
      .select("user_id, account_id, account_role")
      .eq("user_id", userId)
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    if (!profile) return NextResponse.json({ error: "Choose a team member from this account." }, { status: 400 });

    const { data, error } = await ctx.supabase
      .from("plus_workspace_feature_access")
      .upsert({ account_id: ctx.accountId, user_id: userId, updated_by: ctx.userId, ...patch }, { onConflict: "account_id,user_id" })
      .select("user_id, workspace_enabled, plus_enabled")
      .maybeSingle();
    if (error) throw error;
    return NextResponse.json({ access: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}

// Keep unused import referenced for lint
void getCurrentAccount;
