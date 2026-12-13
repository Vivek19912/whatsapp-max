import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { getPlusFeatureAccess, canUsePlusWorkspace } from "@/lib/plus-workspace/access";
import { loadPlusQueueSettings, orderPlusCandidates, categorizePlusLead, type PlusCandidate } from "@/lib/plus-workspace/queue";
import { fetchPlusOriginalLead } from "@/lib/plus-workspace/lead-info";
import { isPlusQueueDebug, resolveEmptyReason } from "@/lib/plus-workspace/queue-debug";

export const dynamic = "force-dynamic";

// Temporary Plus Workspace queue diagnostics (see lib/plus-workspace/queue-debug.ts).
// Disabled by default: every log and the X-Plus-Queue-Req header below are
// no-ops unless PLUS_QUEUE_DEBUG is exactly "true". No behaviour changes.
function shortId(v: string | null | undefined): string | null {
  return typeof v === "string" && v.length >= 8 ? v.slice(0, 8) : null;
}

function dbg(reqId: string | null, stage: string, fields: Record<string, unknown>): void {
  if (!reqId) return;
  console.info("[plus-queue-debug]", reqId, stage, fields);
}

function withDbgHeaders(reqId: string | null, init?: ResponseInit): ResponseInit | undefined {
  if (!reqId) return init;
  const headers = new Headers(init?.headers as HeadersInit | undefined);
  headers.set("X-Plus-Queue-Req", reqId);
  return { ...init, headers };
}

