// Reminder lead-details presentation — used ONLY by WhatsApp
// reminder links (/lead-details/[token] resolving to a reminder
// token). Assignment links keep the minimal LeadDetailsView
// unchanged. Pure rendering of already-resolved, already-
// authorized LIVE data (fetched fresh per page open by the
// server page); no fetching or auth logic here.
//
// Layout (per product reference): LeadFix CRM branding, a
// "Follow-up Reminder" label, lead name + phone, a Lead
// Information section (populated Workspace columns only), then
// the original Lead Form Answers. Email-containing form answers
// stay hidden, mirroring LeadDetailsView's privacy rule.

import {
  containsEmailAddress,
  type LeadDetailEntry,
} from "@/lib/meta-lead-ads/lead-details";
import type { WorkspaceLeadEntry } from "@/lib/lead-assignment/workspace-lead-details";

export interface ReminderLeadDetailsViewProps {
  leadName: string | null;
  leadPhone: string | null;
  /** Populated Workspace columns, configured order. Empty = section hidden. */
  workspaceEntries: WorkspaceLeadEntry[];
  /** Original Meta form questions/answers, original order. */
  formEntries: LeadDetailEntry[];
}

function EntryList({
  entries,
}: {
  entries: Array<{ label: string; value: string }>;
}) {
  return (
    <div className="flex flex-col divide-y divide-border">
      {entries.map((entry, i) => (
        <div key={`${entry.label}-${i}`} className="py-3.5 first:pt-0 last:pb-0">
          <p className="text-sm font-medium break-words text-foreground">
            {entry.label}
          </p>
          <p className="mt-1 text-sm whitespace-pre-wrap break-words text-muted-foreground">
            {entry.value}
          </p>
        </div>
      ))}
    </div>
  );
}

export function ReminderLeadDetailsView({
  leadName,
  leadPhone,
  workspaceEntries,
  formEntries,
}: ReminderLeadDetailsViewProps) {
  const visibleFormEntries = formEntries.filter(
    (e) => !containsEmailAddress(e.answer),
  );
  const name = leadName?.trim() ?? "";
  const phone = leadPhone?.trim() ?? "";

  return (
    <main className="flex flex-col gap-6 py-2">
      <header className="flex flex-col gap-1.5">
        <p className="text-sm font-semibold tracking-wide text-foreground">
          LeadFix CRM
        </p>
        <p>
          <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground">
            Follow-up Reminder
          </span>
        </p>
        {name ? (
          <h1 className="mt-2 text-xl font-semibold break-words text-foreground">
            {name}
          </h1>
        ) : null}
        {phone ? (
          <p className="text-base break-words text-muted-foreground">{phone}</p>
        ) : null}
      </header>

      {workspaceEntries.length > 0 ? (
        <section aria-label="Lead Information">
          <h2 className="mb-3 text-base font-semibold text-foreground">
            Lead Information
          </h2>
          <EntryList
            entries={workspaceEntries.map((e) => ({
              label: e.label,
              value: e.value,
            }))}
          />
        </section>
      ) : null}

      <section aria-label="Lead Form Answers">
        <h2 className="mb-3 text-base font-semibold text-foreground">
          Lead Form Answers
        </h2>
        {visibleFormEntries.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No additional form responses provided.
          </p>
        ) : (
          <EntryList
            entries={visibleFormEntries.map((e) => ({
              label: e.question,
              value: e.answer,
            }))}
          />
        )}
      </section>
    </main>
  );
}
