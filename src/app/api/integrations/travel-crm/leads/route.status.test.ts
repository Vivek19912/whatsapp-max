// GET /api/integrations/travel-crm/leads — read-only link-status probe.
//
// The lead-details panel calls this on open to decide between
// "Create in Travel CRM" and "Created in Travel CRM / Open in Travel CRM"
// WITHOUT the POST one-click-create side effect: this endpoint never
// creates, updates, or clears anything (no external lead POST, no link
// delete — POST owns stale-link clearing on the next create attempt).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const SECRET = "wacrm_secret_123";
const BASE = "https://crm.example.com";

const h = vi.hoisted(() => ({
  authed: true,
  role: "agent",
  accountId: "acct-1",
  userId: "user-1",
  flows: [] as Row[],
  flow_runs: [] as Row[],
  contacts: [] as Row[],
  accounts: [] as Row[],
  profiles: [] as Row[],
  links: [] as Row[],
  travelLeadPosts: [] as Array<{ url: string; body: unknown }>,
  verifyBehavior: "exists" as "exists" | "missing" | "throw" | "unauthorized",
  /** Travel CRM `assignedToName` to report; `includeAssigneeField:false` simulates a pre-assignee backend. */
  assigneeName: "Puru Kashyap" as string | null,
  includeAssigneeField: true as boolean,
}));

