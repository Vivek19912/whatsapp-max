// ============================================================
// /lead-details/[token] — public, read-only lead details page.
//
// Access model: the URL token IS the credential (opaque bearer,
// SHA-256 hashed at rest — see src/lib/lead-assignment/
// detail-link.ts). Anyone holding a live link can view; expiry
// (30 days) and revocation bound that window. No login is
// required (salespeople open this from personal phones).
//
// Server component: resolves the token to its notification
// outbox row via the service-role client, selects only display
// fields, and renders the frozen enqueue-time structured
// snapshot. Every failure state (unknown / expired / revoked /
// malformed) renders the SAME generic message — the page never
// discloses which case occurred or any lead/account data.
//
// Presentation is shared with the authenticated internal page
// (see LeadDetailsView) — token validation behaviour here is
// unchanged.
// ============================================================

import { ShieldAlert } from "lucide-react";

import { Card, CardContent } from "@/components/ui/card";
import { LeadDetailsView } from "@/components/lead-details/lead-details-view";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  loadLeadDetailLink,
  parseLeadDetailEntries,
} from "@/lib/lead-assignment/detail-link";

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
  const resolved = await loadLeadDetailLink(db, token);
  if (!resolved.ok) return <InvalidLink />;

  const { row } = resolved;
  const entries = parseLeadDetailEntries(row.lead_details_structured);

  // Form name is display-only context; fetched by the row's own
  // form_id scoped to the row's account. Snapshot content itself
  // never comes from live form metadata.
  let formName: string | null = null;
  if (row.form_id) {
    const { data: form } = await db
      .from("meta_lead_forms")
      .select("form_name")
      .eq("id", row.form_id)
      .eq("account_id", row.account_id)
      .maybeSingle();
    const name = (form as { form_name?: string | null } | null)?.form_name;
    formName = typeof name === "string" && name.trim() !== "" ? name.trim() : null;
  }

  return (
    <LeadDetailsView
      leadName={row.lead_name}
      leadPhone={row.lead_phone}
      formName={formName}
      receivedAt={row.created_at}
      entries={entries}
    />
  );
}
