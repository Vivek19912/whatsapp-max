// GET /api/integrations/meta-crm/workspace-origin — route contracts.
// Read-only lookup for the Workspace dropdown. Never writes, never
// touches Meta, never leaks tokens.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  accountId: "acct-1",
  roleOk: true,
  originImpl: null as null | ((args: Record<string, unknown>) => Promise<unknown>),
  originCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/auth/account", () => ({
  getCurrentAccount: async () => {
    if (!h.roleOk) throw Object.assign(new Error("Forbidden"), { status: 403 });
    return { supabase: {}, accountId: h.accountId, userId: "u1" };
  },
  toErrorResponse: (err: unknown) =>
    Response.json(
      { error: err instanceof Error ? err.message : "error" },
      { status: (err as { status?: number })?.status ?? 500 },
    ),
}));

vi.mock("@/lib/meta-crm/workspace-origin", () => ({
  getWorkspaceOrigin: async (db: unknown, args: Record<string, unknown>) => {
    h.originCalls.push(args);
    if (h.originImpl) return h.originImpl(args);
    return {
      eligible: true,
      reason: null,
      message: "Ready.",
      info: {
        originalEventId: "evt-1",
        eventName: "Lead",
        destinationDatasetId: "Y",
      },
      currentDatasetId: "Y",
      metaLeadId: "111",
    };
  },
}));

const { GET } = await import("./route");

const url = (q: string) => new Request(`https://app.test/api/integrations/meta-crm/workspace-origin?${q}`);

beforeEach(() => {
  h.accountId = "acct-1";
  h.roleOk = true;
  h.originImpl = null;
  h.originCalls = [];
});

describe("GET /api/integrations/meta-crm/workspace-origin", () => {
  it("returns eligibility with account scoping and no secrets", async () => {
    const res = await GET(url("flow_id=flow-1&run_id=run-1&event_name=Lead"));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; eligible: boolean; info: { originalEventId: string } };
    expect(json.ok).toBe(true);
    expect(json.eligible).toBe(true);
    expect(json.info.originalEventId).toBe("evt-1");
    expect(JSON.stringify(json).toLowerCase()).not.toContain("token");
    expect(h.originCalls[0]).toMatchObject({ accountId: "acct-1", flowId: "flow-1", runId: "run-1" });
  });

  it("requires flow, run and valid event_name", async () => {
    expect((await GET(url("flow_id=flow-1&run_id=run-1"))).status).toBe(400);
    expect((await GET(url("flow_id=flow-1&run_id=run-1&event_name=Bogus"))).status).toBe(400);
    expect((await GET(url("flow_id=&run_id=run-1&event_name=Lead"))).status).toBe(400);
  });

  it("isolates tenants by resolved account", async () => {
    h.accountId = "acct-2";
    await GET(url("flow_id=flow-1&run_id=run-1&event_name=Lead"));
    expect(h.originCalls[0].accountId).toBe("acct-2");
  });

  it("rejects unauthenticated callers", async () => {
    h.roleOk = false;
    expect((await GET(url("flow_id=flow-1&run_id=run-1&event_name=Lead"))).status).toBe(403);
  });
});
