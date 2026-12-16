// Refresh endpoint — Today-scoped refreshes nudge the worker immediately;
// every other range keeps queue-only behavior (no inline worker start).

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
  return new Request("https://leadfix.in/api/meta-ads-analytics/refresh", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const todayUtc = () => new Date().toISOString().slice(0, 10);
const yesterdayUtc = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

beforeEach(() => {
  h.authed = true;
  h.accountId = "acct-1";
  h.conn = { status: "connected", timezone: "UTC" };
  h.state = {
    status: "succeeded", claimed_at: null,
    last_success_at: new Date(Date.now() - 3_600_000).toISOString(),
    refresh_request_id: null, refresh_requested_at: null,
    refresh_from: null, refresh_to: null, sync_from: null, sync_to: null,
    updated_at: new Date(Date.now() - 3_600_000).toISOString(),
  };
  h.upserts = [];
  h.nudges = 0;
});

describe("POST /refresh (Today immediate nudge)", () => {
  it("queues Today and starts the worker immediately", async () => {
    const res = await POST(req({ ad_account_id: "act_10001", from: todayUtc(), to: todayUtc() }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json).toMatchObject({ ok: true, queued: true });
    expect(h.upserts[0]).toMatchObject({ sync_from: todayUtc(), sync_to: todayUtc() });
    expect(h.nudges).toBeGreaterThanOrEqual(1);
  });

  it("queues a historical range WITHOUT starting the worker inline", async () => {
    const res = await POST(req({ ad_account_id: "act_10001", from: yesterdayUtc(), to: yesterdayUtc() }));
    expect(res.status).toBe(200);
    expect(h.upserts[0]).toMatchObject({ sync_from: yesterdayUtc(), sync_to: yesterdayUtc() });
    expect(h.nudges).toBe(0);
  });

  it("nudges the worker when the identical Today job is already queued (202)", async () => {
    h.state = {
      status: "pending", claimed_at: null, last_success_at: null,
      refresh_request_id: "req-9", refresh_requested_at: new Date().toISOString(),
      refresh_from: todayUtc(), refresh_to: todayUtc(),
      sync_from: todayUtc(), sync_to: todayUtc(),
      updated_at: new Date().toISOString(),
    };
    const res = await POST(req({ ad_account_id: "act_10001", from: todayUtc(), to: todayUtc() }));
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ pending: true, queued: true, request_id: "req-9" });
    expect(h.upserts).toHaveLength(0);
    expect(h.nudges).toBeGreaterThanOrEqual(1);
  });
});
