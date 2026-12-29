// Shared presentation for lead-detail snapshots, used by BOTH the
// public bearer-link page (/lead-details/[token]) and the
// authenticated internal page (/dashboard/lead-details/[id]) so
// the two can never drift. Pure rendering of already-resolved,
// already-authorized data — no fetching, no auth logic here.
//
// Minimal layout on both pages: lead name, then question/answer
// pairs separated by subtle dividers. No branding, headings,
// phone, form-name, or received-date metadata is shown. Answers
// containing an email address are hidden entirely (display-time
// only; stored snapshots are never modified).

import {
  containsEmailAddress,
  type LeadDetailEntry,
} from "@/lib/meta-lead-ads/lead-details";

export interface LeadDetailsViewProps {
  leadName: string | null;
  entries: LeadDetailEntry[];
}

export function LeadDetailsView({ leadName, entries }: LeadDetailsViewProps) {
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
