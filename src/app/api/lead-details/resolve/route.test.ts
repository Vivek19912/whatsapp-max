import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  authed: true,
  userId: "user-1",
  role: "agent",
  accountId: "acct-1",
  runOwned: false,
  rows: [] as Array<Record<string, unknown>>,
  assigneeUsers: {} as Record<string, string | null>,
  __assigneeRow: null as Record<string, unknown> | null,
}));

function statusError(status: number, message: string) {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

vi.mock("@/lib/auth/account", () => ({
  requireRole: async () => {
    if (!h.authed) throw statusError(401, "Unauthorized");
    return { supabase: fakeDb(), accountId: h.accountId, userId: h.userId, role: h.role };
  },
  toErrorResponse: (err: unknown) => {
    const status =
      err instanceof Error && "status" in err
        ? Number((err as { status: unknown }).status) || 500
        : 500;
    return Response.json(
      { error: err instanceof Error ? err.message : "Internal server error" },
      { status },
    );
  },
}));

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => fakeDb(),
}));

vi.mock("@/lib/flows/workspace-ownership", () => ({
  isRunOwnedByUser: async () => h.runOwned,
}));

type FilterFn = (r: Record<string, unknown>) => boolean;

function fakeDb() {
  const state = { table: "", filters: [] as FilterFn[], eqs: [] as Array<[string, unknown]> };
  const api: Record<string, unknown> = {
    select: () => api,
    eq: (col: string, val: unknown) => {
      state.filters.push((r) => r[col] === val);
      state.eqs.push([col, val]);
      return api;
    },
    in: (col: string, vals: unknown[]) => {
      state.filters.push((r) => vals.includes(r[col]));
      return api;
    },
    not: (col: string, op: string, val: unknown) => {
      if (op === "is" && val === null) {
        state.filters.push((r) => r[col] !== null && r[col] !== undefined);
      }
      return api;
    },
    then: (resolve: (v: unknown) => void) => {
      const rows =
        state.table === "lead_assignment_notifications"
          ? h.rows.filter((r) => state.filters.every((f) => f(r)))
          : [];
      resolve({ data: rows, error: null });
    },
    maybeSingle: async () => {
      if (state.table === "lead_assignment_table_assignees") {
        const idFilter = state.eqs.find(([c]) => c === "id");
        const uid = idFilter ? h.assigneeUsers[String(idFilter[1])] : undefined;
        if (uid !== undefined) return { data: uid ? { user_id: uid } : null, error: null };
        return { data: h.__assigneeRow ?? null, error: null };
      }
      return { data: null, error: null };
    },
  };
  return {
    from: (table: string) => {
      state.table = table;
      state.filters = [];
      state.eqs = [];
      return api;
    },
  } as never;
}

const { POST } = await import("./route");

function post(body: unknown) {
  return new Request("https://app.test/api/lead-details/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function notif(overrides: Record<string, unknown> = {}) {
  return {
    id: "notif-1",
    account_id: "acct-1",
    assignee_id: "asg-1",
    flow_id: "flow-1",
    flow_run_id: "run-1",
    sent_message_id: "wamid-1",
    detail_token_hash: "a".repeat(64),
    lead_details_structured: [{ question: "City", answer: "Goa" }],
    ...overrides,
  };
}

beforeEach(() => {
  h.authed = true;
  h.userId = "user-1";
  h.role = "agent";
  h.accountId = "acct-1";
  h.runOwned = false;
  h.rows = [notif()];
  h.assigneeUsers = { "asg-1": "user-1" };
  (h as unknown as { __assigneeRow: unknown }).__assigneeRow = { user_id: "user-1" };
});

describe("POST /api/lead-details/resolve", () => {
  it("returns the internal href for the assignee's link-mode row, without secrets", async () => {
    const res = await POST(post({ wamids: ["wamid-1"] }));
    expect(res.status).toBe(200);
    const text = await res.text();
    const json = JSON.parse(text) as { links: Record<string, string> };
    expect(json.links).toEqual({ "wamid-1": "/dashboard/lead-details/notif-1" });
    expect(text).not.toContain("a".repeat(64));
    expect(text).not.toContain("Goa");
  });

  it("excludes rows the caller cannot access (stranger salesperson)", async () => {
    h.assigneeUsers = { "asg-1": "someone-else" };
    (h as unknown as { __assigneeRow: unknown }).__assigneeRow = { user_id: "someone-else" };
    const res = await POST(post({ wamids: ["wamid-1"] }));
    const json = (await res.json()) as { links: Record<string, string> };
    expect(json.links).toEqual({});
  });

  it("allows owner/admin regardless of assignee", async () => {
    h.role = "admin";
    (h as unknown as { __assigneeRow: unknown }).__assigneeRow = { user_id: "someone-else" };
    const res = await POST(post({ wamids: ["wamid-1"] }));
    const json = (await res.json()) as { links: Record<string, string> };
    expect(json.links["wamid-1"]).toBe("/dashboard/lead-details/notif-1");
  });

  it("allows the Workspace run owner even when not the assignee", async () => {
    h.runOwned = true;
    (h as unknown as { __assigneeRow: unknown }).__assigneeRow = { user_id: "someone-else" };
    const res = await POST(post({ wamids: ["wamid-1"] }));
    const json = (await res.json()) as { links: Record<string, string> };
    expect(json.links["wamid-1"]).toBeTruthy();
  });

  it("mixed rows: only authorized links returned; inline (no hash) rows excluded", async () => {
    h.assigneeUsers = { "asg-1": "user-1", "asg-2": "user-2" };
    h.rows = [
      notif(),
      notif({ id: "notif-2", sent_message_id: "wamid-2", assignee_id: "asg-2" }),
      notif({ id: "notif-3", sent_message_id: "wamid-3", detail_token_hash: null }),
    ];
    const res = await POST(post({ wamids: ["wamid-1", "wamid-2", "wamid-3", "wamid-missing"] }));
    const json = (await res.json()) as { links: Record<string, string> };
    expect(Object.keys(json.links)).toEqual(["wamid-1"]);
  });

  it("rejects oversized batches and malformed bodies", async () => {
    const big = await POST(post({ wamids: Array.from({ length: 101 }, (_, i) => `w${i}`) }));
    expect(big.status).toBe(400);
    const bad = await POST(post({ wamids: "wamid-1" }));
    expect(bad.status).toBe(400);
    const emptyEntry = await POST(post({ wamids: [""] }));
    expect(emptyEntry.status).toBe(400);
  });

  it("401s when unauthenticated", async () => {
    h.authed = false;
    const res = await POST(post({ wamids: ["wamid-1"] }));
    expect(res.status).toBe(401);
  });
});
