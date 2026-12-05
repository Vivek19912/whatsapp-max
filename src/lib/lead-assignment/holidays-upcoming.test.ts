import { describe, expect, it } from "vitest";

import {
  addDaysToIsoDate,
  countUpcomingLeaves,
  formatDateDDMMYYYY,
  isUpcomingLeaveWindow,
} from "./holidays";

const TODAY = "2026-12-06";

function row(
  id: string,
  start_date: string,
  end_date: string,
  cancelled_at: string | null = null,
) {
  return { id, start_date, end_date, cancelled_at };
}

describe("upcoming leave KPI — seven-day window", () => {
  it("counts starts after today within 7 days inclusive", () => {
    expect(isUpcomingLeaveWindow(row("a", "2026-12-07", "2026-12-08"), TODAY)).toBe(true);
    expect(isUpcomingLeaveWindow(row("b", "2026-12-13", "2026-12-14"), TODAY)).toBe(true);
    // Day 8 is outside.
    expect(isUpcomingLeaveWindow(row("c", "2026-12-14", "2026-12-15"), TODAY)).toBe(false);
    expect(addDaysToIsoDate(TODAY, 7)).toBe("2026-12-13");
  });

  it("excludes ongoing (active) leaves — they belong to On Holiday", () => {
    expect(isUpcomingLeaveWindow(row("a", "2026-12-06", "2026-12-08"), TODAY)).toBe(false);
    expect(isUpcomingLeaveWindow(row("b", "2026-12-01", "2026-12-06"), TODAY)).toBe(false);
    expect(isUpcomingLeaveWindow(row("c", "2026-12-01", "2026-12-20"), TODAY)).toBe(false);
  });

  it("excludes cancelled and completed records", () => {
    expect(
      isUpcomingLeaveWindow(row("a", "2026-12-07", "2026-12-08", "2026-12-06T00:00:00Z"), TODAY),
    ).toBe(false);
    // Start in past, end in past.
    expect(isUpcomingLeaveWindow(row("b", "2026-11-01", "2026-11-02"), TODAY)).toBe(false);
  });

  it("dedupes by id and counts correctly", () => {
    const rows = [
      row("dup", "2026-12-07", "2026-12-08"),
      row("dup", "2026-12-07", "2026-12-08"),
      row("other", "2026-12-08", "2026-12-09"),
      row("active", "2026-12-06", "2026-12-10"),
      row("cancelled", "2026-12-07", "2026-12-08", "2026-12-05T00:00:00Z"),
      row("far", "2026-12-20", "2026-12-21"),
    ];
    expect(countUpcomingLeaves(rows, TODAY, 7)).toBe(2);
  });

  it("formats DD-MM-YYYY without timezone shift", () => {
    expect(formatDateDDMMYYYY("2026-12-06")).toBe("06-12-2026");
    expect(formatDateDDMMYYYY("2026-01-09")).toBe("09-01-2026");
    expect(formatDateDDMMYYYY("not-a-date")).toBe("not-a-date");
  });
});
