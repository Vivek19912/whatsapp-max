// Lead Quality column — manual-send wiring contract.
//
// Pins the full loop without touching the network or DB:
// defaults spec → header tooltip → save path stores only → shared
// preview assembly → explicit send endpoint → event send. Pure
// file-content guards so a future refactor cannot silently
// reintroduce auto-send or invent payload data.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (rel: string) => readFileSync(`${root}/${rel}`, "utf8");

const defaults = read("src/lib/flows/workspace-defaults.ts");
const chips = read("src/lib/flows/workspace-select-chips.ts");
const leadQuality = read("src/lib/meta-crm/lead-quality.ts");
const columnLabel = read("src/lib/flows/column-label.ts");
const matching = read("src/lib/meta-crm/matching.ts");
const preview = read("src/lib/meta-crm/preview.ts");
const feedback = read("src/lib/meta-crm/feedback.ts");
const valuesRoute = read("src/app/api/flows/[id]/workspace-values/route.ts");
const previewRoute = read("src/app/api/integrations/meta-crm/preview/route.ts");
const sendRoute = read("src/app/api/integrations/meta-crm/manual-send/route.ts");
const configRoute = read("src/app/api/integrations/meta-crm/config/route.ts");
const processLead = read("src/lib/meta-lead-ads/process-lead.ts");
const page = read("src/app/(dashboard)/workspace/page.tsx");
const component = read("src/components/workspace/meta-crm-send-section.tsx");
const settings = read("src/components/settings/meta-crm-feedback-settings.tsx");
const customCell = read("src/components/workspace/custom-cell.tsx");
const cron = read("src/app/api/integrations/meta-lead-ads/cron/route.ts");
const migration = read("supabase/migrations/175_meta_crm_feedback.sql");
const migration182 = read("supabase/migrations/182_lead_quality_junk.sql");

