// Live Today endpoint — queues exactly account-local today, dedupes across
// tabs/users, respects backoff, nudges the worker, never touches other
// scopes. Owner-only with tenant isolation; never fetches Meta itself.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  authed: true,
  accountId: "acct-1",
  conn: null as null | { status: string; timezone?: string | null },
  state: null as null | Record<string, unknown>,
  upserts: [] as Array<Record<string, unknown>>,
  nudges: 0,
}));

vi.mock("@/lib/auth/account", () => ({
  requireRole: async () => {
    if (!h.authed) throw Object.assign(new Error("Forbidden"), { status: 403 });
    return { accountId: h.accountId, userId: "user-1", supabase: {} };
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

vi.mock("@/lib/meta-ads-analytics/config", () => ({
  metaAdsAnalyticsConfig: () => ({ appId: "app", appSecret: "secret", graphVersion: "v26.0" }),
}));

vi.mock("@/lib/meta-ads-analytics/sync", () => ({
  runDueSyncs: async () => {
    h.nudges += 1;
    return [];
  },
}));

const { POST } = await import("./route");

function req(body: unknown): Request {
  return new Request("https://leadfix.in/api/meta-ads-analytics/live", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const BODY = { ad_account_id: "act_10001" };
const todayUtc = () => new Date().toISOString().slice(0, 10);

beforeEach(() => {
  h.authed = true;
  h.accountId = "acct-1";
  h.conn = { status: "connected", timezone: "UTC" };
  h.state = null;
  h.upserts = [];
  h.nudges = 0;
});

describe("POST /live (Today only)", () => {
  it("queues exactly account-local today and nudges the worker when idle", async () => {
    h.state = {
      status: "succeeded", claimed_at: null, sync_from: null, sync_to: null,
      last_success_at: new Date(Date.now() - 10 * 60_000).toISOString(),
      next_run_at: new Date(Date.now() + 50 * 60_000).toISOString(),
      refresh_request_id: null, refresh_requested_at: null, updated_at: new Date().toISOString(),
    };
    const res = await POST(req(BODY));
    expect(res.status).toBe(202);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json).toMatchObject({ ok: true, queued: true, pending: true, from: todayUtc(), to: todayUtc() });
    expect(typeof json.request_id).toBe("string");
    expect(h.upserts).toHaveLength(1);
    expect(h.upserts[0]).toMatchObject({
      account_id: "acct-1", ad_account_id: "act_10001", status: "pending",
      sync_from: todayUtc(), sync_to: todayUtc(),
    });
    expect(h.nudges).toBeGreaterThanOrEqual(1);
  });

  it("dedupes a publish from seconds ago (multi-tab/user stampede guard)", async () => {
    h.state = {
      status: "succeeded", claimed_at: null, sync_from: null, sync_to: null,
      last_success_at: new Date(Date.now() - 10_000).toISOString(),
      next_run_at: new Date(Date.now() + 59 * 60_000).toISOString(),
      refresh_request_id: null, refresh_requested_at: null, updated_at: new Date().toISOString(),
    };
    const res = await POST(req(BODY));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, fresh: true, queued: false });
    expect(h.upserts).toHaveLength(0);
  });

  it("watches a running fetch without queueing a second one", async () => {
    h.state = {
      status: "running", claimed_at: new Date().toISOString(), sync_from: todayUtc(), sync_to: todayUtc(),
      last_success_at: null, next_run_at: new Date().toISOString(),
      refresh_request_id: "req-1", refresh_requested_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    const res = await POST(req(BODY));
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ ok: true, pending: true, running: true, request_id: "req-1" });
    expect(h.upserts).toHaveLength(0);
  });

  it("reuses a pending different-scope (historical backfill) job untouched", async () => {
    h.state = {
      status: "pending", claimed_at: null, sync_from: "2026-09-13", sync_to: "2026-10-31",
      last_success_at: null, next_run_at: new Date().toISOString(),
      refresh_request_id: null, refresh_requested_at: null, updated_at: new Date().toISOString(),
    };
    const res = await POST(req(BODY));
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ ok: true, queued: true, pending: true, deferred: true });
    expect(h.upserts).toHaveLength(0);
    expect(h.nudges).toBeGreaterThanOrEqual(1);
  });

  it("respects failed backoff instead of queueing", async () => {
    h.state = {
      status: "failed", claimed_at: null, sync_from: todayUtc(), sync_to: todayUtc(),
      last_success_at: null, next_run_at: new Date(Date.now() + 30 * 60_000).toISOString(),
      refresh_request_id: null, refresh_requested_at: null, updated_at: new Date().toISOString(),
    };
    const res = await POST(req(BODY));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, queued: false, backoff: true });
    expect(h.upserts).toHaveLength(0);
    expect(h.nudges).toBe(0);
  });

  it("404s unknown accounts, 409s revoked, 400s bad input, rejects non-owners", async () => {
    h.conn = null;
    expect((await POST(req(BODY))).status).toBe(404);
    h.conn = { status: "revoked", timezone: "UTC" };
    expect((await POST(req(BODY))).status).toBe(409);
    h.conn = { status: "connected", timezone: "UTC" };
    expect((await POST(req({ ad_account_id: "nope" }))).status).toBe(400);
    h.authed = false;
    expect((await POST(req(BODY))).status).not.toBe(200);
  });
});
