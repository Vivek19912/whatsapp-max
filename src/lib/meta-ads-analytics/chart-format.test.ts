import { describe, expect, it } from "vitest";

import { formatChartDay } from "./chart-format";

describe("formatChartDay", () => {
  it("formats ISO days as 'D Mon' without leading zeros", () => {
    expect(formatChartDay("2026-12-07")).toBe("7 Dec");
    expect(formatChartDay("2026-12-13")).toBe("13 Dec");
    expect(formatChartDay("2026-01-01")).toBe("1 Jan");
  });

  it("handles month and year boundaries", () => {
    expect(formatChartDay("2026-11-30")).toBe("30 Nov");
    expect(formatChartDay("2026-12-31")).toBe("31 Dec");
    expect(formatChartDay("2027-01-01")).toBe("1 Jan");
    expect(formatChartDay("2024-02-29")).toBe("29 Feb");
    expect(formatChartDay("2026-02-28")).toBe("28 Feb");
  });

  it("falls back to the raw value for non-calendar input", () => {
    expect(formatChartDay("2026-13-01")).toBe("2026-13-01");
    expect(formatChartDay("2026-02-30")).toBe("2026-02-30");
    expect(formatChartDay("2026-02-29")).toBe("2026-02-29");
    expect(formatChartDay("12-07")).toBe("12-07");
    expect(formatChartDay("")).toBe("");
    expect(formatChartDay("not-a-date")).toBe("not-a-date");
  });
});
