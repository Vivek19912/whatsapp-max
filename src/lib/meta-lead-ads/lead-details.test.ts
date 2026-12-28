import { describe, expect, it } from "vitest";

import {
  formatLeadDetailsForNotification,
  isUsableDetailValue,
  LEAD_DETAILS_MAX_LENGTH,
  LEAD_DETAILS_NO_RESPONSES,
} from "./lead-details";

const travelQuestions = [
  { key: "full_name", label: "Full Name", type: "FULL_NAME", options: [] },
  { key: "phone_number", label: "Phone Number", type: "PHONE_NUMBER", options: [] },
  { key: "travel_destination", label: "Travel destination", type: "CUSTOM", options: [] },
  { key: "departure_city", label: "Departure city", type: null, options: [] },
  { key: "travel_month", label: "Travel month", type: null, options: [] },
  { key: "number_of_travellers", label: "Number of travellers", type: null, options: [] },
];

describe("isUsableDetailValue", () => {
  it("keeps 0 / \"0\" / false / \"false\" and drops blank values", () => {
    expect(isUsableDetailValue(0)).toBe(true);
    expect(isUsableDetailValue("0")).toBe(true);
    expect(isUsableDetailValue(false)).toBe(true);
    expect(isUsableDetailValue("false")).toBe(true);
    expect(isUsableDetailValue(" Bali ")).toBe(true);
    expect(isUsableDetailValue(null)).toBe(false);
    expect(isUsableDetailValue(undefined)).toBe(false);
    expect(isUsableDetailValue("")).toBe(false);
    expect(isUsableDetailValue("   ")).toBe(false);
    expect(isUsableDetailValue([])).toBe(false);
    expect(isUsableDetailValue([null, "  "])).toBe(false);
    expect(isUsableDetailValue(["", "Goa"])).toBe(true);
  });
});

describe("formatLeadDetailsForNotification — raw field_data", () => {
  it("formats answered questions in form order and skips identity + empty", () => {
    const out = formatLeadDetailsForNotification({
      questions: travelQuestions,
      fieldData: [
        { name: "full_name", values: ["Rahul Sharma"] },
        { name: "phone_number", values: ["9876543210"] },
        { name: "travel_destination", values: ["Bali"] },
        { name: "departure_city", values: [""] },
        { name: "travel_month", values: ["  "] },
        { name: "number_of_travellers", values: ["2 Adults"] },
      ],
    });
    expect(out).toBe("Travel destination: Bali\nNumber of travellers: 2 Adults");
  });

  it("preserves 0 and false answers", () => {
    const out = formatLeadDetailsForNotification({
      fieldData: [
        { name: "number_of_children", values: ["0"] },
        { name: "needs_visa", values: [false] },
        { name: "flexible_dates", values: ["false"] },
      ],
    });
    expect(out).toBe(
      "number_of_children: 0\nneeds_visa: false\nflexible_dates: false",
    );
  });

  it("joins multi-value answers and preserves duplicate labels", () => {
    const out = formatLeadDetailsForNotification({
      questions: [
        { key: "city", label: "City", type: null, options: [] },
        { key: "city", label: "City", type: null, options: [] },
      ],
      fieldData: [
        { name: "city", values: ["Goa", "Manali"] },
        { name: "city", values: ["Jaipur"] },
      ],
    });
    expect(out).toBe("City: Goa, Manali\nCity: Jaipur");
  });

  it("resolves option keys to human-readable labels", () => {
    const out = formatLeadDetailsForNotification({
      questions: [
        {
          key: "service_needed",
          label: "Service needed",
          type: "CUSTOM",
          options: [{ key: "davinci_resolve", value: "DaVinci Resolve" }],
        },
      ],
      fieldData: [{ name: "service_needed", values: ["davinci_resolve"] }],
    });
    expect(out).toBe("Service needed: DaVinci Resolve");
  });

  it("preserves special characters and non-English text", () => {
    const out = formatLeadDetailsForNotification({
      fieldData: [
        { name: "notes", values: ["Café — ₹50,000 budget!!"] },
        { name: "शहर", values: ["लखनऊ"] },
      ],
    });
    expect(out).toContain("Café — ₹50,000 budget!!");
    expect(out).toContain("लखनऊ");
  });

  it("falls back to the field key when no label exists", () => {
    const out = formatLeadDetailsForNotification({
      questions: [{ key: "travel_month", label: null, type: null, options: [] }],
      fieldData: [{ name: "travel_month", values: ["April 2027"] }],
    });
    expect(out).toBe("travel_month: April 2027");
  });

  it("returns the no-responses fallback when only identity/empty answers exist", () => {
    const out = formatLeadDetailsForNotification({
      questions: travelQuestions,
      fieldData: [
        { name: "full_name", values: ["Rahul Sharma"] },
        { name: "phone_number", values: ["9876543210"] },
        { name: "travel_month", values: [""] },
      ],
    });
    expect(out).toBe(LEAD_DETAILS_NO_RESPONSES);
  });

  it("truncates oversized blocks at a line boundary with a clear suffix", () => {
    const fieldData = Array.from({ length: 60 }, (_, i) => ({
      name: `question_${i}`,
      values: [`answer-${i}-${"x".repeat(30)}`],
    }));
    const out = formatLeadDetailsForNotification({ fieldData });
    expect(out.length).toBeLessThanOrEqual(LEAD_DETAILS_MAX_LENGTH);
    expect(out).toContain("(details truncated)");
    expect(out.startsWith("question_0: answer-0-")).toBe(true);
  });
});

describe("formatLeadDetailsForNotification — legacy answers fallback", () => {
  it("uses stored questions for labels and order, dropping blanks/nulls", () => {
    const out = formatLeadDetailsForNotification({
      questions: travelQuestions,
      answers: {
        full_name: "Rahul Sharma",
        phone_number: "9876543210",
        travel_destination: "Bali",
        departure_city: "Lucknow",
        travel_month: "   ",
        number_of_travellers: 2,
        budget: null,
      },
    });
    expect(out).toBe(
      "Travel destination: Bali\nDeparture city: Lucknow\nNumber of travellers: 2",
    );
  });

  it("falls back to raw keys when no form questions survive, skipping system vars", () => {
    const out = formatLeadDetailsForNotification({
      answers: {
        meta_lead_source: "Facebook",
        travel_destination: "Bali",
        number_of_children: "0",
        notes: undefined,
      },
    });
    expect(out).toBe("travel_destination: Bali\nnumber_of_children: 0");
  });

  it("returns the fallback for empty/absent sources", () => {
    expect(formatLeadDetailsForNotification({})).toBe(LEAD_DETAILS_NO_RESPONSES);
    expect(formatLeadDetailsForNotification({ answers: {} })).toBe(LEAD_DETAILS_NO_RESPONSES);
    expect(
      formatLeadDetailsForNotification({ fieldData: [], answers: { full_name: "A" } }),
    ).toBe(LEAD_DETAILS_NO_RESPONSES);
  });
});
