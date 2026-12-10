import { NextResponse } from "next/server";
import { getCurrentAccount, requireRole, toErrorResponse } from "@/lib/auth/account";

export const dynamic = "force-dynamic";

// GET /api/plus-workspace/forms/[id] — form + fields + versions
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await getCurrentAccount();
    const { id } = await context.params;
    const { data: form } = await ctx.supabase
      .from("plus_workspace_forms")
      .select("id, flow_id, status, created_at, updated_at")
      .eq("id", id)
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    if (!form) return NextResponse.json({ error: "Form not found." }, { status: 404 });
    const { data: fields } = await ctx.supabase
      .from("plus_workspace_form_fields")
      .select("*")
      .eq("account_id", ctx.accountId)
      .eq("form_id", id)
      .order("position", { ascending: true });
    const { data: versions } = await ctx.supabase
      .from("plus_workspace_form_versions")
      .select("id, version_number, published_at")
      .eq("account_id", ctx.accountId)
      .eq("form_id", id)
      .order("version_number", { ascending: false });
    return NextResponse.json({ form, fields: fields ?? [], versions: versions ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}

// PUT /api/plus-workspace/forms/[id] — publish (snapshot) or set status (admin)
export async function PUT(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireRole("admin");
    const { id } = await context.params;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const action = typeof body?.action === "string" ? body.action : "";
    const { data: form } = await ctx.supabase
      .from("plus_workspace_forms")
      .select("id")
      .eq("id", id)
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    if (!form) return NextResponse.json({ error: "Form not found." }, { status: 404 });

    if (action === "publish") {
      const { data: fields } = await ctx.supabase
        .from("plus_workspace_form_fields")
        .select("field_key, label, field_type, required, placeholder, description, position, options, visibility")
        .eq("account_id", ctx.accountId)
        .eq("form_id", id)
        .eq("archived", false)
        .order("position", { ascending: true });
      const { data: latest } = await ctx.supabase
        .from("plus_workspace_form_versions")
        .select("version_number")
        .eq("account_id", ctx.accountId)
        .eq("form_id", id)
        .order("version_number", { ascending: false })
        .limit(1);
      const nextVersion = (((latest ?? []) as Array<{ version_number: number }>)[0]?.version_number ?? 0) + 1;
      const { data: version, error: vErr } = await ctx.supabase
        .from("plus_workspace_form_versions")
        .insert({
          account_id: ctx.accountId,
          form_id: id,
          version_number: nextVersion,
          schema: (fields ?? []) as unknown[],
          published_by: ctx.userId,
        })
        .select("id, version_number, published_at")
        .maybeSingle();
      if (vErr) throw vErr;
      await ctx.supabase.from("plus_workspace_forms").update({ status: "published" }).eq("id", id).eq("account_id", ctx.accountId);
      return NextResponse.json({ version });
    }
    if (action === "unpublish") {
      await ctx.supabase.from("plus_workspace_forms").update({ status: "draft" }).eq("id", id).eq("account_id", ctx.accountId);
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: "Unknown action. Use publish|unpublish." }, { status: 400 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
