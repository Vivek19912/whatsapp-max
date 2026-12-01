// Workspace dataset-specific sending — UI contracts.
//
// Verifies the Workspace Lead Quality dropdown is the only
// user-facing entry point, uses simple language (no resend/replay
// wording), handles same-value picks, guards single submission,
// and that Settings Event History is read-only.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const cellSrc = readFileSync(`${root}/src/components/workspace/custom-cell.tsx`, "utf8");
const settingsSrc = readFileSync(
  `${root}/src/components/settings/meta-crm-feedback-settings.tsx`,
  "utf8",
);

describe("Workspace dropdown is the only entry point", () => {
  it("2+3. Not-sent lookup uses workspace-origin and item click handles same-value picks", () => {
    expect(cellSrc).toContain("/api/integrations/meta-crm/workspace-origin");
    expect(cellSrc).toContain("handleActivate");
    // Item-level click (not onValueChange alone) so the
    // already-selected option still submits.
    expect(cellSrc).toContain("onClick={(e) => {");
    expect(cellSrc).toContain("void handleActivate(o.value)");
  });

  it("4. one click cannot create two submissions (guard + single POST)", () => {
    expect(cellSrc).toContain("activatingRef");
    expect(cellSrc).toContain("if (activatingRef.current");
    // Confirmation posts exactly one replay by original_event_id.
    expect(cellSrc).toContain('"/api/integrations/meta-crm/replays"');
    expect(cellSrc).toContain("original_event_id");
    // Buttons disabled while sending.
    expect(cellSrc).toContain("disabled={sending}");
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
    expect(cellSrc).toContain("Sending...");
    expect(cellSrc).toContain("Failed");
    expect(cellSrc).toContain("Send Lead Event to Meta?");
    expect(cellSrc).toContain("Confirm and Send");
    expect(cellSrc).toContain("Cancel");
  });

  it("confirmation dialog shows lead, event, times and both datasets", () => {
    expect(cellSrc).toContain("Original event time");
    expect(cellSrc).toContain("Original dataset");
    expect(cellSrc).toContain("Destination dataset");
    expect(cellSrc).toContain("Only this event will be submitted");
  });

  it("16. new transitions without history keep the normal save path", () => {
    expect(cellSrc).toContain('reason === "no_history"');
    expect(cellSrc).toContain("await onPick(value)");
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
