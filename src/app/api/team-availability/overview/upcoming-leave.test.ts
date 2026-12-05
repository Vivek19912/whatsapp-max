import { beforeEach, describe, expect, it, vi } from "vitest";

import { addDaysToIsoDate, todayInZone } from "@/lib/lead-assignment/holidays";
import { ASSIGNMENT_TIMEZONE } from "@/lib/lead-assignment/table-validation";

const h = vi.hoisted(() => ({
  accountId: "acct-1",
  profiles: [] as Array<Record<string, unknown>>,
  holidays: [] as Array<Record<string, unknown>>,
  configs: [] as Array<Record<string, unknown>>,
  assignees: [] as Array<Record<string, unknown>>,
  flows: [] as Array<Record<string, unknown>>,
}));

function statusError(status: number, message: string) {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

vi.mock("@/lib/auth/account", () => ({
  requireRole: async () => ({
    supabase: fakeSupabase(),
    accountId: h.accountId,
    userId: "owner-1",
    role: "owner",
  }),
  toErrorResponse: (err: unknown) => {
    const status =
      err instanceof Error && "status" in err ? Number((err as { status: unknown }).status) || 500 : 500;
    return Response.json(
      { error: err instanceof Error ? err.message : "Internal error" },
      { status },
    );
  },
}));

type Filter = { col: string; op: string; val: unknown };

function fakeSupabase() {
  const api: Record<string, unknown> = {};
  api.from = (table: string) => {
    const state: { table: string; filters: Filter[]; orderCol: string | null } = {
      table,
      filters: [],
      orderCol: null,
    };
    const store = (): Array<Record<string, unknown>> => {
      if (table === "profiles") return h.profiles;
      if (table === "lead_assignment_holidays") return h.holidays;
      if (table === "lead_assignment_table_configs") return h.configs;
      if (table === "lead_assignment_table_assignees") return h.assignees;
      if (table === "flows") return h.flows;
      return [];
    };
    const matched = () => {
      let list = store().filter((r) =>
        state.filters.every((f) =>
          f.op === "eq" ? r[f.col] === f.val : (f.val as unknown[]).includes(r[f.col]),
        ),
      );
      if (state.orderCol) {
        const col = state.orderCol;
        list = [...list].sort((a, b) => String(a[col] ?? "").localeCompare(String(b[col] ?? "")));
      }
      return list;
    };
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (col: string, val: unknown) => {
        state.filters.push({ col, op: "eq", val });
        return q;
      },
      in: (col: string, vals: unknown[]) => {
        state.filters.push({ col, op: "in", val: vals });
        return q;
      },
      order: (col: string) => {
        state.orderCol = col;
        return q;
      },
      maybeSingle: async () => ({ data: matched()[0] ?? null, error: null }),
      single: async () => ({ data: matched()[0] ?? null, error: null }),
      then: (resolve: (v: unknown) => void) => resolve({ data: matched(), error: null }),
    };
    return q;
  };
  return api;
}

const { GET } = await import("./route");

beforeEach(() => {
  h.accountId = "acct-1";
  h.profiles = [
    { user_id: "u-a", account_id: "acct-1", full_name: "Asha", account_role: "agent" },
    { user_id: "u-b", account_id: "acct-1", full_name: "Bina", account_role: "agent" },
  ];
  h.configs = [];
  h.assignees = [];
  h.flows = [];
  const today = todayInZone(ASSIGNMENT_TIMEZONE);
  h.holidays = [
    // Upcoming within 7 days — counted.
    {
      id: "hol-soon",
      account_id: "acct-1",
      user_id: "u-a",
      start_date: addDaysToIsoDate(today, 2),
      end_date: addDaysToIsoDate(today, 3),
      reason: "Trip",
      cancelled_at: null,
    },
    // Boundary day 7 — counted.
    {
      id: "hol-day7",
      account_id: "acct-1",
      user_id: "u-b",
      start_date: addDaysToIsoDate(today, 7),
      end_date: addDaysToIsoDate(today, 8),
      reason: null,
      cancelled_at: null,
    },
    // Day 8 — not counted.
    {
      id: "hol-day8",
      account_id: "acct-1",
      user_id: "u-b",
      start_date: addDaysToIsoDate(today, 8),
      end_date: addDaysToIsoDate(today, 9),
      reason: null,
      cancelled_at: null,
    },
    // Active today — belongs to On Holiday, not upcoming.
    {
      id: "hol-active",
      account_id: "acct-1",
      user_id: "u-a",
      start_date: today,
      end_date: addDaysToIsoDate(today, 2),
      reason: null,
      cancelled_at: null,
    },
    // Cancelled within window — excluded.
    {
      id: "hol-cancelled",
      account_id: "acct-1",
      user_id: "u-a",
      start_date: addDaysToIsoDate(today, 1),
      end_date: addDaysToIsoDate(today, 2),
      reason: null,
      cancelled_at: new Date().toISOString(),
    },
  ];
});

describe("GET /api/team-availability/overview — upcomingLeave KPI", () => {
  it("counts only upcoming starts within 7 days, excluding active/cancelled/day-8", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      kpis: { upcomingLeave: number; onHoliday: number };
      members: Array<{ user_id: string; holidays: Array<{ id: string; status: string }> }>;
    };
    expect(body.kpis.upcomingLeave).toBe(2);
    expect(body.kpis.onHoliday).toBe(1);
    // History retains past/current/upcoming for both members.
    const a = body.members.find((m) => m.user_id === "u-a")!;
    expect(a.holidays.some((x) => x.id === "hol-soon" && x.status === "upcoming")).toBe(true);
    expect(a.holidays.some((x) => x.id === "hol-active" && x.status === "active")).toBe(true);
  });

  it("isolates tenants for the KPI", async () => {
    h.accountId = "acct-OTHER";
    const res = await GET();
    const body = (await res.json()) as { kpis: { upcomingLeave: number } };
    expect(body.kpis.upcomingLeave).toBe(0);
  });
});
