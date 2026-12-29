// Shared presentation for lead-detail snapshots, used by BOTH the
// public bearer-link page (/lead-details/[token]) and the
// authenticated internal page (/dashboard/lead-details/[id]) so
// the two can never drift. Pure rendering of already-resolved,
// already-authorized data — no fetching, no auth logic here.

import { Phone } from "lucide-react";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PRODUCT_NAME } from "@/lib/site";
import {
  containsEmailAddress,
  type LeadDetailEntry,
} from "@/lib/meta-lead-ads/lead-details";

export interface LeadDetailsViewProps {
  leadName: string | null;
  leadPhone: string | null;
  formName: string | null;
  /** ISO instant the notification/lead was received, when known. */
  receivedAt: string | null;
  entries: LeadDetailEntry[];
  /**
   * "public" (default): full branded page with contact card.
   * "internal": minimal authenticated view — lead name + Q&A only,
   * no branding/phone/form metadata, and any answer containing an
   * email address is hidden entirely.
   */
  variant?: "public" | "internal";
}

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

export function LeadDetailsView({
  leadName,
  leadPhone,
  formName,
  receivedAt,
  entries,
  variant = "public",
}: LeadDetailsViewProps) {
  if (variant === "internal") {
    const visible = entries.filter((e) => !containsEmailAddress(e.answer));
    return (
      <main className="flex flex-col gap-6 py-2">
        {leadName?.trim() ? (
          <p className="text-xl font-semibold break-words text-foreground">
            {leadName}
          </p>
        ) : null}
        {visible.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No additional form responses provided.
          </p>
        ) : (
          <div className="flex flex-col divide-y divide-border">
            {visible.map((entry, i) => (
              <div key={`${entry.question}-${i}`} className="py-4 first:pt-0 last:pb-0">
                <p className="text-base font-medium break-words text-foreground">
                  {entry.question}
                </p>
                <p className="mt-1.5 text-base whitespace-pre-wrap break-words text-muted-foreground">
                  {entry.answer}
                </p>
              </div>
            ))}
          </div>
        )}
      </main>
    );
  }
  const receivedLabel = formatReceivedDate(receivedAt);
  const phoneDigits = (leadPhone ?? "").replace(/[^\d+]/g, "");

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
            {leadName?.trim() ? leadName : "Lead"}
          </p>
          {leadPhone?.trim() ? (
            <p>
              <a
                href={phoneDigits ? `tel:${phoneDigits}` : undefined}
                className="inline-flex items-center gap-1.5 font-medium text-primary underline-offset-4 hover:underline"
              >
                <Phone className="size-4" aria-hidden />
                {leadPhone}
              </a>
            </p>
          ) : null}
          {formName ? (
            <p className="text-muted-foreground">Form: {formName}</p>
          ) : null}
          {receivedLabel ? (
            <p className="text-muted-foreground">Received: {receivedLabel}</p>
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