function statusError(status: number, message: string) {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

vi.mock("@/lib/auth/account", () => ({
  requireRole: async (min: string) => {
    if (!h.authed) throw statusError(401, "Unauthorized");
    const rank: Record<string, number> = { viewer: 1, agent: 2, admin: 3, owner: 4 };
    if ((rank[h.role] ?? 0) < (rank[min] ?? 99)) throw statusError(403, "Forbidden");
    return { supabase: fakeSupabase(), accountId: h.accountId, userId: h.userId, role: h.role };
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

function storeFor(table: string): Row[] {
  switch (table) {
    case "flows":
      return h.flows;
    case "flow_runs":
      return h.flow_runs;
    case "contacts":
      return h.contacts;
    case "accounts":
      return h.accounts;
    case "profiles":
      return h.profiles;
    case "travel_crm_lead_links":
      return h.links;
    default:
      return [];
  }
}

function fakeSupabase() {
  const api: Record<string, unknown> = {};
  api.from = (table: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    const q: Record<string, unknown> = {};
    q.select = () => q;
    q.eq = (col: string, val: unknown) => {
      filters.push((r) => r[col] === val);
      return q;
    };
    const matched = () => storeFor(table).filter((r) => filters.every((f) => f(r)));
    q.maybeSingle = async () => ({ data: matched()[0] ?? null, error: null });
    q.single = async () => {
      const hit = matched()[0] ?? null;
      return hit
        ? { data: hit, error: null }
        : { data: null, error: { message: "no row", code: "PGRST116" } };
    };
    q.then = (resolve: (v: unknown) => void) => resolve({ data: matched(), error: null });
    return q;
  };
  return api;
}

function mockTravel() {
  vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
    const u = String(url);
    const verifyMatch = u.match(/\/api\/integrations\/wacrm\/leads\/([^/?]+)/);
    if (verifyMatch && ((init?.method ?? "GET") === "GET")) {
      if (h.verifyBehavior === "throw") {
        const err = new Error("timed out");
        err.name = "AbortError";
        throw err;
      }
      if (h.verifyBehavior === "unauthorized") {
        return new Response(
          JSON.stringify({ success: false, error: { code: "UNAUTHORIZED", message: "Bad token." } }),
          { status: 401 },
        );
      }
      const exists = h.verifyBehavior !== "missing";
      const data: Record<string, unknown> = { exists, leadId: decodeURIComponent(verifyMatch[1]) };
      if (h.includeAssigneeField) data.assignedToName = h.assigneeName;
      return new Response(
        JSON.stringify({ success: true, data }),
        { status: 200 },
      );
    }
    if (u.endsWith("/api/integrations/wacrm/leads")) {
      // The status probe must NEVER reach the external create endpoint.
      h.travelLeadPosts.push({ url: u, body: (init?.body as string) ?? "" });
      return new Response(
        JSON.stringify({ success: true, data: { leadId: "tcrm-should-never-happen", alreadyExists: false } }),
        { status: 201 },
      );
    }
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch);
}

const { GET } = await import("./route");

function get(query: string) {
  return new Request(`https://app.test/api/integrations/travel-crm/leads${query}`, {
    method: "GET",
  });
}

function seed() {
  h.flows = [{ id: "flow-1", account_id: "acct-1" }];
  h.flow_runs = [
    {
      id: "run-1",
      flow_id: "flow-1",
      user_id: "u-creator",
      contact_id: "c-1",
      vars: { travel_date: "2026-12-01", destination: "Goa", city: "Panaji", nights: "3", adults: "2" },
    },
  ];
  h.contacts = [{ id: "c-1", phone: "+911234567890", name: "Rahul", email: "a@b.co" }];
  h.accounts = [{ id: "acct-1", owner_user_id: "u-owner" }];
  h.profiles = [
    { account_id: "acct-1", user_id: "u-owner", email: "owner@acme.com", full_name: "Owner" },
  ];
  h.links = [];
}

beforeEach(() => {
  h.authed = true;
  h.role = "agent";
  h.accountId = "acct-1";
  h.userId = "user-1";
  h.travelLeadPosts = [];
  h.verifyBehavior = "exists";
  h.assigneeName = "Puru Kashyap";
  h.includeAssigneeField = true;
  seed();
  mockTravel();
  vi.stubEnv("TRAVEL_CRM_BASE_URL", BASE);
  vi.stubEnv("TRAVEL_CRM_INTEGRATION_SECRET", SECRET);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GET /api/integrations/travel-crm/leads (read-only status probe)", () => {
  it("400s without flow_id/flow_run_id", async () => {
    expect((await GET(get("?flow_id=flow-1"))).status).toBe(400);
    expect((await GET(get("?flow_run_id=run-1"))).status).toBe(400);
  });

  it("401s unauthenticated callers (tenant isolation)", async () => {
    h.authed = false;
    expect((await GET(get("?flow_id=flow-1&flow_run_id=run-1"))).status).toBe(401);
  });

  it("503s when the integration is not configured", async () => {
    vi.stubEnv("TRAVEL_CRM_INTEGRATION_SECRET", "");
    const res = await GET(get("?flow_id=flow-1&flow_run_id=run-1"));
    expect(res.status).toBe(503);
  });

  it("404s unknown leads (same not-found shape as POST, no oracle)", async () => {
    const res = await GET(get("?flow_id=flow-1&flow_run_id=nope"));
    expect(res.status).toBe(404);
  });

  it("reports exists:false with no link — and never calls the external create endpoint", async () => {
    const res = await GET(get("?flow_id=flow-1&flow_run_id=run-1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, exists: false, leadId: null, leadUrl: null });
    expect(h.travelLeadPosts).toHaveLength(0);
  });

  it("reports exists:true for a live link with the CURRENT Travel CRM assignee — without creating or duplicating", async () => {
    h.links = [
      {
        id: "link-1",
        account_id: "acct-1",
        flow_run_id: "run-1",
        integration_type: "travel-crm",
        status: "created",
        external_lead_id: "tcrm-OLD",
      },
    ];
    const res = await GET(get("?flow_id=flow-1&flow_run_id=run-1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      exists: true,
      leadId: "tcrm-OLD",
      leadUrl: `${BASE}/queries/tcrm-OLD`,
      assignedToName: "Puru Kashyap",
      assignedToState: "assigned",
    });
    expect(h.travelLeadPosts).toHaveLength(0);
  });

  it("reports unassigned only on an explicit Travel CRM null — and unavailable when the field is absent (older backend)", async () => {
    h.links = [
      {
        id: "link-1",
        account_id: "acct-1",
        flow_run_id: "run-1",
        integration_type: "travel-crm",
        status: "created",
        external_lead_id: "tcrm-OLD",
      },
    ];
    h.assigneeName = null;
    const res = await GET(get("?flow_id=flow-1&flow_run_id=run-1"));
    expect(await res.json()).toMatchObject({
      success: true, exists: true, assignedToName: null, assignedToState: "unassigned",
    });

    // Older Travel CRM backend without the field: exists still verifies,
    // but the assignee is unknown → unavailable, never unassigned.
    h.includeAssigneeField = false;
    const res2 = await GET(get("?flow_id=flow-1&flow_run_id=run-1"));
    expect(await res2.json()).toMatchObject({
      success: true, exists: true, assignedToName: null, assignedToState: "unavailable",
    });
    expect(h.travelLeadPosts).toHaveLength(0);
  });

  it("reports exists:false for a confirmed-stale link — and does NOT delete it (POST owns clearing)", async () => {
    h.verifyBehavior = "missing";
    h.links = [
      {
        id: "link-1",
        account_id: "acct-1",
        flow_run_id: "run-1",
        integration_type: "travel-crm",
        status: "created",
        external_lead_id: "tcrm-OLD",
      },
    ];
    const res = await GET(get("?flow_id=flow-1&flow_run_id=run-1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, exists: false });
    // Read-only: the row stays for POST's stale-clear + recreate flow.
    expect(h.links).toHaveLength(1);
    expect(h.travelLeadPosts).toHaveLength(0);
  });

  it("surfaces inconclusive verification as an error (panel retries, never assumes not-created)", async () => {
    h.verifyBehavior = "throw";
    h.links = [
      {
        id: "link-1",
        account_id: "acct-1",
        flow_run_id: "run-1",
        integration_type: "travel-crm",
        status: "created",
        external_lead_id: "tcrm-OLD",
      },
    ];
    const res = await GET(get("?flow_id=flow-1&flow_run_id=run-1"));
    expect(res.status).toBe(502);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.success).toBe(false);
  });
});
