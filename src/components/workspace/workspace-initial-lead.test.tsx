// Workspace Meta Event dropdown — manual "Initial Lead" action.
//
// Contract (no network, no DB):
// - The dropdown offers Clear, Initial Lead, Qualified, Junk — in
//   that order. Qualified/Junk behavior is untouched.
// - "Initial Lead" is an action, not a status: selecting it never
//   persists anything (no onPick, no workspace_values write), never
//   maps through leadQualityToEvent, and leaves the stored Lead
//   Quality value exactly as it was.
// - Its delivery badge reads the canonical "Lead" event state, the
//   same ledger identity automatic sends record under.
// - An already-sent Initial Lead cannot be re-sent from the menu
//   (disabled option); pending/failed rows report instead of
//   submitting; retries stay in the existing Event History flow.
// - The outbound wire name for the canonical Lead event stays
//   `initial_lead` (never the standard Lead event).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  INITIAL_LEAD_DISPLAY,
  LEAD_QUALITY_OPTIONS,
  leadQualityToEvent,
  resolveOutboundEventName,
} from "@/lib/meta-crm/lead-quality";
import { LEAD_QUALITY_DROPDOWN_OPTIONS } from "./custom-cell";

const root = process.cwd();
const cellSrc = readFileSync(`${root}/src/components/workspace/custom-cell.tsx`, "utf8");

describe("Initial Lead dropdown option", () => {
  it("is a display label only, never a mappable status", () => {
    expect(INITIAL_LEAD_DISPLAY).toBe("Initial Lead");
    expect(leadQualityToEvent("Initial Lead")).toBeNull();
    expect(leadQualityToEvent("initial lead")).toBeNull();
  });

  it("leaves the Qualified/Junk dropdown options untouched", () => {
    expect([...LEAD_QUALITY_DROPDOWN_OPTIONS]).toEqual(["Qualified", "Junk"]);
    // Initial Lead is a separate menu action, not a stored status:
    // the canonical options list gains no new member.
    expect(LEAD_QUALITY_OPTIONS).not.toContain("Initial Lead");
  });

  it("renders after Clear with a Canonical-Lead delivery badge", () => {
    // Within the editable Lead Quality dropdown (anchored at its
    // onValueChange): Clear first, then the Initial Lead action,
    // then the mapped status options.
    const anchor = "onValueChange={(v) => {";
    const editable = cellSrc.slice(cellSrc.indexOf(anchor));
    const clearIdx = editable.indexOf('value="__clear__"');
    const initialIdx = editable.indexOf("value={INITIAL_LEAD_DISPLAY}");
    const optionsIdx = editable.indexOf("visibleOptions.map");
    expect(clearIdx).toBeGreaterThan(-1);
    expect(initialIdx).toBeGreaterThan(clearIdx);
    expect(optionsIdx).toBeGreaterThan(initialIdx);
    expect(cellSrc).toContain('deliverySuffix(states["Lead"])');
  });

  it("selecting it never persists a status", () => {
    // The branch runs before any mapping/saving: no onPick call, no
    // workspace_values write, no saved-value drift check on this path.
    const branch = cellSrc.slice(
      cellSrc.indexOf("if (value === INITIAL_LEAD_DISPLAY)"),
    );
    const block = branch.slice(0, branch.indexOf("const eventName = leadQualityToEvent(value);"));
    expect(block).toContain("handleInitialLeadSend");
    expect(block).not.toContain("onPick(");
    expect(block).not.toContain("workspace-values");
  });

  it("disables the option once sent, keeps pending/failed honest", () => {
    expect(cellSrc).toContain('disabled={states["Lead"] === "sent"}');
    expect(cellSrc).toContain("has already been sent to Meta for this lead");
    expect(cellSrc).toContain("already queued for delivery to Meta");
    // Failed rows are reported with Event History retry guidance —
    // never silently resent from the dropdown.
    expect(cellSrc).toContain("Event History");
  });

  it("sends through the existing direct-send endpoint", () => {
    expect(cellSrc).toContain("/api/integrations/meta-crm/workspace-direct-send");
    expect(cellSrc).toContain("value: INITIAL_LEAD_DISPLAY");
  });

  it("read-only (locked table) rows show it disabled with a badge", () => {
    // Same order, same badge, no send path reachable: one option
    // per dropdown variant (read-only + editable).
    const occurrences =
      cellSrc.split("value={INITIAL_LEAD_DISPLAY}").length - 1;
    expect(occurrences).toBe(2);
  });
});

describe("Initial Lead wire identity", () => {
  it("canonical Lead still transmits as initial_lead", () => {
    expect(resolveOutboundEventName("Lead")).toBe("initial_lead");
  });
});
