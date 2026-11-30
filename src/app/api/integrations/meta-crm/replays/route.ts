// GET /api/integrations/meta-crm/replays?original_event_id=
// POST /api/integrations/meta-crm/replays
//
// Explicit single-event dataset replay: submit one historical sent
// event to the account's CURRENT dataset. Read-only eligibility
// check (GET) returns the confirmation details; creation (POST,
// admin-only) enqueues exactly one replay row pinned to the current
// dataset and schedules the prompt drain. The drain transmits via
// Meta; this route never touches Meta itself.
//
// No bulk replay: one original event per request, one replay row
// per (original event, destination dataset) by unique key.
// Original ledger rows and claims are never modified here.

import { NextResponse } from "next/server";

import { getCurrentAccount, requireRole, toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { enqueueReplay, getReplayEligibility } from "@/lib/meta-crm/replays";
import { scheduleReplayDrainSoon } from "@/lib/meta-crm/trigger";

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const url = new URL(request.url);
    const originalEventId = (url.searchParams.get("original_event_id") ?? "").trim();
    if (!originalEventId) {
      return NextResponse.json({ error: "original_event_id is required." }, { status: 400 });
    }
    const eligibility = await getReplayEligibility(ctx.supabase, {
      accountId: ctx.accountId,
      originalEventId,
    });
    return NextResponse.json({ ok: true, ...eligibility });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("admin");
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const originalEventId = typeof body?.original_event_id === "string" ? body.original_event_id.trim() : "";
    if (!originalEventId) {
      return NextResponse.json({ error: "original_event_id is required." }, { status: 400 });
    }
    const outcome = await enqueueReplay(supabaseAdmin(), {
      accountId: ctx.accountId,
      originalEventId,
      actorUserId: ctx.userId,
    });
    if (!outcome.enqueued) {
      return NextResponse.json(
        { ok: false, queued: false, reason: outcome.reason },
        { status: 400 },
      );
    }
    scheduleReplayDrainSoon({ accountId: ctx.accountId, replayIds: [outcome.replayId] });
    return NextResponse.json({
      ok: true,
      queued: true,
      replayId: outcome.replayId,
      deduplicated: outcome.deduplicated,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
