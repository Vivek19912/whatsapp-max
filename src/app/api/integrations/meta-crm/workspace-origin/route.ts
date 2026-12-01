// GET /api/integrations/meta-crm/workspace-origin?flow_id=&run_id=&event_name=
//
// Read-only lookup for the Workspace Lead Quality dropdown:
// reports the delivery state for the CURRENT configured dataset
// and, when Not sent there, identifies the historical sent
// occurrence to submit. Never writes, never touches Meta.
// Submission reuses POST /api/integrations/meta-crm/replays.

import { NextResponse } from "next/server";

import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { isCrmEventName } from "@/lib/meta-crm/lead-quality";
import { getWorkspaceOrigin } from "@/lib/meta-crm/workspace-origin";

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const url = new URL(request.url);
    const flowId = (url.searchParams.get("flow_id") ?? "").trim();
    const runId = (url.searchParams.get("run_id") ?? "").trim();
    const eventNameRaw = (url.searchParams.get("event_name") ?? "").trim();
    if (!flowId || !runId) {
      return NextResponse.json(
        { error: "flow_id and run_id are required." },
        { status: 400 },
      );
    }
    if (!eventNameRaw || !isCrmEventName(eventNameRaw)) {
      return NextResponse.json(
        { error: "Valid event_name is required." },
        { status: 400 },
      );
    }
    const out = await getWorkspaceOrigin(ctx.supabase, {
      accountId: ctx.accountId,
      flowId,
      runId,
      eventName: eventNameRaw,
    });
    return NextResponse.json({ ok: true, ...out });
  } catch (err) {
    return toErrorResponse(err);
  }
}