describe("Lead Quality column wiring", () => {
  it("is a provisioned single_select default with a Lead display default", () => {
    expect(defaults).toContain('name: "Lead Quality"');
    expect(defaults).toContain("LEAD_QUALITY_OPTIONS");
    expect(defaults).toContain('default_value: "Lead"');
    expect(defaults).toContain("isLeadQualityField");
  });

  it("offers Lead as an explicit option (canonical five)", () => {
    expect(defaults).toContain('"Lead",');
    expect(leadQuality).toContain('"Lead",');
    expect(leadQuality).toContain('"Interested",');
    expect(leadQuality).toContain('"Qualified",');
    expect(leadQuality).toContain('"Booked",');
    // Canonical dropdown enforced in presentation (no DB rewrite).
    expect(customCell).toContain("LEAD_QUALITY_OPTIONS");
    expect(valuesRoute).toContain("allowLeadDefault");
  });

  it("offers Junk with the retired red badge, never Disqualified Lead as selectable", () => {
    // Dropdown + mapper expose Junk; the chip reuses the retired red.
    expect(defaults).toContain('"Junk",');
    expect(leadQuality).toContain('case "junk":');
    expect(chips).toContain('junk: RED_STRONG');
    // History stays renderable: old values keep their red chip and
    // legacy compatibility mapping (never remapped, never resent).
    expect(chips).toContain('"disqualified lead": RED_STRONG');
    expect(leadQuality).toContain('"DisqualifiedLead"');
    expect(leadQuality).not.toContain('case "disqualified lead":');
  });

  it("migration 182 swaps the stored option and admits the Junk event", () => {
    // Existing columns are rewritten in place (same position);
    // saved lead values are untouched.
    expect(migration182).toContain('Disqualified Lead');
    expect(migration182).toContain("'Junk'");
    expect(migration182).toContain("workspace_fields");
    // Ledger keeps every historical name and gains Junk.
    expect(migration182).toContain("meta_crm_events_event_name_check");
    expect(migration182).toContain("DisqualifiedLead");
  });

  it("the settings event labels use canonical names with legacy compat", () => {
    expect(settings).toContain('Junk: "Junk",');
    expect(settings).toContain('DisqualifiedLead: "Disqualified Lead",');
    expect(settings).toContain('InterestedLead: "Interested",');
    expect(settings).toContain('BookingConfirmed: "Booked",');
  });
  it("paints status chips without touching legacy Hot/Warm/Cold/Fake", () => {
    expect(chips).toContain('"lead quality"');
    expect(chips).toContain('"disqualified lead"');
    expect(chips).toContain("hot:");
  });

  it("maps the five canonical CRM events and preserves legacy compat", () => {
    expect(leadQuality).toContain('"Lead"');
    expect(leadQuality).toContain('"Interested"');
    expect(leadQuality).toContain('"Qualified"');
    expect(leadQuality).toContain('"Booked"');
    expect(leadQuality).toContain('"Junk"');
    expect(leadQuality).toContain("LEGACY_CRM_EVENT_NAMES");
    expect(leadQuality).toContain("toCanonicalEventName");
    expect(leadQuality).toContain("system_generated");
    expect(leadQuality).toContain("user_data");
  });

  it("the save path sends ONLY with a verified preview token (no silent auto-send)", () => {
    // A mapped change with triggerCrmEvent and a presented token
    // verifies byte-identical state BEFORE the save (fail closed);
    // without a token the status still saves but NOTHING is ever
    // enqueued — the send stays blocked with preview_required.
    // Cancel (no request) means zero writes. Every other save
    // (programmatic, clear, unchanged, non-quality) stays send-free.
    expect(valuesRoute).toContain("isLeadQualityField(field)");
    expect(valuesRoute).toContain("triggerCrmEvent");
    expect(valuesRoute).toContain("preview_token");
    expect(valuesRoute).toContain("preview_required");
    expect(valuesRoute).toContain("verifyTransitionTokenForSave");
    expect(valuesRoute).toContain("enqueueLeadQualityEvent");
    expect(valuesRoute).toContain("scheduleCrmDrainSoon");
    // Clearing and unchanged saves never reach the enqueue branch.
    expect(valuesRoute).toContain("storedValue !== previous");
    expect(valuesRoute).toContain("let crmEvent");
    // Confirmed snapshots travel into the outbox for exact delivery.
    expect(valuesRoute).toContain("payloadSnapshot");
  });

  it("ingestion only auto-enqueues the opted-in initial Lead — nothing else", () => {
    // The ONLY automatic path: the opt-in initial Lead event.
    // Its prompt drain is the single scheduleCrmDrainSoon use in
    // this file, guarded inside the opt-in branch — status saves,
    // edits, syncs, and retries schedule nothing.
    expect(processLead).toContain("maybeEnqueueInitialLeadEvent");
    expect(processLead).not.toContain("enqueueLeadQualityEvent");
    expect(processLead.match(/scheduleCrmDrainSoon\(\{/g)?.length ?? 0).toBe(1);
    expect(processLead).not.toContain('toQuality: "Lead"');
    // Status changes stay manual-only (save path has no CRM hook).
    expect(valuesRoute).not.toContain("maybeEnqueueInitialLeadEvent");
  });

  it("the auto-Lead toggle is a per-workspace stored preference", () => {
    expect(feedback).toContain("auto_send_lead");
    expect(feedback).toContain("maybeEnqueueInitialLeadEvent");
    expect(configRoute).toContain("autoSendLead");
    expect(configRoute).toContain("autoSendMigrationMissing");
    expect(settings).toContain("Automatically Send New Lead Events");
  });

  it("the preview comes from the shared builder, never invented data", () => {
    expect(preview).toContain("assembleLeadQualityPreview");
    expect(preview).toContain("buildCrmEventPayload");
    expect(preview).toContain("buildCrmRequestBody");
    expect(preview).toContain("buildLeadQualityPreviewId");
    expect(preview).toContain("resolveLeadMatchHashes");
    expect(previewRoute).toContain("assembleLeadQualityPreview");
    // Signed preview tokens bind the exact wire bytes (HMAC) for
    // every user-initiated delivery; the dialog shows the bytes.
    expect(previewRoute).toContain("previewToken");
    expect(preview).toContain("prepareDeliveryPreview");
    expect(preview).toContain("attachPreviewToken");
  });

  it("the manual-send endpoint keeps stale-preview protection (backend intact)", () => {
    expect(sendRoute).toContain("enqueueLeadQualityEvent");
    expect(sendRoute).toContain("scheduleCrmDrainSoon");
    expect(sendRoute).toContain("stale_preview");
    expect(sendRoute).toContain("preview_token");
    expect(sendRoute).toContain("assertPreviewFresh");
    expect(sendRoute).toContain('requireRole("agent")');
    // The delivered timestamp is the occurrence, never the click time.
    expect(sendRoute).toContain("occurrenceTimeIso");
    // The confirmed snapshot is persisted for exact drain delivery.
    expect(sendRoute).toContain("payloadSnapshot");
  });

  it("every user-initiated delivery shows the complete payload before submit", () => {
    // First-time, cross-dataset, replay, transition, and retry
    // prepares all return the backend-built request body plus a
    // signed token; confirms redeem the token and revalidate
    // byte-identical state; drains transmit stored snapshots.
    expect(preview).toContain("prepareTransitionPreview");
    expect(preview).toContain("getRetryLedgerPreview");
    // Workspace origin (first + cross-dataset) prepares payloads.
    const origin = read("src/lib/meta-crm/workspace-origin.ts");
    expect(origin).toContain("payloadPreview");
    expect(origin).toContain("prepareDeliveryPreview");
    // Replays (new + retry) prepare payloads and persist snapshots.
    const replays = read("src/lib/meta-crm/replays.ts");
    expect(replays).toContain("payloadPreview");
    expect(replays).toContain("persistReplayPayloadSnapshot");
    // Both drains validate confirmed snapshots with precise
    // diagnostics and transmit them identically.
    expect(feedback).toContain("verifyDrainSnapshot");
    expect(feedback).toContain("persistEventPayloadSnapshot");
    // The confirmation dialog shows the full JSON, never truncated.
    const dialog = read("src/components/workspace/meta-payload-dialog.tsx");
    expect(dialog).toContain("Send This Exact Payload to Meta");
    expect(dialog).toContain("Copy entire JSON");
    expect(dialog).toContain("requestBodyJson");
  });

  it("CRM Feedback never touches the Meta Lead Ads connection token", () => {
    // Genuine backend separation: no import, no call, no fallback —
    // verification, preview gating, and delivery all resolve the
    // dedicated encrypted CRM credential instead.
    expect(feedback).not.toContain("getUserToken");
    expect(feedback).toContain("getCrmAccessToken");
    expect(feedback).toContain("meta_crm_config");
    expect(preview).toContain("no_token");
    expect(preview).toContain("getCrmAccessToken");
  });

  it("a missing token migration fails loudly, never as a bare 500", () => {
    // Regression for the deployed "Internal server error" toast:
    // when migration 176 is absent, PostgREST rejects with a plain
    // 42703 object — routes must map it to an actionable message.
    expect(feedback).toContain("isMissingAccessTokenColumn");
    expect(feedback).toContain("migrations 176");
    expect(configRoute).toContain("migration_missing");
    expect(configRoute).toContain("tokenMigrationMissing");
  });

  it("the Lead Quality column visibility is a stored per-workspace preference", () => {
    // UI-only toggle: hiding filters the column out of the table
    // (header, cells, Columns menu) with no empty space — values,
    // saves, events, tokens, and the drawer stay untouched.
    expect(feedback).toContain("show_lead_quality");
    expect(feedback).toContain("showLeadQuality");
    expect(configRoute).toContain("showLeadQuality");
    expect(configRoute).toContain("showLeadQualityMigrationMissing");
    expect(settings).toContain("Show Lead Quality Column");
    expect(settings).toContain("setShowLeadQuality");
    expect(page).toContain("showLeadQualityColumn");
    expect(page).toContain("/api/integrations/meta-crm/config");
  });

  it("the payload honors the documented CRM wire format", () => {
    // `data` wrapper, numeric-when-safe lead_id, hashed matching,
    // system_generated + crm event_source. No `event_id` is ever
    // emitted to Meta — dedup stays application-side (ledger).
    expect(leadQuality).toContain("buildCrmRequestBody");
    expect(leadQuality).toContain("serializeCrmRequestBody");
    expect(leadQuality).toContain("validateMetaLeadId");
    expect(leadQuality).toContain("isSafeJsonInteger");
    expect(leadQuality).toContain("CrmRequestBody");
    expect(leadQuality).toContain("data: [event]");
    expect(leadQuality).not.toContain("JSON.stringify({ data: [args.payload] })");
    expect(leadQuality).not.toContain("event_id: args.eventUuid");
    // Raw contact data never reaches the builder — hashes only.
    expect(matching).toContain("sha256Hex");
    expect(matching).toContain("normalizeEmailForMeta");
    expect(matching).toContain("normalizePhoneForMeta");
    // Invalid identifiers are rejected, never coerced or substituted.
    expect(leadQuality).toContain("invalid_input");
    expect(feedback).toContain("invalid_input");
  });

  it("occurrence timestamps come from stored history, never the send moment", () => {
    expect(preview).toContain("occurrenceTimeIso");
    expect(preview).toContain("updated_at");
    expect(preview).toContain("meta_created_time");
    expect(preview).toContain("invalid_timestamp");
    // Retries reuse the stored occurrence — the drain never refreshes it.
    expect(feedback).toContain("eventTimeIso: row.event_time");
    expect(feedback).toContain("invalid_input");
  });

  it("the drawer reports delivery instead of sending (no Send button, no payload UI)", () => {
    expect(page).toContain("MetaCrmSendSection");
    expect(component).toContain("/api/integrations/meta-crm/preview");
    expect(component).toContain("Refresh Status");
    // Full outgoing body, occurrence + send times, warnings.
    expect(component).toContain("Event time");
    expect(component).toContain("Sent at");
    // The visible drawer never shows the raw payload and never
    // offers a send: every delivery is confirmed from the Workspace
    // dropdown's exact-payload dialog, the drawer only reports.
    // Backend construction stays intact behind the flag.
    expect(component).toContain("SHOW_CRM_PAYLOAD");
    expect(component).not.toContain("Send to Meta");
    expect(component).not.toContain("Copy Payload");
    expect(component).not.toContain("onClick={send}");
    // Saving a status opens the drawer on the edited lead.
    expect(page).toContain("setCrmPreviewBump");
  });

  it("the Workspace header explains the confirmation purpose", () => {
    expect(page).toContain("isLeadQualityField(f)");
    expect(page).toContain("LEAD_QUALITY_TOOLTIP");
    expect(leadQuality).toContain("Select the lead event you want to send to Meta.");
  });

  it("the Lead Quality column heading displays as Meta Event (stored name unchanged)", () => {
    // UI-only display alias: the stored field stays "Lead Quality"
    // (validation, mapping, ledger keys untouched); only the
    // rendered heading reads "Meta Event".
    expect(columnLabel).toMatch(/"lead quality":\s*"Meta Event"/);
    expect(columnLabel).toContain("const DISPLAY_ALIASES");
  });

  it("the existing cron sweep drains CRM events additively", () => {
    expect(cron).toContain("drainCrmEventsQueue");
    expect(cron).toContain("crmFeedback");
  });

  it("the migration stores only non-secret metadata with tenant RLS", () => {
    expect(migration).toContain("meta_crm_config");
    expect(migration).toContain("meta_crm_events");
    expect(migration).toContain("is_account_member(account_id");
    expect(migration).not.toContain("access_token");
  });

  it("retired CAPI stays untouched", () => {
    // New modules import/use no CAPI code at all (comments may
    // name it only to declare independence).
    for (const src of [leadQuality, preview, feedback]) {
      expect(src).not.toContain("meta-capi/");
      expect(src).not.toContain("metaCapi");
      expect(src).not.toMatch(/from\s+["']@\/lib\/meta-capi\//);
    }
    // Pre-existing CAPI hooks keep their exact footprint: one
    // import each, zero new references from this feature.
    expect(valuesRoute.match(/meta-capi/g)?.length ?? 0).toBe(2);
    expect(processLead.match(/meta-capi/g)?.length ?? 0).toBe(1);
    expect(processLead).not.toContain("enqueueLeadQualityEvent");
  });
});
