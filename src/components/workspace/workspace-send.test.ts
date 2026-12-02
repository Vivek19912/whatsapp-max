// Workspace dataset-specific sending + canonical five-option mapping.
//
// Verifies the Workspace Lead Quality dropdown is the only
// user-facing entry point, uses simple language (no resend/replay
// wording), handles same-value picks, guards single submission,
// enforces exactly five canonical options in order, and that
// Settings Event History is read-only.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  CRM_EVENT_NAMES,
  LEAD_QUALITY_OPTIONS,
  canonicalEquivalents,
  isCrmEventName,
  isKnownCrmEventName,
  leadQualityToEvent,
  legacyEventToDisplay,
  toCanonicalEventName,
} from "@/lib/meta-crm/lead-quality";
import { LEAD_QUALITY_DROPDOWN_OPTIONS } from "./custom-cell";

const root = process.cwd();
const cellSrc = readFileSync(`${root}/src/components/workspace/custom-cell.tsx`, "utf8");
const dialogSrc = readFileSync(
  `${root}/src/components/workspace/meta-payload-dialog.tsx`,
  "utf8",
);
const settingsSrc = readFileSync(
  `${root}/src/components/settings/meta-crm-feedback-settings.tsx`,
  "utf8",
);
const leadQualitySrc = readFileSync(`${root}/src/lib/meta-crm/lead-quality.ts`, "utf8");

describe("Canonical five options and exact Meta event names", () => {
  it("1. exactly five selectable options in exact order", () => {
    expect([...LEAD_QUALITY_OPTIONS]).toEqual(["Lead", "Interested", "Qualified", "Booked", "Junk"]);
  });

  it("2. exact Meta event names match the labels", () => {
    expect([...CRM_EVENT_NAMES]).toEqual(["Lead", "Interested", "Qualified", "Booked", "Junk"]);
    expect(leadQualityToEvent("Lead")).toBe("Lead");
    expect(leadQualityToEvent("Interested")).toBe("Interested");
    expect(leadQualityToEvent("Qualified")).toBe("Qualified");
    expect(leadQualityToEvent("Booked")).toBe("Booked");
    expect(leadQualityToEvent("Junk")).toBe("Junk");
  });

  it("3+4. Booking Confirmed is not selectable; Booked is", () => {
    expect(LEAD_QUALITY_OPTIONS).not.toContain("Booking Confirmed");
    expect(LEAD_QUALITY_OPTIONS).toContain("Booked");
    expect(cellSrc).not.toContain('"Booking Confirmed"');
    // Legacy display still maps forward without a DB rewrite.
    expect(leadQualityToEvent("Booking Confirmed")).toBe("Booked");
  });

  it("5+6. legacy identifiers map for history only, never for new sends", () => {
    expect(isCrmEventName("InterestedLead")).toBe(false);
    expect(isKnownCrmEventName("InterestedLead")).toBe(true);
    expect(toCanonicalEventName("InterestedLead")).toBe("Interested");
    expect(toCanonicalEventName("QualifiedLead")).toBe("Qualified");
    expect(toCanonicalEventName("BookingConfirmed")).toBe("Booked");
    expect(legacyEventToDisplay("InterestedLead")).toBe("Interested");
    expect(legacyEventToDisplay("BookingConfirmed")).toBe("Booked");
    expect(canonicalEquivalents("Interested")).toEqual(["Interested", "InterestedLead"]);
  });

  it("7. DisqualifiedLead is never equated with Junk", () => {
    expect(toCanonicalEventName("DisqualifiedLead")).toBeNull();
    expect(leadQualityToEvent("Disqualified Lead")).toBeNull();
    expect(legacyEventToDisplay("DisqualifiedLead")).toBe("Disqualified Lead");
    expect(leadQualitySrc).not.toContain('case "disqualified lead":\n      return "Junk"');
  });

  it("central mapping is used by dropdown and defaults", () => {
    expect(cellSrc).toContain("LEAD_QUALITY_OPTIONS");
    expect(leadQualitySrc).toContain('"Interested",');
    expect(leadQualitySrc).toContain('"Booked",');
    // Stage retains its own "Booking Confirmed" (separate column);
    // Lead Quality canonical options do not include legacy names.
    expect([...LEAD_QUALITY_OPTIONS]).toEqual(["Lead", "Interested", "Qualified", "Booked", "Junk"]);
  });

  it("8. visible dropdown hides Interested and Booked, keeps order (presentation only)", () => {
    // The menu offers Clear + Lead, Qualified, Junk in canonical
    // order. The canonical five stay intact for backend
    // validation, Meta mapping, and already-saved values.
    expect([...LEAD_QUALITY_DROPDOWN_OPTIONS]).toEqual(["Lead", "Qualified", "Junk"]);
    expect(cellSrc).toContain("LEAD_QUALITY_DROPDOWN_OPTIONS");
    // Saved Interested/Booked values still render via their stored
    // chips and delivery badges (display path untouched).
    expect(cellSrc).toContain("leadQualityDeliveryLabel");
    expect(cellSrc).toContain("deliverySuffix(states[selectedEvent])");
  });
});

