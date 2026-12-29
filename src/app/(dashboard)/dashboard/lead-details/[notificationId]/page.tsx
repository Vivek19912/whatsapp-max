// ============================================================
// /dashboard/lead-details/[notificationId] — AUTHENTICATED
// internal lead-details page (the Inbox "View Lead Details"
// button target). Session + account + per-lead authorization
// gate everything; the notification UUID is only a resource
// identifier, never a credential. Unauthenticated users never
// reach here (middleware protects the /dashboard prefix);
// authenticated-but-unauthorized and unknown/foreign ids all
// collapse to notFound() so existence elsewhere leaks nothing.
//
// Data source is the frozen enqueue-time structured snapshot on
// the outbox row itself (lead_details_structured) — never live
// form metadata. Bearer expiry/revocation do not apply here:
// session authorization supersedes the public-link window.
// ============================================================

import { notFound, redirect } from "next/navigation";

import { LeadDetailsView } from "@/components/lead-details/lead-details-view";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  ForbiddenError,
  TemporaryAuthError,
  UnauthorizedError,
  getCurrentAccount,
} from "@/lib/auth/account";
import {
  canAccessLeadDetailNotification,
  parseLeadDetailEntries,
} from "@/lib/lead-assignment/detail-link";

export const dynamic = "force-dynamic";

export default async function InternalLeadDetailsPage({
  params,
}: {
  params: Promise<{ notificationId: string }>;
}) {
  const { notificationId } = await params;

  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>;
  try {
    ctx = await getCurrentAccount();
  } catch (err) {
    if (err instanceof UnauthorizedError) redirect("/login");
    if (err instanceof TemporaryAuthError) notFound();
    if (err instanceof ForbiddenError) notFound();
    throw err;
  }

  const db = supabaseAdmin();
  const { data: rowData, error } = await db
    .from("lead_assignment_notifications")
    .select(
      "id, account_id, assignee_id, flow_id, flow_run_id, form_id, lead_name, lead_phone, lead_details_structured, created_at",
    )
    .eq("id", notificationId)
    .eq("account_id", ctx.accountId)
    .maybeSingle();
  if (error || !rowData) notFound();
  const row = rowData as {
    id: string;
    account_id: string;
    assignee_id: string | null;
    flow_id: string | null;
    flow_run_id: string | null;
    form_id: string | null;
    lead_name: string | null;
    lead_phone: string | null;
    lead_details_structured: unknown;
    created_at: string | null;
  };
  // Link-mode rows only: an inline row has no structured snapshot
  // to show here (its answers live in the Inbox body already).
  if (row.lead_details_structured === null || row.lead_details_structured === undefined) {
    notFound();
  }

  const allowed = await canAccessLeadDetailNotification(db, row, {
    userId: ctx.userId,
    role: ctx.role,
  });
  if (!allowed) notFound();

  const entries = parseLeadDetailEntries(row.lead_details_structured);

  // Minimal internal presentation: lead name + Q&A only. No phone,
  // form name, branding, or received-date metadata is fetched or
  // shown on this authenticated page.
  return (
    <LeadDetailsView
      variant="internal"
      leadName={row.lead_name}
      leadPhone={null}
      formName={null}
      receivedAt={null}
      entries={entries}
    />
  );
}
