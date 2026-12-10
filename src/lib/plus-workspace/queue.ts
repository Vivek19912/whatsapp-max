// Plus Workspace — queue eligibility + priority (server helpers)
// Spec §§9, 12. No Workspace sales fields are read for stage.

import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizePlusPriority, type PlusPriorityCategory } from "./constants";

export interface PlusQueueSettings {
  calling_priority: PlusPriorityCategory[];
  historical_eligibility: { flow_ids: string[] | null; since: string | null; include_all: boolean; auto_future: boolean };
  activated_at: string | null;
}

export async function loadPlusQueueSettings(
  supabase: SupabaseClient,
  accountId: string
): Promise<PlusQueueSettings> {
  const { data } = await supabase
    .from("plus_workspace_settings")
    .select("calling_priority, historical_eligibility, activated_at")
    .eq("account_id", accountId)
    .maybeSingle();
  const row = data as {
    calling_priority?: unknown;
    historical_eligibility?: unknown;
    activated_at?: string | null;
  } | null;
  return {
    calling_priority: normalizePlusPriority(row?.calling_priority),
    historical_eligibility: (() => {
      const e = (() => {
        try {
          const v = row?.historical_eligibility as unknown;
          if (!v) return { flow_ids: null, since: null, include_all: false, auto_future: true };
          const o = v as Record<string, unknown>;
          return {
            flow_ids: Array.isArray(o.flow_ids) ? (o.flow_ids.filter((x) => typeof x === "string") as string[]) : null,
            since: typeof o.since === "string" ? o.since : null,
            include_all: o.include_all === true,
            auto_future: o.auto_future !== false,
          };
        } catch {
          return { flow_ids: null, since: null, include_all: false, auto_future: true };
        }
      })();
      return e;
    })(),
    activated_at: row?.activated_at ?? null,
  };
}

export interface PlusCandidate {
  run_id: string;
  flow_id: string;
  started_at: string;
  stage: string | null;
  next_followup_at: string | null;
  last_outcome: string | null;
  has_disposition: boolean;
}

export function categorizePlusLead(c: PlusCandidate, nowMs: number): PlusPriorityCategory | "closed" | null {
  if (c.stage === "converted" || c.stage === "lost") return "closed";
  const f = c.next_followup_at ? Date.parse(c.next_followup_at) : NaN;
  const hasFollow = Number.isFinite(f);
  // 10-minute early eligibility: follow-up due from (scheduled - 10m).
  // Example: 11:00 scheduled => eligible from 10:50.
  // overdue = strictly past (< now); due = within [now, now+10m] window (eligible early);
  // retry = not_connected + eligible (<= now+10m). Precedence decides overlaps.
  const EARLY_MS = 10 * 60 * 1000;
  const isOverdue = hasFollow && f < nowMs;
  const isEligible = hasFollow && f <= nowMs + EARLY_MS;
  const isDueWindow = hasFollow && f >= nowMs && f <= nowMs + EARLY_MS;
  if (!c.has_disposition) {
    // New lead: no completed disposition. Future follow-ups beyond early window never eligible.
    if (hasFollow && f > nowMs + EARLY_MS) return null;
    return "new";
  }
  if (isOverdue) {
    return "overdue";
  }
  if (isDueWindow) return "due";
  // Retry covers not_connected leads whose follow-up is eligible (including overdue already handled).
  // Overdue not_connected already returns overdue above (higher precedence if configured first).
  if (c.last_outcome === "not_connected" && isEligible) return "retry";
  // Connected leads with eligible follow-up but not in due window (i.e. overdue handled, future in window handled)
  // fall through to due-equivalent: if eligible and not overdue/new, treat as due.
  if (isEligible) return "due";
  return null;
}

export function orderPlusCandidates(
  candidates: PlusCandidate[],
  priority: PlusPriorityCategory[],
  nowMs: number
): PlusCandidate[] {
  const scored = candidates
    .map((c) => ({ c, cat: categorizePlusLead(c, nowMs) }))
    .filter((s) => s.cat !== null && s.cat !== "closed") as { c: PlusCandidate; cat: PlusPriorityCategory }[];
  const rank = new Map(priority.map((p, i) => [p, i]));
  scored.sort((a, b) => {
    const ra = rank.get(a.cat) ?? 99;
    const rb = rank.get(b.cat) ?? 99;
    if (ra !== rb) return ra - rb;
    // Tie-breakers: follow-ups earliest first; new oldest submission first
    if (a.cat === "new" || b.cat === "new") {
      const ta = Date.parse(a.c.started_at);
      const tb = Date.parse(b.c.started_at);
      if (ta !== tb) return ta - tb;
    } else {
      const fa = a.c.next_followup_at ? Date.parse(a.c.next_followup_at) : 0;
      const fb = b.c.next_followup_at ? Date.parse(b.c.next_followup_at) : 0;
      if (fa !== fb) return fa - fb;
    }
    return a.c.run_id.localeCompare(b.c.run_id);
  });
  return scored.map((s) => s.c);
}
