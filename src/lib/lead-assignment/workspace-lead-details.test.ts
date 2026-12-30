import { describe, expect, it } from "vitest";

import {
  buildWorkspaceLeadEntries,
  formatWorkspaceFieldValue,
} from "./workspace-lead-details";
import type { WorkspaceField } from "@/lib/flows/workspace-fields";

// Pure builder/formatter rules: populated-only display, "0"/"false"
// preserved, configured order, IST date/datetime formatting.

function field(overrides: Partial<WorkspaceField>): WorkspaceField {
  return {
    id: "f1",
    account_id: "acct-1",
    flow_id: "flow-1",
    name: "Field",
    field_type: "text",
    position: 0,
    options: null,
    default_value: null,
    currency_code: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("formatWorkspaceFieldValue", () => {
  it("hides null/blank values but preserves 0 and false", () => {
    expect(formatWorkspaceFieldValue("text", null)).toBeNull();
    expect(formatWorkspaceFieldValue("text", undefined)).toBeNull();
    expect(formatWorkspaceFieldValue("text", "   ")).toBeNull();
    expect(formatWorkspaceFieldValue("number", "0")).toBe("0");
    expect(formatWorkspaceFieldValue("checkbox", "false")).toBe("No");
    expect(formatWorkspaceFieldValue("checkbox", "true")).toBe("Yes");
  });

  it("hides empty multi-select collections, joins populated ones", () => {
    expect(formatWorkspaceFieldValue("multi_select", "[]")).toBeNull();
    expect(formatWorkspaceFieldValue("multi_select", '["Goa","Kerala"]')).toBe(
      "Goa, Kerala",
    );
  });

  it("formats date-only values without timezone shift", () => {
    expect(formatWorkspaceFieldValue("date", "2026-12-30")).toBe("30 Dec 2026");
  });

  it("formats naive datetime-local values as IST wall clock", () => {
    expect(formatWorkspaceFieldValue("datetime", "2026-12-30T17:30")).toContain(
      "05:30 pm",
    );
    expect(formatWorkspaceFieldValue("datetime", "2026-12-30T17:30")).toContain(
      "30 Dec 2026",
    );
  });

  it("converts offset instants into IST", () => {
    // 2026-01-01T00:00:00Z == 05:30 IST same day.
    const formatted = formatWorkspaceFieldValue("datetime", "2026-01-01T00:00:00.000Z");
    expect(formatted).toContain("01 Jan 2026");
    expect(formatted).toContain("05:30 am");
  });
});

describe("buildWorkspaceLeadEntries", () => {
  const fields = [
    field({ id: "f-status", name: "Follow-Up Status", position: 2 }),
    field({ id: "f-response", name: "Customer Response", position: 1 }),
    field({ id: "f-next", name: "Next Action", position: 3 }),
    field({ id: "f-calls", name: "No. of Calls Tried", field_type: "number", position: 4 }),
    field({ id: "f-empty", name: "Remarks", position: 5 }),
  ];

  it("emits system entries first, then populated fields in configured order", () => {
    const entries = buildWorkspaceLeadEntries({
      submissionTimeIso: "2026-12-29T04:00:00.000Z",
      phone: "+919876543210",
      fields,
      valuesByFieldId: {
        "f-status": "Hot",
        "f-response": "Interested",
        "f-next": "Send quotation",
        "f-calls": "0",
        "f-empty": "   ",
      },
    });
    // Phone Number is not a Lead Information row — the page header
    // shows it once (no duplicate information).
    expect(entries.map((e) => e.label)).toEqual([
      "Submission Time",
      "Customer Response",
      "Follow-Up Status",
      "Next Action",
      "No. of Calls Tried",
    ]);
    expect(entries[entries.length - 1].value).toBe("0");
    // 04:00Z == 09:30 IST.
    expect(entries[0].value).toContain("09:30 am");
  });

  it("uses field defaults only when no stored value exists, and hides blanks", () => {
    const entries = buildWorkspaceLeadEntries({
      submissionTimeIso: null,
      phone: null,
      fields: [field({ id: "fx", name: "Call Status", default_value: "Not Called" })],
      valuesByFieldId: {},
    });
    expect(entries).toEqual([{ label: "Call Status", value: "Not Called" }]);
  });

  it("supports future custom columns dynamically (unknown names pass through)", () => {
    const entries = buildWorkspaceLeadEntries({
      submissionTimeIso: null,
      phone: null,
      fields: [field({ id: "fz", name: "Passport Expiry", field_type: "date", position: 9 })],
      valuesByFieldId: { fz: "2031-05-01" },
    });
    expect(entries).toEqual([{ label: "Passport Expiry", value: "01 May 2031" }]);
  });
});
