// Plus Workspace — original lead sourcing (shared info, read-only)
// Canonical source: flow_runs + contacts + meta_lead_submissions.
// Never duplicates lead DB. Identity = flow_run_id.
// Only original enquiry data is exposed: flow answers + contact identity.
// Workspace sales (workspace_values/overrides) are never read here.

import type { SupabaseClient } from "@supabase/supabase-js";

export interface PlusOriginalLead {
  run_id: string;
  flow_id: string;
  flow_name: string | null;
  table_name: string;
  contact_id: string | null;
  conversation_id: string | null;
  name: string | null;
  phone: string | null;
  email: string | null;
  started_at: string;
  source: string | null;
  source_url: string | null;
  campaign: string | null;
  answers: Record<string, string | null>;
  answer_labels: Record<string, string>;
  meta: {
    meta_lead_id: string | null;
    form_id: string | null;
    ad_id: string | null;
    ad_name: string | null;
    campaign_name: string | null;
    is_organic: boolean | null;
  } | null;
}

function stripTablePrefix(name: string | null): string {
  const t = (name ?? "").trim();
  if (!t) return "Untitled";
  return t.replace(/^Meta Lead Ads\s*·\s*/, "");
}

// Internal vars keys never shown as questions (displayed elsewhere or system-only)
const INTERNAL_VARS_KEYS = new Set(["meta_lead_source", "phone_number_verified"]);

export async function fetchPlusOriginalLead(
  supabase: SupabaseClient,
  accountId: string,
  runId: string
): Promise<PlusOriginalLead | null> {
  const { data: run, error } = await supabase
    .from("flow_runs")
    .select("id, flow_id, contact_id, conversation_id, vars, status, started_at")
    .eq("id", runId)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error || !run) return null;
  const r = run as {
    id: string;
    flow_id: string;
    contact_id: string | null;
    conversation_id: string | null;
    vars: Record<string, unknown> | null;
    started_at: string;
  };
  const { data: flow } = await supabase
    .from("flows")
    .select("id, name, kind, meta_form_id")
    .eq("id", r.flow_id)
    .eq("account_id", accountId)
    .maybeSingle();
  const f = flow as { id: string; name: string | null; kind?: string | null; meta_form_id?: string | null } | null;

  let contact: { name: string | null; phone: string | null; email: string | null; source_url: string | null } | null = null;
  if (r.contact_id) {
    const { data: c } = await supabase
      .from("contacts")
      .select("name, phone, email, source_url")
      .eq("id", r.contact_id)
      .eq("account_id", accountId)
      .maybeSingle();
    const row = c as unknown as { name: string | null; phone: string | null; email: string | null; source_url: string | null } | null;
    contact = row ?? null;
  }
  const vars = (r.vars ?? {}) as Record<string, unknown>;

  // Resolve actual question labels: flow_nodes for Flow tables, meta_lead_forms for Meta.
  const labelByKey = new Map<string, string>();
  try {
    if ((f as { kind?: string } | null)?.kind === "meta_lead_ads") {
      const formDbId = (f as { meta_form_id?: string | null })?.meta_form_id ?? null;
      if (formDbId) {
        const { data: formRow } = await supabase
          .from("meta_lead_forms")
          .select("questions")
          .eq("id", formDbId)
          .eq("account_id", accountId)
          .maybeSingle();
        const raw = (formRow as { questions?: unknown } | null)?.questions;
        if (Array.isArray(raw)) {
          for (const q of raw as Array<Record<string, unknown>>) {
            const key = typeof q.key === "string" ? q.key : null;
            const label = typeof q.label === "string" && q.label.trim() !== "" ? q.label.trim() : key;
            if (key && label && !labelByKey.has(key)) labelByKey.set(key, label);
          }
        }
      }
    } else {
      const { data: nodes } = await supabase
        .from("flow_nodes")
        .select("node_key, node_type, config")
        .eq("flow_id", r.flow_id)
        .order("created_at", { ascending: true });
      for (const n of ((nodes ?? []) as Array<{ node_key: string; node_type: string; config?: Record<string, unknown> }>)) {
        const cfg = (n.config ?? {}) as Record<string, unknown>;
        const key = n.node_type === "collect_input" ? String(cfg.var_key ?? n.node_key) : n.node_key;
        const label =
          typeof cfg.label === "string" && cfg.label.trim() !== ""
            ? cfg.label.trim()
            : typeof cfg.prompt_text === "string" && cfg.prompt_text.trim() !== ""
              ? cfg.prompt_text.trim().slice(0, 80)
              : typeof cfg.header_text === "string" && cfg.header_text.trim() !== ""
                ? cfg.header_text.trim().slice(0, 80)
                : key;
        if (!labelByKey.has(key)) labelByKey.set(key, label);
      }
    }
  } catch {
    // labels fall back to humanized keys
  }

  const answers: Record<string, string | null> = {};
  const answer_labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (INTERNAL_VARS_KEYS.has(k)) continue;
    if (typeof v === "string") {
      answers[k] = v === "" ? null : v;
    } else if (typeof v === "number" || typeof v === "boolean") {
      answers[k] = String(v);
    } else {
      answers[k] = null;
    }
    answer_labels[k] = labelByKey.get(k) ?? (k.replace(/_+/g, " ").trim() || k);
  }
  const { data: sub } = await supabase
    .from("meta_lead_submissions")
    .select("meta_lead_id, form_id, ad_id, ad_name, campaign_name, is_organic")
    .eq("account_id", accountId)
    .eq("flow_run_id", r.id)
    .maybeSingle();
  const s = sub as {
    meta_lead_id: string | null;
    form_id: string | null;
    ad_id: string | null;
    ad_name: string | null;
    campaign_name: string | null;
    is_organic: boolean | null;
  } | null;

  const sourceRaw = typeof vars["meta_lead_source"] === "string" ? (vars["meta_lead_source"] as string) : null;
  return {
    run_id: r.id,
    flow_id: r.flow_id,
    flow_name: f?.name ?? null,
    table_name: stripTablePrefix(f?.name ?? null),
    contact_id: r.contact_id,
    conversation_id: r.conversation_id,
    name: contact?.name ?? (typeof vars["full_name"] === "string" ? (vars["full_name"] as string) : null),
    phone: contact?.phone ?? (typeof vars["phone_number"] === "string" ? (vars["phone_number"] as string) : null),
    email: contact?.email ?? (typeof vars["email"] === "string" ? (vars["email"] as string) : null),
    started_at: r.started_at,
    source: sourceRaw ?? "Other",
    source_url: contact?.source_url ?? null,
    campaign: s?.campaign_name ?? null,
    answers,
    answer_labels,
    meta: s
      ? {
          meta_lead_id: s.meta_lead_id,
          form_id: s.form_id,
          ad_id: s.ad_id,
          ad_name: s.ad_name,
          campaign_name: s.campaign_name,
          is_organic: s.is_organic,
        }
      : null,
  };
}
