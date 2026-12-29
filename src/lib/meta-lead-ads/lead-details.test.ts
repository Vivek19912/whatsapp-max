import { describe, expect, it } from "vitest";

import {
  buildLeadDetailEntries,
  containsEmailAddress,
  formatLeadDetailsForNotification,
  formatLeadDetailEntries,
  humanizeQuestionKey,
  isUsableDetailValue,
  sanitizeLeadDetailsParameter,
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
    expect(out).toBe("Travel destination: Bali | Number of travellers: 2 Adults");
    expect(out).not.toContain("\n");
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
      "Number of children: 0 | Needs visa: false | Flexible dates: false",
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
    expect(out).toBe("City: Goa, Manali | City: Jaipur");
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
    expect(out).toBe("Travel month: April 2027");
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

  it("truncates oversized blocks with a clear suffix, still single-line", () => {
    const fieldData = Array.from({ length: 60 }, (_, i) => ({
      name: `question_${i}`,
      values: [`answer-${i}-${"x".repeat(30)}`],
    }));
    const out = formatLeadDetailsForNotification({ fieldData });
    expect(out.length).toBeLessThanOrEqual(LEAD_DETAILS_MAX_LENGTH);
    expect(out).toContain("(details truncated)");
    expect(out).not.toContain("\n");
    expect(out.startsWith("Question 0: answer-0-")).toBe(true);
  });

  it("flattens multiline, tabbed and over-spaced answers into one safe line", () => {
    const out = formatLeadDetailsForNotification({
      fieldData: [
        { name: "notes", values: ["first line\r\nsecond\tline    with     spaces"] },
        { name: "city", values: ["Lucknow"] },
        { name: "empty_note", values: ["   "] },
      ],
    });
    expect(out).toBe("Notes: first line | second line with spaces | City: Lucknow");
    expect(out).not.toMatch(/\n|\r|\t/);
    expect(out).not.toMatch(/ {5,}/);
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
      "Travel destination: Bali | Departure city: Lucknow | Number of travellers: 2",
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
    expect(out).toBe("Travel destination: Bali | Number of children: 0");
  });

  it("returns the fallback for empty/absent sources", () => {
    expect(formatLeadDetailsForNotification({})).toBe(LEAD_DETAILS_NO_RESPONSES);
    expect(formatLeadDetailsForNotification({ answers: {} })).toBe(LEAD_DETAILS_NO_RESPONSES);
    expect(
      formatLeadDetailsForNotification({ fieldData: [], answers: { full_name: "A" } }),
    ).toBe(LEAD_DETAILS_NO_RESPONSES);
  });
});

describe("containsEmailAddress", () => {
  it("detects bare and embedded addresses", () => {
    expect(containsEmailAddress("akash@example.com")).toBe(true);
    expect(containsEmailAddress("Email me at akash.smith+trips@mail.travel-agency.co.in please")).toBe(true);
    expect(containsEmailAddress("ASHA@EXAMPLE.COM")).toBe(true);
  });

  it("does not flag ordinary answers", () => {
    expect(containsEmailAddress("We sell B2C tour packages")).toBe(false);
    expect(containsEmailAddress("Meet @ the office at 5, room v2.0")).toBe(false);
    expect(containsEmailAddress("a@b")).toBe(false);
    expect(containsEmailAddress("")).toBe(false);
    expect(containsEmailAddress(null)).toBe(false);
    expect(containsEmailAddress(undefined)).toBe(false);
    expect(containsEmailAddress(42)).toBe(false);
  });
});

