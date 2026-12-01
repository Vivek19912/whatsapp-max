// GET /api/integrations/meta-crm/lead-events?flow_id=&run_id=
//
// Per-lead CRM event delivery states (powers the Lead Quality
// dropdown badges). Read-only: returns the latest ledger row per
// event name for this lead — Sent only after Meta confirms
// delivery, Queued while pending, Failed/Skipped as recorded.
// Never fabricates, never sends, never touches Meta.

import { NextResponse } from "next/server";

import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { getCrmFeedbackConfig } from "@/lib/meta-crm/feedback";
import { toCanonicalEventName } from "@/lib/meta-crm/lead-quality";

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const url = new URL(request.url);
    const flowId = (url.searchParams.get("flow_id") ?? "").trim();
    const runId = (url.searchParams.get("run_id") ?? "").trim();
    if (!flowId || !runId) {
      return NextResponse.json(
        { error: "flow_id and run_id are required." },
        { status: 400 },
      );
    }

    // Tenant isolation, same rule as the preview/save paths: the run
    // must belong to this account and flow.
    const { data: run, error: runErr } = await ctx.supabase
      .from("flow_runs")
      .select("id")
      .eq("id", runId)
      .eq("account_id", ctx.accountId)
      .eq("flow_id", flowId)
      .maybeSingle();
    if (runErr) throw runErr;
    if (!run) {
      return NextResponse.json({ error: "Run not found." }, { status: 404 });
    }

    // Cross-table identity: badges reflect the same Meta lead in ANY
    // Workspace table, not just this run. Resolve the lead, then
    // scope to the configured dataset (independent datasets keep
    // independent badges; without a configured dataset there is no
    // target to compare against, so fall back to this run's rows).
    const { data: sub, error: subErr } = await ctx.supabase
      .from("meta_lead_submissions")
      .select("meta_lead_id")
      .eq("account_id", ctx.accountId)
      .eq("flow_run_id", runId)
      .maybeSingle();
    if (subErr) throw subErr;
    const metaLeadId =
      (sub as { meta_lead_id?: unknown } | null)?.meta_lead_id ?? null;
    const config = await getCrmFeedbackConfig(ctx.supabase, ctx.accountId).catch(() => null);
    const datasetId =
      config && typeof config.dataset_id === "string" && config.dataset_id !== ""
        ? config.dataset_id
        : null;

    let query = ctx.supabase
      .from("meta_crm_events")
      .select("event_name, status, sent_at, updated_at, created_at, meta_lead_id, dataset_id, flow_run_id")
      .eq("account_id", ctx.accountId);
    if (typeof metaLeadId === "string" && metaLeadId !== "") {
      query = query.eq("meta_lead_id", metaLeadId);
      if (datasetId !== null) query = query.eq("dataset_id", datasetId);
    } else {
      // No Meta submission for this run (non-Meta lead): no event
      // could ever exist for it — keep the run-scoped fallback.
      query = query.eq("flow_run_id", runId);
    }
    const { data, error } = await query.order("created_at", { ascending: false });
    if (error) {
      // Missing table (migration 175 not applied) → honest empty
      // state, never a bare 500.
      if ((error as { code?: string }).code === "42P01") {
        return NextResponse.json({ ok: true, events: [] });
      }
      throw error;
    }
    type MiniRow = { event_name: unknown; status: unknown; sent_at: unknown; updated_at: unknown; created_at: unknown };
    const ledgerRows = ((data ?? []) as Array<MiniRow>).filter(
      (r) => typeof r.event_name === "string" && r.event_name !== "",
    );

    // Dataset replays to the current dataset count as delivery proof
    // for it: a historical X-sent event replayed to Y must read as
    // Sent under Y. Missing table (pre-188) → ledger only.
    let replayRows: MiniRow[] = [];
    try {
      let replayQuery = ctx.supabase
        .from("meta_crm_replays")
        .select("event_name, status, sent_at, updated_at, created_at, meta_lead_id, destination_dataset_id, flow_run_id, account_id")
        .eq("account_id", ctx.accountId);
      if (typeof metaLeadId === "string" && metaLeadId !== "") {
        replayQuery = replayQuery.eq("meta_lead_id", metaLeadId);
        if (datasetId !== null) replayQuery = replayQuery.eq("destination_dataset_id", datasetId);
        else replayQuery = replayQuery.eq("flow_run_id", runId);
      } else {
        replayQuery = replayQuery.eq("flow_run_id", runId);
      }
      const { data: replayData } = await replayQuery.order("created_at", { ascending: false });
      replayRows = ((replayData ?? []) as Array<MiniRow>).filter(
        (r) => typeof r.event_name === "string" && r.event_name !== "",
      );
    } catch {
      replayRows = [];
    }

    const rankStatus = (s: unknown): number =>
      s === "sent" ? 0 : s === "pending" ? 1 : s === "failed" ? 2 : 3;
    // Normalize legacy identifiers to canonical names for badge
    // lookup (presentation only — database rows stay untouched).
    // A legacy X-sent row counts toward the canonical Y badge.
    const normalized = [...ledgerRows, ...replayRows]
      .map((r) => {
        const raw = r.event_name as string;
        const canonical = toCanonicalEventName(raw) ?? raw;
        return { ...r, event_name: canonical };
      })
      .filter((r) => typeof r.event_name === "string" && r.event_name !== "");
    const combined = normalized.sort((a, b) => {
      const byStatus = rankStatus(a.status) - rankStatus(b.status);
      if (byStatus !== 0) return byStatus;
      return String(b.created_at ?? "") < String(a.created_at ?? "") ? -1 : 1;
    });
    const seen = new Set<string>();
    const events: Array<{
      eventName: string;
      status: string;
      sentAt: string | null;
      updatedAt: string;
    }> = [];
    for (const r of combined) {
      const name = r.event_name as string;
      if (seen.has(name)) continue;
      seen.add(name);
      events.push({
        eventName: name,
        status: typeof r.status === "string" ? r.status : "pending",
        sentAt: typeof r.sent_at === "string" ? r.sent_at : null,
        updatedAt: typeof r.updated_at === "string" ? r.updated_at : "",
      });
    }
    return NextResponse.json({ ok: true, events });
  } catch (err) {
    return toErrorResponse(err);
  }
}
