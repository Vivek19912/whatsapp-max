// POST /api/integrations/meta-ads-accounts/select — owner picks the
// analytics ad account. Tenant-scoped, connected-only, exactly one
// flagged row per account.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  accountId: "acct-1",
  userId: "owner-1",
  authed: true,
  rows: new Map<string, { status: string; is_selected: boolean }>(),
  failUpdate: false,
}));

vi.mock("@/lib/auth/account", () => ({
  requireRole: async () => {
    if (!h.authed) throw Object.assign(new Error("Forbidden"), { status: 403 });
    return { accountId: h.accountId, userId: h.userId, supabase: {} };
  },
  toErrorResponse: (err: unknown) =>
    Response.json(
      { error: err instanceof Error ? err.message : "Error" },
      { status: (err as { status?: number })?.status ?? 500 },
    ),
}));

function chain(run: (filters: Array<[string, unknown]>) => Promise<unknown>, filters: Array<[string, unknown]> = []) {
  return {
    eq: (col: string, val: unknown) => chain(run, [...filters, [col, val]]),
    maybeSingle: () => run(filters),
    then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => run(filters).then(resolve, reject),
  };
}

vi.mock("@/lib/flows/admin-client", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table !== "meta_ads_account_connections") throw new Error(`unexpected table ${table}`);
      return {
        select: () =>
          chain(async (filters) => {
            const get = (c: string) => filters.find(([k]) => k === c)?.[1];
            const row = h.rows.get(`${get("account_id")}|${get("ad_account_id")}`) ?? null;
            return { data: row, error: null };
          }),
        update: (payload: Record<string, unknown>) =>
          chain(async (filters) => {
            if (h.failUpdate) return { data: null, error: { message: "db down" } };
            for (const [k, row] of h.rows) {
              if (filters.every(([c, v]) => (row as Record<string, unknown>)[c] === v)) {
                h.rows.set(k, { ...(row as object), ...payload } as { status: string; is_selected: boolean });
              }
            }
            return { data: null, error: null };
          }),
      };
    },
  }),
}));

const { POST } = await import("./route");

function req(body: unknown) {
  return new Request("https://app.test/api/integrations/meta-ads-accounts/select", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  h.authed = true;
  h.failUpdate = false;
  h.rows = new Map([
    ["acct-1|act_10001", { account_id: "acct-1", ad_account_id: "act_10001", status: "connected", is_selected: false }],
    ["acct-1|act_10002", { account_id: "acct-1", ad_account_id: "act_10002", status: "connected", is_selected: true }],
    ["acct-1|act_10003", { account_id: "acct-1", ad_account_id: "act_10003", status: "revoked", is_selected: false }],
    ["acct-2|act_90001", { account_id: "acct-2", ad_account_id: "act_90001", status: "connected", is_selected: false }],
  ]);
});

describe("POST /api/integrations/meta-ads-accounts/select", () => {
  it("selects a connected account and unsets the previous one", async () => {
    const res = await POST(req({ ad_account_id: "act_10001" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ad_account_id: "act_10001" });
    expect(h.rows.get("acct-1|act_10001")).toMatchObject({ is_selected: true });
    expect(h.rows.get("acct-1|act_10002")).toMatchObject({ is_selected: false });
  });

  it("accepts bare numeric ids", async () => {
    const res = await POST(req({ ad_account_id: "10001" }));
    expect(res.status).toBe(200);
  });

  it("rejects malformed ids", async () => {
    for (const bad of ["", "abc", "act_", null]) {
      expect((await POST(req({ ad_account_id: bad }))).status).toBe(400);
    }
  });

  it("rejects unconnected accounts with 404", async () => {
    expect((await POST(req({ ad_account_id: "act_90002" }))).status).toBe(404);
  });

  it("rejects revoked accounts without reviving them", async () => {
    const res = await POST(req({ ad_account_id: "act_10003" }));
    expect(res.status).toBe(409);
    expect(h.rows.get("acct-1|act_10003")).toMatchObject({ status: "revoked", is_selected: false });
  });

  it("rejects other tenants' accounts", async () => {
    const res = await POST(req({ ad_account_id: "act_90001" }));
    expect(res.status).toBe(404);
    expect(h.rows.get("acct-2|act_90001")).toMatchObject({ is_selected: false });
  });

  it("requires owner auth", async () => {
    h.authed = false;
    expect((await POST(req({ ad_account_id: "act_10001" }))).status).toBe(403);
    expect(h.rows.get("acct-1|act_10001")).toMatchObject({ is_selected: false });
  });
});