describe("buildLeadDetailEntries (structured snapshot)", () => {
  it("returns question/answer pairs with original labels and duplicates", () => {
    const entries = buildLeadDetailEntries({
      questions: [
        { key: "city", label: "City", type: null, options: [] },
        { key: "city", label: "City", type: null, options: [] },
      ],
      fieldData: [
        { name: "city", values: ["Goa", "Manali"] },
        { name: "city", values: ["Jaipur"] },
      ],
    });
    expect(entries).toEqual([
      { question: "City", answer: "Goa, Manali" },
      { question: "City", answer: "Jaipur" },
    ]);
  });

  it("excludes exact internal keys but keeps legitimate lookalikes", () => {
    const entries = buildLeadDetailEntries({
      fieldData: [
        { name: "phone_number_verified", values: ["true"] },
        { name: "meta_lead_source", values: ["instagram"] },
        { name: "company_name", values: ["Open Earth"] },
        { name: "phone_number_verified_note", values: ["agent note"] },
      ],
    });
    expect(entries).toEqual([
      { question: "Company name", answer: "Open Earth" },
      { question: "Phone number verified note", answer: "agent note" },
    ]);
  });

  it("keeps 0/false, drops blanks, resolves option labels, preserves Hindi", () => {
    const entries = buildLeadDetailEntries({
      questions: [
        {
          key: "service",
          label: "Service",
          type: "CUSTOM",
          options: [{ key: "davinci_resolve", value: "DaVinci Resolve" }],
        },
      ],
      fieldData: [
        { name: "children", values: ["0"] },
        { name: "visa", values: ["false"] },
        { name: "blank", values: ["  "] },
        { name: "शहर", values: ["लखनऊ"] },
        { name: "service", values: ["davinci_resolve"] },
      ],
    });
    expect(entries).toEqual([
      { question: "Children", answer: "0" },
      { question: "Visa", answer: "false" },
      { question: "शहर", answer: "लखनऊ" },
      { question: "Service", answer: "DaVinci Resolve" },
    ]);
  });

  it("structured entries are NOT length-capped (page shows everything)", () => {
    const fieldData = Array.from({ length: 60 }, (_, i) => ({
      name: `question_${i}`,
      values: [`answer-${i}-${"x".repeat(30)}`],
    }));
    const entries = buildLeadDetailEntries({ fieldData });
    expect(entries).toHaveLength(60);
    expect(entries[59].answer).toContain("answer-59-");
    // ...while the inline text projection still caps at 1024.
    const text = formatLeadDetailEntries(entries);
    expect(text.length).toBeLessThanOrEqual(LEAD_DETAILS_MAX_LENGTH);
    expect(text).toContain("(details truncated)");
  });

  it("inline text is an exact projection of the structured entries", () => {
    const input = {
      questions: travelQuestions,
      answers: {
        travel_destination: "Bali",
        departure_city: "Lucknow",
        number_of_travellers: "2",
      },
    };
    expect(formatLeadDetailsForNotification(input)).toBe(
      formatLeadDetailEntries(buildLeadDetailEntries(input)),
    );
    expect(buildLeadDetailEntries({})).toEqual([]);
    expect(formatLeadDetailEntries([])).toBe(LEAD_DETAILS_NO_RESPONSES);
  });

  it("humanizes key fallbacks instead of raw underscore keys", () => {
    expect(humanizeQuestionKey("what_is_your_primary_travel_business?")).toBe(
      "What is your primary travel business?",
    );
    expect(humanizeQuestionKey("company_name")).toBe("Company name");
  });
});

describe("sanitizeLeadDetailsParameter (Meta #132018)", () => {
  it("converts LF, CRLF and CR breaks to ' | ' separators", () => {
    expect(sanitizeLeadDetailsParameter("A: 1\nB: 2\r\nC: 3\rD: 4")).toBe(
      "A: 1 | B: 2 | C: 3 | D: 4",
    );
  });

  it("replaces tabs with spaces and collapses repeated spaces to one", () => {
    expect(sanitizeLeadDetailsParameter("a\t\tb     c      d")).toBe("a b c d");
  });

  it("collapses blank-line separators and trims edge separators", () => {
    expect(sanitizeLeadDetailsParameter("\nA: 1\n\n\nB: 2\n")).toBe("A: 1 | B: 2");
  });

  it("preserves Unicode, Hindi and meaningful special characters", () => {
    expect(sanitizeLeadDetailsParameter("शहर: लखनऊ\nCafé — ₹50,000!!")).toBe(
      "शहर: लखनऊ | Café — ₹50,000!!",
    );
  });

  it("keeps 0 / false text and returns empty for blank input", () => {
    expect(sanitizeLeadDetailsParameter("children: 0\nvisa: false")).toBe(
      "children: 0 | visa: false",
    );
    expect(sanitizeLeadDetailsParameter("   \n\t  ")).toBe("");
    expect(sanitizeLeadDetailsParameter(null)).toBe("");
    expect(sanitizeLeadDetailsParameter(undefined)).toBe("");
  });

  it("output never contains newline/tab or more than 4 consecutive spaces", () => {
    const out = sanitizeLeadDetailsParameter("x\n\ty     z\r\n\r\nw");
    expect(out).not.toMatch(/[\n\r\t]/);
    expect(out).not.toMatch(/ {5,}/);
  });
});