// POST /api/plus-workspace/queue/next — Start Calling: reserve next eligible lead
// Uses indexed RPC filtering BEFORE limiting (no 200-row starvation).
// Follow-up eligible from 10 minutes before scheduled time (both Connected/Not Connected).
// Priority ordering applied inside the RPC before LIMIT.
export async function POST(request: Request) {
  const DEBUG = isPlusQueueDebug();
  const reqId: string | null = DEBUG
    ? (() => {
        try {
          return randomUUID().slice(0, 8);
        } catch {
          return Math.random().toString(36).slice(2, 10);
        }
      })()
    : null;
  const t0 = Date.now();
  const hasAuthCookie = (request.headers.get("cookie") ?? "").length > 0;
  try {
    const tAuth0 = Date.now();
    const ctx = await getCurrentAccount();
    if (ctx.role === "viewer") return NextResponse.json({ error: "Viewers cannot call." }, withDbgHeaders(reqId, { status: 403 }));
    const access = await getPlusFeatureAccess(ctx.supabase, ctx.accountId, ctx.userId, ctx.role);
    if (!canUsePlusWorkspace(access, ctx.role))
      return NextResponse.json({ error: "Workspace Plus is not enabled for this user." }, withDbgHeaders(reqId, { status: 403 }));
    dbg(reqId, "auth", {
      ok: true,
      ms: Date.now() - tAuth0,
      account: shortId(ctx.accountId),
      user: shortId(ctx.userId),
      role: ctx.role,
      workspace: access.workspace_enabled,
      plus: access.plus_enabled,
      restrictedPending: ctx.role === "agent",
      client: "ssr-buffered-user-session",
      hasAuthCookie,
    });

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const filterFlowId = typeof body.flow_id === "string" && body.flow_id.trim() !== "" ? body.flow_id.trim() : null;
    const rawCategory = typeof body.category === "string" ? body.category.trim() : null;
    const filterCategory = rawCategory === "new" || rawCategory === "follow_up" || rawCategory === "not_connected" ? rawCategory : rawCategory == null || rawCategory === "" ? null : "__invalid__";

    const tSettings0 = Date.now();
    const settings = await loadPlusQueueSettings(ctx.supabase, ctx.accountId);
    const settingsMs = Date.now() - tSettings0;
    const elig = settings.historical_eligibility;
    const nowMs = Date.now();
    const settingsRowFound = settings.activated_at != null;
    const usedDefaults = !settingsRowFound;
    // auto_future=false with no explicit historical scope => empty by design
    if (elig.auto_future === false && !elig.include_all && !elig.since && !(elig.flow_ids && elig.flow_ids.length > 0)) {
      const reason = resolveEmptyReason({ scopeBlocked: true, orderedCount: 0 });
      dbg(reqId, "settings", {
        ms: settingsMs, ok: true, rowFound: settingsRowFound, usedDefaults,
        includeAll: elig.include_all, autoFuture: elig.auto_future, since: elig.since ?? null,
        flowCount: elig.flow_ids?.length ?? 0, hasCutoff: false, priority: settings.calling_priority,
      });
      dbg(reqId, "final", { totalMs: Date.now() - t0, lead: false, reason });
      return NextResponse.json({ lead: null, message: "No leads available for calling right now." }, withDbgHeaders(reqId));
    }
    dbg(reqId, "settings", {
      ms: settingsMs, ok: true, rowFound: settingsRowFound, usedDefaults,
      includeAll: elig.include_all, autoFuture: elig.auto_future, since: elig.since ?? null,
      flowCount: elig.flow_ids ? elig.flow_ids.length : null,
      hasCutoff: !elig.include_all && (elig.since != null || settings.activated_at != null),
      priority: settings.calling_priority,
    });

    let flowIds: string[] | null = null;
    if (filterFlowId) {
      const { data: f } = await ctx.supabase.from("flows").select("id").eq("id", filterFlowId).eq("account_id", ctx.accountId).maybeSingle();
      if (!f) return NextResponse.json({ error: "Table not found." }, withDbgHeaders(reqId, { status: 404 }));
      // Campaign scope narrows the authorized queue scope, never expands it:
      // reject a campaign outside the account's configured historical scope.
      if (elig.flow_ids && elig.flow_ids.length > 0 && !elig.flow_ids.includes(filterFlowId)) {
        return NextResponse.json({ error: "Table not found." }, withDbgHeaders(reqId, { status: 404 }));
      }
      flowIds = [filterFlowId];
    } else if (elig.flow_ids && elig.flow_ids.length > 0) {
      flowIds = elig.flow_ids;
    }

    let restricted = false;
    if (ctx.role === "agent") {
      const { resolveWorkspaceVisibility } = await import("@/lib/inbox/assignment-access");
      const vis = await resolveWorkspaceVisibility(ctx.supabase, ctx.accountId, ctx.userId, "agent");
      restricted = vis.restricted;
    }
    dbg(reqId, "visibility", { restricted });

    // Activated-at stable cutoff (never moves on general settings edits)
    let activatedAt = settings.activated_at;
    let settingsBootstrapWrite = false;
    if (!activatedAt) {
      // First run: establish activation now so only future leads queue by default.
      activatedAt = new Date().toISOString();
      settingsBootstrapWrite = true;
      await ctx.supabase
        .from("plus_workspace_settings")
        .upsert({ account_id: ctx.accountId, activated_at: activatedAt }, { onConflict: "account_id" });
    }
    if (settingsBootstrapWrite) dbg(reqId, "settings-bootstrap", { wroteActivatedAt: true });

    const tRpc0 = Date.now();
    if (filterCategory === "__invalid__") {
      return NextResponse.json({ lead: null, message: "No leads available for calling in this category right now." }, withDbgHeaders(reqId));
    }
    // Global + My Campaigns use the untouched 201 queue RPC.
    // My Leads category calling uses the distinct category RPC (never falls back).
    const useCategoryRpc = filterCategory !== null;
    const { data: rows, error: rpcErr } = useCategoryRpc
      ? await ctx.supabase.rpc("get_plus_category_queue_candidates", {
          p_flow_ids: flowIds,
          p_since: elig.since,
          p_include_all: elig.include_all === true,
          p_activated_at: activatedAt,
          p_restricted: restricted,
          p_priority: settings.calling_priority,
          p_limit: 100,
          p_category: filterCategory,
        })
      : await ctx.supabase.rpc("get_plus_queue_candidates", {
          p_flow_ids: flowIds,
          p_since: elig.since,
          p_include_all: elig.include_all === true,
          p_activated_at: activatedAt,
          p_restricted: restricted,
          p_priority: settings.calling_priority,
          p_limit: 100,
        });
    const rpcMs = Date.now() - tRpc0;
    if (rpcErr) {
      const code = (rpcErr as { code?: string }).code ?? "unknown";
      dbg(reqId, "rpc", { ms: rpcMs, errorCode: code, rowCount: -1 });
      throw rpcErr;
    }
    const rpcRows = ((rows ?? []) as Array<{
      run_id: string; flow_id: string; started_at: string;
      stage: string | null; next_followup_at: string | null;
      has_disposition: boolean; last_outcome: string | null;
    }>);
    dbg(reqId, "rpc", {
      ms: rpcMs, errorCode: null, nullResponse: rows == null, rowCount: rpcRows.length,
      params: {
        flowCount: flowIds ? flowIds.length : null,
        includeAll: elig.include_all === true, restricted, priority: settings.calling_priority, limit: 100,
      },
    });

    const candidates: PlusCandidate[] = rpcRows.map((r) => ({
      run_id: r.run_id,
      flow_id: r.flow_id,
      started_at: r.started_at,
      stage: r.stage,
      next_followup_at: r.next_followup_at,
      last_outcome: r.last_outcome,
      has_disposition: r.has_disposition,
    }));

    const ordered = orderPlusCandidates(candidates, settings.calling_priority, nowMs);
    if (reqId) {
      const perCat: Record<string, number> = { overdue: 0, due: 0, new: 0, retry: 0, closed: 0, dropped: 0 };
      for (const c of candidates) {
        const cat = categorizePlusLead(c, nowMs);
        if (cat === null) perCat.dropped += 1;
        else perCat[cat] += 1;
      }
      dbg(reqId, "categorize", { before: candidates.length, after: ordered.length, perCat });
    }
    if (ordered.length === 0) {
      const reason = resolveEmptyReason({ scopeBlocked: false, orderedCount: 0 });
      dbg(reqId, "final", { totalMs: Date.now() - t0, lead: false, reason, processed: 0, rejected: 0 });
      return NextResponse.json({ lead: null, message: filterCategory ? "No leads available for calling in this category right now." : "No leads available for calling right now." }, withDbgHeaders(reqId));
    }

    // Try to claim in priority order; continue past legitimate contention, fail on unexpected DB errors.
    // - Empty result / P0002 from claim = another agent holds it or lead not authorized for this agent → try next.
    // - Any other DB error = infrastructure failure → 500, never misreported as empty queue.
    let unexpectedClaimError: unknown = null;
    let claimOk = 0;
    let claimP0002 = 0;
    let claimEmpty = 0;
    let claimErrorOther = 0;
    let fetchNull = 0;
    let processed = 0;
    for (const cand of ordered) {
      processed += 1;
      const tClaim0 = Date.now();
      const { data: claimed, error: claimErr } = await ctx.supabase.rpc("claim_plus_lead", {
        p_flow_run_id: cand.run_id,
        p_ttl_seconds: 600,
      });
      const claimMs = Date.now() - tClaim0;
      if (claimErr) {
        const code = (claimErr as { code?: string }).code ?? "unknown";
        // P0002 = raise_exception in claim (not authenticated / no account / lead not found / assignment).
        // For per-lead assignment denials, skip to next candidate; for auth-wide failures, abort.
        if (code === "P0002") {
          claimP0002 += 1;
          dbg(reqId, "claim", { run: shortId(cand.run_id), ms: claimMs, outcome: "skipped-p0002" });
          continue;
        }
        claimErrorOther += 1;
        dbg(reqId, "claim", { run: shortId(cand.run_id), ms: claimMs, outcome: "error", code });
        unexpectedClaimError = claimErr;
        break;
      }
      const claimRows = (claimed ?? []) as Array<{ reservation_id: string; expires_at: string }>;
      // claim_plus_lead returns table; supabase-js returns array. Handle both.
      const resId = Array.isArray(claimRows) && claimRows.length > 0 ? claimRows[0].reservation_id : null;
      if (resId) {
        claimOk += 1;
        const tFetch0 = Date.now();
        const lead = await fetchPlusOriginalLead(ctx.supabase, ctx.accountId, cand.run_id);
        const fetchMs = Date.now() - tFetch0;
        if (!lead) {
          fetchNull += 1;
          dbg(reqId, "lead", { run: shortId(cand.run_id), ms: fetchMs, outcome: "fetch-null" });
          // Lead vanished between claim and fetch (deleted/archived) — release our lock, try next.
          await ctx.supabase
            .from("plus_workspace_reservations")
            .update({ status: "released" })
            .eq("account_id", ctx.accountId)
            .eq("flow_run_id", cand.run_id)
            .eq("agent_user_id", ctx.userId)
            .eq("status", "active");
          continue;
        }
        dbg(reqId, "final", {
          totalMs: Date.now() - t0, lead: true, stage: cand.stage ?? "in_progress",
          hasFollowup: cand.next_followup_at != null, processed,
          claimOk, claimP0002, claimEmpty, claimErrorOther, fetchNull,
        });
        return NextResponse.json({
          lead,
          plus_state: {
            stage: cand.stage ?? "in_progress",
            next_followup_at: cand.next_followup_at ?? null,
            has_disposition: cand.has_disposition,
          },
          reservation_id: resId,
          reservation_expires_in_seconds: 600,
        }, withDbgHeaders(reqId));
      } else {
        claimEmpty += 1;
        dbg(reqId, "claim", { run: shortId(cand.run_id), ms: claimMs, outcome: "empty" });
      }
      // Empty result = held by another agent (or stale) — try next candidate.
    }
    if (unexpectedClaimError) {
      const code = (unexpectedClaimError as { code?: string }).code ?? "unknown";
      dbg(reqId, "final", { totalMs: Date.now() - t0, lead: false, reason: "error-thrown", code, processed });
      throw unexpectedClaimError;
    }
    const reason = resolveEmptyReason({ scopeBlocked: false, orderedCount: ordered.length });
    dbg(reqId, "final", {
      totalMs: Date.now() - t0, lead: false, reason, processed,
      claimOk, claimP0002, claimEmpty, claimErrorOther, fetchNull,
    });
    return NextResponse.json({ lead: null, message: filterCategory ? "No leads available for calling in this category right now." : "No leads available for calling right now." }, withDbgHeaders(reqId));
  } catch (err) {
    const code = (err as { code?: string }).code ?? (err instanceof Error ? err.name : "unknown");
    dbg(reqId, "error", { totalMs: Date.now() - t0, code });
    const res = toErrorResponse(err);
    if (reqId) res.headers.set("X-Plus-Queue-Req", reqId);
    return res;
  }
}
