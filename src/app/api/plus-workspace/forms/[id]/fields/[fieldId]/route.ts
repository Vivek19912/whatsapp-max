import { NextResponse } from "next/server";
import { requireRole, toErrorResponse } from "@/lib/auth/account";

export const dynamic = "force-dynamic";

// PUT /api/plus-workspace/forms/[id]/fields/[fieldId] — edit (admin, label/type safe)
// DELETE — archive (preserves history via snapshots)
export async function PUT(request: Request, context: { params: Promise<{ id: string; fieldId: string }> }) {
  try {
    const ctx = await requireRole("admin");
    const { id, fieldId } = await context.params;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
    const patch: Record<string, unknown> = {};
    if (typeof body.label === "string" && body.label.trim() !== "") patch.label = body.label.trim().slice(0, 120);
    if (typeof body.required === "boolean") patch.required = body.required;
    if (typeof body.placeholder === "string" || body.placeholder === null) patch.placeholder = body.placeholder;
    if (typeof body.description === "string" || body.description === null) patch.description = body.description;
    if (typeof body.position === "number" && Number.isFinite(body.position)) patch.position = Math.trunc(body.position);
    if (body.options !== undefined) {
      const opts = Array.isArray(body.options) ? (body.options as unknown[]).map((o) => String(o).trim()).filter(Boolean) : null;
      patch.options = opts;
    }
    if (body.visibility !== undefined) patch.visibility = body.visibility;
    if (Object.keys(patch).length === 0) return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    const { data, error } = await ctx.supabase
      .from("plus_workspace_form_fields")
      .update(patch)
      .eq("id", fieldId)
      .eq("form_id", id)
      .eq("account_id", ctx.accountId)
      .select("*")
      .maybeSingle();
    if (error) throw error;
    if (!data) return NextResponse.json({ error: "Field not found." }, { status: 404 });
    return NextResponse.json({ field: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(_request: Request, context: { params: Promise<{ id: string; fieldId: string }> }) {
  try {
    const ctx = await requireRole("admin");
    const { id, fieldId } = await context.params;
    const { data, error } = await ctx.supabase
      .from("plus_workspace_form_fields")
      .update({ archived: true })
      .eq("id", fieldId)
      .eq("form_id", id)
      .eq("account_id", ctx.accountId)
      .select("id")
      .maybeSingle();
    if (error) throw error;
    if (!data) return NextResponse.json({ error: "Field not found." }, { status: 404 });
    return NextResponse.json({ archived: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
