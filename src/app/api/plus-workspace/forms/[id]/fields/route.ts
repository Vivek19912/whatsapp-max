import { NextResponse } from "next/server";
import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { isPlusFieldType } from "@/lib/plus-workspace/constants";

export const dynamic = "force-dynamic";

// POST /api/plus-workspace/forms/[id]/fields — add field (admin)
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole("admin");
    const { id } = await context.params;
    const { data: form } = await ctx.supabase
      .from("plus_workspace_forms")
      .select("id")
      .eq("id", id)
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    if (!form) return NextResponse.json({ error: "Form not found." }, { status: 404 });
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const label = typeof body?.label === "string" ? body.label.trim() : "";
    const fieldType = body?.field_type;
    if (!label) return NextResponse.json({ error: "Field label is required." }, { status: 400 });
    if (label.length > 120) return NextResponse.json({ error: "Label must be 120 characters or fewer." }, { status: 400 });
    if (!isPlusFieldType(fieldType)) return NextResponse.json({ error: "Unknown field type." }, { status: 400 });
    const options = Array.isArray(body?.options) ? (body.options as unknown[]).map((o) => String(o).trim()).filter(Boolean) : null;
    if ((fieldType === "dropdown" || fieldType === "radio" || fieldType === "checkbox") && (!options || options.length === 0))
      return NextResponse.json({ error: "Selectable fields need at least one option." }, { status: 400 });
    const fieldKey = `f_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const { data: existing } = await ctx.supabase
      .from("plus_workspace_form_fields")
      .select("position")
      .eq("account_id", ctx.accountId)
      .eq("form_id", id)
      .order("position", { ascending: false })
      .limit(1);
    const nextPos = (((existing ?? []) as Array<{ position: number }>)[0]?.position ?? -1) + 1;
    const { data, error } = await ctx.supabase
      .from("plus_workspace_form_fields")
      .insert({
        account_id: ctx.accountId,
        form_id: id,
        field_key: fieldKey,
        label,
        field_type: fieldType,
        required: body?.required === true,
        placeholder: typeof body?.placeholder === "string" ? (body.placeholder as string).slice(0, 200) : null,
        description: typeof body?.description === "string" ? (body.description as string).slice(0, 500) : null,
        position: nextPos,
        options,
        visibility: (body?.visibility ?? null) as unknown,
      })
      .select("*")
      .maybeSingle();
    if (error) throw error;
    return NextResponse.json({ field: data }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
