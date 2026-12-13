// Ensure endpoint — queues exactly the missing span, dedupes identical
// pending jobs, never touches Meta, owner-only with tenant isolation.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  authed: true,
  accountId: "acct-1",
  coverage: null as null | { covered: boolean },
  conn: null as null | { status: string },
  state: null as null | Record<string, unknown>,
  upserts: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/auth/account", () => ({
  requireRole: async () => {
    if (!h.authed) throw Object.assign(new Error("Forbidden"), { status: 403 });
    return {
      accountId: h.accountId,
      userId: "user-1",
      supabase: {
        rpc: async (name: string) => {
          if (name === "get_meta_ads_coverage") return { data: h.coverage ? [h.coverage] : [], error: null };
          throw new Error(`unexpected rpc ${name}`);
        },
      },
    };
  },
  toErrorResponse: (err: unknown) =>
    Response.json({ error: err instanceof Error ? err.message : "Error" }, { status: (err as { status?: number })?.status ?? 500 }),
}));

vi.mock("@/lib/flows/admin-client", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: async () => {
              if (table === "meta_ads_account_connections") return { data: h.conn, error: null };
              return { data: h.state, error: null };
            },
          }),
        }),
      }),
      upsert: async (payload: Record<string, unknown>) => {
        h.upserts.push(payload);
        return { data: null, error: null };
      },
    }),
  }),
}));

const { POST } = await import("./route");

function req(body: unknown): Request {
  return new Request("https://leadfix.in/api/meta-ads-analytics/ensure", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const BODY = { ad_account_id: "act_10001", from: "2026-12-07", to: "2026-12-13" };

beforeEach(() => {
  h.authed = true;
  h.accountId = "acct-1";
  h.coverage = null;
  h.conn = { status: "connected" };
  h.state = null;
  h.upserts = [];
});

describe("ensure", () => {
  it("returns covered without queuing when the ledger is complete", async () => {
    h.coverage = { covered: true };
    const res = await POST(req(BODY));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ covered: true, queued: false });
    expect(h.upserts).toHaveLength(0);
  });

  it("queues exactly the missing span when uncovered", async () => {
    h.coverage = { covered: false };
    const res = await POST(req(BODY));
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json).toMatchObject({ covered: false, queued: true });
    expect(h.upserts).toHaveLength(1);
    expect(h.upserts[0]).toMatchObject({
      account_id: "acct-1",
      ad_account_id: "act_10001",
      status: "pending",
      sync_from: "2026-12-07",
      sync_to: "2026-12-13",
    });
  });

  it("does not rewrite an identical pending job (dedupe)", async () => {
    h.coverage = { covered: false };
    h.state = {
      status: "pending", claimed_at: null, claimed_by: null,
      sync_from: "2026-12-07", sync_to: "2026-12-13",
      updated_at: new Date().toISOString(),
    };
    const res = await POST(req(BODY));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ covered: false, queued: true, running: false });
    expect(h.upserts).toHaveLength(0);
  });

  it("reports running without touching state when a worker holds the claim", async () => {
    h.coverage = { covered: false };
    h.state = {
      status: "running", claimed_at: new Date().toISOString(), claimed_by: "run-x",
      sync_from: "2026-12-07", sync_to: "2026-12-13",
      updated_at: new Date().toISOString(),
    };
    const res = await POST(req(BODY));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ covered: false, queued: true, running: true });
    expect(h.upserts).toHaveLength(0);
  });

  it("404s unknown accounts and 409s revoked ones without queuing", async () => {
    h.coverage = { covered: false };
    h.conn = null;
    expect((await POST(req(BODY))).status).toBe(404);
    h.conn = { status: "revoked" };
    expect((await POST(req(BODY))).status).toBe(409);
    expect(h.upserts).toHaveLength(0);
  });

  it("rejects invalid input and non-owners", async () => {
    expect((await POST(req({ ad_account_id: "nope", from: "2026-12-07", to: "2026-12-13" }))).status).toBe(400);
    expect((await POST(req({ ad_account_id: "act_10001", from: "2026-12-13", to: "2026-12-07" }))).status).toBe(400);
    h.authed = false;
    expect((await POST(req(BODY))).status).not.toBe(200);
  });
});
