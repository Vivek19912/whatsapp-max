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
const directSendSrc = readFileSync(
  `${root}/src/app/api/integrations/meta-crm/workspace-direct-send/route.ts`,
  "utf8",
);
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

  it("8. visible dropdown hides Lead, Interested and Booked, keeps order (presentation only)", () => {
    // The menu offers Clear + Qualified, Junk in canonical order:
    // initial Lead sends are automatic, so no manual Lead option
    // exists. The canonical five stay intact for backend
    // validation, Meta mapping, and already-saved values.
    expect([...LEAD_QUALITY_DROPDOWN_OPTIONS]).toEqual(["Qualified", "Junk"]);
    expect(cellSrc).toContain("LEAD_QUALITY_DROPDOWN_OPTIONS");
    // Saved Lead/Interested/Booked values still render via their stored
    // chips and delivery badges (display path untouched).
    expect(cellSrc).toContain("leadQualityDeliveryLabel");
    expect(cellSrc).toContain("deliverySuffix(states[selectedEvent])");
  });
});

describe("Workspace dropdown is the only entry point", () => {
  it("2+3. direct-send handles submission and item click handles same-value picks", () => {
    expect(cellSrc).toContain("/api/integrations/meta-crm/workspace-direct-send");
    expect(cellSrc).toContain("handleActivate");
    // Item-level click (not onValueChange alone) so the
    // already-selected option still submits.
    expect(cellSrc).toContain("onClick={(e) => {");
    expect(cellSrc).toContain("void handleActivate(o.value)");
  });

  it("4. one click cannot create two submissions (guard + single POST, no preview token)", () => {
    expect(cellSrc).toContain("sendingRef");
    expect(cellSrc).toContain("if (sendingRef.current");
    // Single POST per activation; the server prepares the exact
    // payload internally and claims one deduplicated delivery.
    // No preview token is minted or redeemed in the browser.
    expect(cellSrc).not.toContain("preview_token: confirm.previewToken");
    expect(cellSrc).not.toContain("handleTransitionPick");
    expect(cellSrc).not.toContain('"/api/integrations/meta-crm/replays"');
    // Dropdown is disabled while the send is in flight, with a
    // loading spinner next to the trigger.
    expect(cellSrc).toContain("disabled={saving || sending}");
    expect(cellSrc).toContain('aria-label="Sending event to Meta"');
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
    // The exact-payload dialog keeps its confirmation copy for any
    // other (non-Workspace-dropdown) user, but the dropdown never
    // opens it: no modal state, no JSON shown, no confirm handler.
    expect(dialogSrc).toContain("Sending...");
    expect(dialogSrc).toContain("Send Lead Event to Meta?");
    expect(dialogSrc).toContain("Send This Exact Payload to Meta");
    expect(dialogSrc).toContain("Cancel");
    expect(cellSrc).not.toContain("MetaPayloadDialog");
    expect(cellSrc).not.toContain("requestBodyJson");
  });

  it("no confirmation dialog in the Workspace dropdown flow", () => {
    // Delivery facts live server-side; the dropdown never shows
    // the exact bytes. The dialog component file itself stays for
    // other potential users.
    expect(cellSrc).not.toContain("MetaPayloadDialog");
    expect(cellSrc).not.toContain("requestBodyJson");
    expect(cellSrc).not.toContain("payloadError");
    expect(cellSrc).not.toContain('mode === "transition"');
    expect(dialogSrc).toContain("Exact JSON payload sent to Meta");
    expect(dialogSrc).toContain("Copy entire JSON");
    expect(dialogSrc).toContain("Delivery type");
    expect(dialogSrc).toContain("Source dataset");
    expect(dialogSrc).toContain("Destination dataset");
    expect(dialogSrc).toContain("Meta event name");
    expect(dialogSrc).toContain("Endpoint");
    // No truncation: full scrollable JSON, hash for diagnostics.
    expect(dialogSrc).toContain("sha256");
  });

  it("16. transitions save first, then submit through direct-send", () => {
    // The plain save runs first via the existing send-free path,
    // then one direct-send POST. The previous display value
    // travels along so the backend records the true transition.
    expect(cellSrc).toContain("from_display");
    expect(cellSrc).toContain("workspace-direct-send");
    // Gated transitions surface the server gate message; nothing
    // is ever submitted without the backend claim.
    expect(cellSrc).toContain('"Status saved. This event cannot be sent right now."');
  });

  it("17. same-value picks submit through direct-send (no modal, no preview fetch)", () => {
    expect(cellSrc).not.toContain("/api/integrations/meta-crm/workspace-origin");
    expect(cellSrc).not.toContain("/api/integrations/meta-crm/preview");
    expect(cellSrc).not.toContain("firstSend");
    expect(cellSrc).not.toContain("display_value");
    expect(cellSrc).toContain("workspace-direct-send");
  });

  it("19. every submission goes through the single direct-send POST", () => {
    // No confirm modes, no client-held tokens, no shown JSON —
    // the server mints, verifies, and redeems the preview token
    // internally per request.
    expect(cellSrc).not.toContain('mode === "first"');
    expect(cellSrc).not.toContain("payloadError");
    expect(cellSrc).not.toContain("attachPreviewToken");
    expect(directSendSrc).toContain("verifyDeliveryPreviewToken");
    expect(directSendSrc).toContain("assertPreviewFresh");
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
