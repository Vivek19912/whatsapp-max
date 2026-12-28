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
// ============================================================

import { Phone, ShieldAlert } from "lucide-react";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  loadLeadDetailLink,
  parseLeadDetailEntries,
} from "@/lib/lead-assignment/detail-link";
import { PRODUCT_NAME } from "@/lib/site";

export const dynamic = "force-dynamic";

const INVALID_MESSAGE = "This lead details link is invalid or has expired.";

function formatReceivedDate(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("en-IN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "Asia/Kolkata",
  }).format(date);
}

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

  const receivedAt = formatReceivedDate(row.created_at);
  const phoneDigits = (row.lead_phone ?? "").replace(/[^\d+]/g, "");

  return (
    <main className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {PRODUCT_NAME}
        </p>
        <h1 className="text-2xl font-semibold text-foreground">Lead Details</h1>
      </header>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Customer</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-sm">
          <p className="text-lg font-medium break-words text-foreground">
            {row.lead_name?.trim() ? row.lead_name : "Lead"}
          </p>
          {row.lead_phone?.trim() ? (
            <p>
              <a
                href={phoneDigits ? `tel:${phoneDigits}` : undefined}
                className="inline-flex items-center gap-1.5 font-medium text-primary underline-offset-4 hover:underline"
              >
                <Phone className="size-4" aria-hidden />
                {row.lead_phone}
              </a>
            </p>
          ) : null}
          {formName ? (
            <p className="text-muted-foreground">Form: {formName}</p>
          ) : null}
          {receivedAt ? (
            <p className="text-muted-foreground">Received: {receivedAt}</p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Form Responses</CardTitle>
        </CardHeader>
        <CardContent>
          {entries.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No additional form responses provided.
            </p>
          ) : (
            <dl className="flex flex-col gap-5">
              {entries.map((entry, i) => (
                <div key={`${entry.question}-${i}`}>
                  <dt className="text-sm font-medium break-words text-foreground">
                    {entry.question}
                  </dt>
                  <dd className="mt-1 text-sm whitespace-pre-wrap break-words text-muted-foreground">
                    {entry.answer}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
