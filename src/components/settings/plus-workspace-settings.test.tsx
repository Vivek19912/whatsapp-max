import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Contract: Workspace Plus settings is a five-tab UI-only reorganization.
// Visible copy uses human-readable labels; stored values, endpoints and
// saving behaviour are unchanged.
const src = readFileSync(
  join(process.cwd(), "src", "components", "settings", "plus-workspace-settings.tsx"),
  "utf8",
);

describe("PlusWorkspaceSettings tabbed redesign", () => {
  it("has five text-only tabs with Team Access default", () => {
    for (const label of ["Team Access", "Calling Priority", "Follow-up Rules", "Lead Eligibility", "Call Form"]) {
      expect(src).toContain(label);
    }
    expect(src).toContain(`useState<PlusTab>('access')`);
    expect(src).toContain('role="tablist"');
    expect(src).toContain("aria-selected");
  });

  it("uses human-readable labels while preserving stored values", () => {
    // Bulk access.
    expect(src).toContain("Workspace only");
    expect(src).toContain("Workspace Plus only");
    expect(src).toContain("Both workspaces");
    expect(src).toContain('"workspace_only"');
    expect(src).toContain('"plus_only"');
    // Field types.
    expect(src).toContain("Short text");
    expect(src).toContain("Yes / No");
    expect(src).toContain("'short_text'");
    expect(src).toContain("'yes_no'");
    // Eligibility heading renamed (payload key untouched).
    expect(src).toContain(">Lead Eligibility<");
    expect(src).not.toContain("Historical Lead Eligibility");
    expect(src).toContain("historical_eligibility");
  });

  it("keeps the call-form contract: conditional visibility, required clarity, actions", () => {
    expect(src).toContain("Conditional visibility");
    expect(src).toContain("Required question");
    expect(src).toContain("Existing questions");
    expect(src).toContain("Add a question");
    expect(src).toContain("Form selection");
    expect(src).toContain("Publish Form");
    expect(src).toContain("Preview");
    expect(src).toContain("New Default Form");
  });

  it("preserves the separate saving behaviours and endpoints", () => {
    expect(src).toContain("Save Access");
    expect(src).toContain("Save Settings");
    expect(src).toContain("/api/plus-workspace/members-access");
    expect(src).toContain("/api/plus-workspace/settings");
    expect(src).toContain("/api/plus-workspace/forms");
  });

  it("keeps follow-up copy and priority controls", () => {
    expect(src).toContain("Require a follow-up");
    expect(src).toContain("Choose the lead stages where agents must schedule a follow-up.");
    expect(src).toContain("Restore Defaults");
    expect(src).toContain("Calling Priority");
  });
});
