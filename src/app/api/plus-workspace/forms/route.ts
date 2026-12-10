import { NextResponse } from "next/server";
import { getCurrentAccount, requireRole, toErrorResponse } from "@/lib/auth/account";
import { isPlusFieldType } from "@/lib/plus-workspace/constants";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GET /api/plus-workspace/forms?flow_id= — list forms + resolve effective published form
export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const flowId = new URL(request.url).searchParams.get("flow_id");
    const { data: forms, error } = await ctx.supabase
      .from("plus_workspace_forms")
      .select("id, flow_id, status, created_at, updated_at")
      .eq("account_id", ctx.accountId)
      .order("created_at", { ascending: true });
    if (error) throw error;
    const list = (forms ?? []) as Array<{ id: string; flow_id: string | null; status: string }>;
    let effective: { id: string; flow_id: string | null } | null = null;
    if (flowId && UUID_RE.test(flowId)) {
      effective = list.find((f) => f.flow_id === flowId && f.status === "published") ?? null;
    }
    if (!effective) {
      effective = list.find((f) => f.flow_id === null && f.status === "published") ?? null;
    }
    let fields: unknown[] = [];
    let version: unknown = null;
    if (effective) {
      const { data: frows } = await ctx.supabase
        .from("plus_workspace_form_fields")
        .select("id, field_key, label, field_type, required, placeholder, description, position, options, visibility, archived")
        .eq("account_id", ctx.accountId)
        .eq("form_id", effective.id)
        .eq("archived", false)
        .order("position", { ascending: true });
      fields = (frows ?? []) as unknown[];
      const { data: vrows } = await ctx.supabase
        .from("plus_workspace_form_versions")
        .select("id, version_number, published_at")
        .eq("account_id", ctx.accountId)
        .eq("form_id", effective.id)
        .order("version_number", { ascending: false })
        .limit(1);
      version = ((vrows ?? []) as unknown[])[0] ?? null;
    }
    return NextResponse.json({ forms: list, effective_form_id: effective?.id ?? null, fields, version });
  } catch (err) {
    return toErrorResponse(err);
  }
}

// POST /api/plus-workspace/forms — create default or campaign form (admin)
export async function POST(request: Request) {
  try {
    const ctx = await requireRole("admin");
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const flowId = typeof body?.flow_id === "string" && body.flow_id.trim() !== "" ? body.flow_id.trim() : null;
    if (flowId && !UUID_RE.test(flowId)) return NextResponse.json({ error: "flow_id must be a valid id." }, { status: 400 });
    if (flowId) {
      const { data: flow } = await ctx.supabase
        .from("flows")
        .select("id")
        .eq("id", flowId)
        .eq("account_id", ctx.accountId)
        .maybeSingle();
      if (!flow) return NextResponse.json({ error: "Table not found." }, { status: 404 });
    }
    void isPlusFieldType;
    const { data, error } = await ctx.supabase
      .from("plus_workspace_forms")
      .upsert({ account_id: ctx.accountId, flow_id: flowId, status: "draft", created_by: ctx.userId }, { onConflict: "account_id,flow_id" })
      .select("id, flow_id, status")
      .maybeSingle();
    if (error) throw error;
    return NextResponse.json({ form: data }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
