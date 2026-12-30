// ============================================================
// /lead-details/[token] — public, read-only lead details page.
//
// Access model: the URL token IS the credential (opaque bearer,
// SHA-256 hashed at rest). Anyone holding a live link can view;
// expiry (30 days) and revocation bound that window. No login is
// required (salespeople open this from personal phones).
//
// Two token kinds resolve here (loadAnyLeadDetailLink):
//   - assignment: new-lead notification links. Renders the frozen
//     enqueue-time structured snapshot via LeadDetailsView —
//     behaviour unchanged.
//   - reminder: follow-up reminder links (one per recipient).
//     Renders ReminderLeadDetailsView with LIVE Workspace data
//     fetched fresh on every open (lead-assignment/workspace-
//     lead-details) above the original form answers (fallback
//     chain: latest assignment snapshot, else the linked Meta
//     submission). The enhanced layout applies ONLY to these.
//
// Every failure state (unknown / expired / revoked / malformed)
// renders the SAME generic message — the page never discloses
// which case occurred or any lead/account data.
// ============================================================

import { ShieldAlert } from "lucide-react";

import { Card, CardContent } from "@/components/ui/card";
import { LeadDetailsView } from "@/components/lead-details/lead-details-view";
import { ReminderLeadDetailsView } from "@/components/lead-details/reminder-lead-details-view";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { parseLeadDetailEntries } from "@/lib/lead-assignment/detail-link";
import {
  loadLiveWorkspaceLeadInfo,
  loadOriginalFormEntries,
} from "@/lib/lead-assignment/workspace-lead-details";
import { loadAnyLeadDetailLink } from "@/lib/followups/reminder-detail-link";

export const dynamic = "force-dynamic";

const INVALID_MESSAGE = "This lead details link is invalid or has expired.";

function InvalidLink() {
  return (
    <Card>
      <CardContent className="flex flex-col items-center gap-3 px-6 py-10 text-center">
        <ShieldAlert className="size-8 text-muted-foreground" aria-hidden />
        <p className="text-sm text-muted-foreground">{INVALID_MESSAGE}</p>
      </CardContent>
    </Card>
  );
}

export default async function LeadDetailsPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const db = supabaseAdmin();
  const resolved = await loadAnyLeadDetailLink(db, token);
  if (!resolved.ok) return <InvalidLink />;

  if (resolved.kind === "assignment") {
    const { row } = resolved;
    const entries = parseLeadDetailEntries(row.lead_details_structured);
    return <LeadDetailsView leadName={row.lead_name} entries={entries} />;
  }

  // Reminder link: needs its Workspace lead. A token whose
  // reminder lost its linkage (or never had one) is invalid for
  // this experience — generic message, no partial data.
  if (!resolved.sourceRunId) return <InvalidLink />;
  const [workspace, formEntries] = await Promise.all([
    loadLiveWorkspaceLeadInfo(db, {
      accountId: resolved.accountId,
      flowRunId: resolved.sourceRunId,
    }),
    loadOriginalFormEntries(db, {
      accountId: resolved.accountId,
      flowRunId: resolved.sourceRunId,
    }),
  ]);

  return (
    <ReminderLeadDetailsView
      leadName={workspace?.leadName ?? null}
      leadPhone={workspace?.leadPhone ?? null}
      workspaceEntries={workspace?.entries ?? []}
      formEntries={formEntries}
    />
  );
}