describe("Workspace dropdown is the only entry point", () => {
  it("2+3. Not-sent lookup uses workspace-origin and item click handles same-value picks", () => {
    expect(cellSrc).toContain("/api/integrations/meta-crm/workspace-origin");
    expect(cellSrc).toContain("handleActivate");
    // Item-level click (not onValueChange alone) so the
    // already-selected option still submits.
    expect(cellSrc).toContain("onClick={(e) => {");
    expect(cellSrc).toContain("void handleActivate(o.value)");
  });

  it("4. one click cannot create two submissions (guard + single POST + exact-payload token)", () => {
    expect(cellSrc).toContain("activatingRef");
    expect(cellSrc).toContain("if (activatingRef.current");
    // Confirmation posts exactly one replay by original_event_id,
    // bound to the previewed bytes via the signed token.
    expect(cellSrc).toContain('"/api/integrations/meta-crm/replays"');
    expect(cellSrc).toContain("original_event_id");
    expect(cellSrc).toContain("preview_token");
    // Buttons disabled while sending (in the payload dialog).
    expect(dialogSrc).toContain("disabled={sending");
  });

  it("5. already-sent for current dataset never submits", () => {
    expect(cellSrc).toContain("Already sent to the current dataset.");
    expect(cellSrc).toContain('if (current === "sent")');
    expect(cellSrc).toContain('if (current === "pending")');
  });

  it("user-facing language avoids resend/replay terminology", () => {
    const lower = cellSrc.toLowerCase();
    expect(lower).not.toContain("resend event");
    expect(lower).not.toContain("replay event");
    expect(lower).not.toContain("historical replay");
    expect(lower).not.toContain("resubmit historical event");
    expect(cellSrc).toContain("Not sent");
    expect(cellSrc).toContain("✓ Sent");
    expect(cellSrc).toContain("Failed");
    // The exact-payload dialog carries the confirmation copy.
    expect(dialogSrc).toContain("Sending...");
    expect(dialogSrc).toContain("Send Lead Event to Meta?");
    expect(dialogSrc).toContain("Send This Exact Payload to Meta");
    expect(dialogSrc).toContain("Cancel");
  });

  it("confirmation dialog shows the complete payload plus lead, event, datasets and delivery type", () => {
    // Delivery facts (dialog) + exact bytes (never truncated).
    expect(dialogSrc).toContain("Exact JSON payload sent to Meta");
    expect(dialogSrc).toContain("Copy entire JSON");
    expect(dialogSrc).toContain("Delivery type");
    expect(dialogSrc).toContain("Source dataset");
    expect(dialogSrc).toContain("Destination dataset");
    expect(dialogSrc).toContain("Meta event name");
    expect(dialogSrc).toContain("Endpoint");
    // No truncation: full scrollable JSON, hash for diagnostics.
    expect(dialogSrc).toContain("sha256");
    expect(cellSrc).toContain("Only this event will be submitted");
  });

  it("16. new transitions without history prepare the exact payload before any save", () => {
    expect(cellSrc).toContain('reason === "no_history"');
    expect(cellSrc).toContain("handleTransitionPick");
    expect(cellSrc).toContain("to_quality");
    // Gated transitions save send-free; confirmed ones carry the token.
    expect(cellSrc).toContain("withoutSend");
    expect(cellSrc).toContain("preview_token");
  });

  it("17. same-value Not sent with no history offers a first-time send instead of a blocking toast", () => {
    expect(cellSrc).toContain("firstSend");
    expect(cellSrc).toContain('"/api/integrations/meta-crm/workspace-send"');
    expect(cellSrc).toContain("first delivery");
    // Display value travels with the request so the backend can
    // record an honest to_quality for the new occurrence; the
    // signed token binds the previewed bytes.
    expect(cellSrc).toContain("display_value");
    expect(cellSrc).toContain("preview_token");
  });

  it("19. every confirm submits the exact previewed payload (no bare confirm)", () => {
    // All three confirm paths redeem a signed preview token — the
    // server revalidates byte-identical state before any write.
    expect(cellSrc).toContain('mode === "first"');
    expect(cellSrc).toContain('mode === "transition"');
    expect(cellSrc).toContain("preview_token: confirm.previewToken");
    expect(cellSrc).toContain("requestBodyJson");
    expect(cellSrc).toContain("payloadError");
  });
});

describe("Settings Event History is read-only", () => {
  it("18. no sending button or submission action remains", () => {
    expect(settingsSrc).not.toContain("Send to Current Dataset");
    expect(settingsSrc).not.toContain("handleReplay");
    expect(settingsSrc).not.toContain("handleConfirmReplay");
    expect(settingsSrc).not.toContain("handleRetry");
    expect(settingsSrc).not.toContain("Retry delivery");
    expect(settingsSrc).not.toContain("/api/integrations/meta-crm/replays");
    expect(settingsSrc).not.toContain("/api/integrations/meta-crm/events/retry");
  });

  it("monitoring is preserved (entries, counts, datasets, replays list)", () => {
    expect(settingsSrc).toContain("Event History");
    expect(settingsSrc).toContain("Pending");
    expect(settingsSrc).toContain("Additional dataset deliveries");
    expect(settingsSrc).toContain("/api/integrations/meta-crm/events");
  });

  it("settings copy points to Workspace as the entry point", () => {
    expect(settingsSrc).toContain("Workspace → Lead Quality dropdown");
  });
});
