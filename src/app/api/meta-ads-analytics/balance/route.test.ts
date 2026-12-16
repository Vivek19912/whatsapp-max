// Balance endpoint — owner-only, tenant-scoped, verified/postpaid/
// unavailable mapping; tokens and funding details never leave the server.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  authed: true,
  accountId: "acct-1",
  token: "tok-1" as string | null,
  config: { graphVersion: "v26.0" } as Record<string, unknown> | null,
  graph: null as unknown,
  graphError: null as unknown,
  graphCalls: 0,
  graphDeferred: null as Promise<unknown> | null,
  // Regression sentinels: the token lookup MUST use the service-role
  // admin client, never the RLS-scoped user client (connections table
  // revokes all authenticated access — the production N/A bug).
  adminClient: { __client: "service-role-admin" } as Record<string, unknown>,
  userClient: { __client: "user-rls" } as Record<string, unknown>,
  tokenLookupArgs: [] as Array<{ db: unknown; accountId: string; adAccountId: string }>,
  foreignAdAccountId: "act_999999999999999" as string,
}));

vi.mock("@/lib/auth/account", () => ({
  getCurrentAccount: async () => {
    if (!h.authed) throw Object.assign(new Error("Forbidden"), { status: 403 });
    return { accountId: h.accountId, userId: "user-1", supabase: {} };
  },
  toErrorResponse: (err: unknown) =>
    Response.json({ error: err instanceof Error ? err.message : "Error" }, { status: (err as { status?: number })?.status ?? 500 }),
}));

vi.mock("@/lib/meta-ads-analytics/api-auth", async (importOriginal) => {
  const mod = (await importOriginal()) as Record<string, unknown>;
  return {
    ...mod,
    requireOwnerContext: async () => {
      if (!h.authed) throw Object.assign(new Error("Forbidden"), { status: 403 });
      return { supabase: h.userClient, accountId: h.accountId };
    },
  };
});

vi.mock("@/lib/flows/admin-client", () => ({
  supabaseAdmin: () => h.adminClient,
}));

vi.mock("@/lib/meta-ads-analytics/store", () => ({
  getAdsConnectionToken: async (db: unknown, accountId: string, adAccountId: string) => {
    h.tokenLookupArgs.push({ db, accountId, adAccountId });
    if (accountId !== h.accountId || !h.token) return null;
    if (adAccountId === h.foreignAdAccountId) return null;
    return { token: h.token, tokenAppId: null };
  },
}));

vi.mock("@/lib/meta-ads-analytics/config", () => ({
  metaAdsAnalyticsConfig: () => h.config,
}));

vi.mock("@/lib/meta-ads-analytics/graph-client", () => ({
  adsGraphRequest: async () => {
    h.graphCalls += 1;
    if (h.graphDeferred) return h.graphDeferred;
    if (h.graphError) throw h.graphError;
    return h.graph;
  },
}));

const { GET } = await import("./route");

function req(ad: string | null): Request {
  const q = ad === null ? "" : `?ad_account=${encodeURIComponent(ad)}`;
  return new Request(`https://leadfix.in/api/meta-ads-analytics/balance${q}`);
}

beforeEach(() => {
  h.authed = true;
  h.token = "tok-1";
  h.config = { graphVersion: "v26.0" };
  h.graph = null;
  h.graphError = null;
  h.graphCalls = 0;
  h.graphDeferred = null;
  h.tokenLookupArgs = [];
});

describe("GET /api/meta-ads-analytics/balance", () => {
  it("REGRESSION: token lookup uses the service-role admin client, scoped to the caller's tenant", async () => {
    // Production bug: passing the RLS-scoped ctx.supabase made every
    // lookup fail (connections table revokes authenticated access),
    // so Available Funds rendered N/A despite a verified Meta figure.
    h.graph = { is_prepay_account: true, currency: "INR", funding_source_details: { id: "x", type: 20, display_string: "Available Balance (₹146.15 INR)" } };
    const res = await GET(req("act_2149164298713227"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "verified", amount: 146.15 });
    expect(h.tokenLookupArgs).toHaveLength(1);
    expect(h.tokenLookupArgs[0].db).toBe(h.adminClient);
    expect(h.tokenLookupArgs[0].db).not.toBe(h.userClient);
    expect(h.tokenLookupArgs[0]).toMatchObject({ accountId: "acct-1", adAccountId: "act_2149164298713227" });
  });

  it("cannot access another tenant's ad account funds (404, Meta never called)", async () => {
    h.graph = { is_prepay_account: true, currency: "INR", funding_source_details: { id: "x", type: 20, display_string: "Available Balance (₹146.15 INR)" } };
    const res = await GET(req(h.foreignAdAccountId));
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("amount");
    expect(h.graphCalls).toBe(0);
    // Lookup stayed scoped to the caller's own tenant.
    expect(h.tokenLookupArgs[0]).toMatchObject({ accountId: "acct-1", adAccountId: h.foreignAdAccountId });
    expect(h.tokenLookupArgs[0].db).toBe(h.adminClient);
  });

  it("rejects unauthenticated callers", async () => {
    h.authed = false;
    const res = await GET(req("act_100000000000002"));
    expect(res.status).toBe(403);
  });

  it("rejects unconnected or foreign ad accounts", async () => {
    h.token = null;
    const res = await GET(req("act_100000000000001"));
    expect(res.status).toBe(404);
  });

  it("returns verified prepaid funds only from a labelled type-20 figure", async () => {
    h.graph = { is_prepay_account: true, currency: "inr", funding_source_details: { id: "x", type: 20, display_string: "Available balance: ₹1,234.56" } };
    const res = await GET(req("act_848420044582449"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: "verified", amount: 1234.56, currency: "INR" });
    expect(body).not.toHaveProperty("display_string");
    expect(body).not.toHaveProperty("funding_source_details");
    expect(typeof body.fetchedAt).toBe("string");
  });

  it("returns unavailable for a bare figure with no funds meaning — even zero", async () => {
    h.graph = { is_prepay_account: true, currency: "INR", funding_source_details: { id: "x", type: 20, display_string: "₹0.00" } };
    expect(((await (await GET(req("act_100000000000002"))).json()) as Record<string, unknown>).status).toBe("unavailable");
    h.graph = { is_prepay_account: true, currency: "INR", funding_source_details: { id: "x", type: 20, display_string: "₹1,234.56" } };
    expect(((await (await GET(req("act_100000000000002"))).json()) as Record<string, unknown>).status).toBe("unavailable");
  });

  it("verifies stored funds even when the account is not flagged prepaid", async () => {
    // Regression: is_prepay_account must not gate fund display — accounts
    // can hold stored funds (type 20) without the prepaid flag.
    h.graph = { is_prepay_account: false, currency: "INR", funding_source_details: { id: "x", type: 20, display_string: "Available Funds: ₹788.80" } };
    const res = await GET(req("act_100000000000002"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "verified", amount: 788.8, currency: "INR" });
    h.graph = { is_prepay_account: false, currency: "INR", funding_source_details: { id: "x", type: 20, display_string: "no numbers here" } };
    const res2 = await GET(req("act_100000000000002"));
    expect(((await res2.json()) as Record<string, unknown>).status).toBe("unavailable");
  });

  it("returns unavailable (not postpaid) when the billing flag is missing", async () => {
    h.graph = { currency: "INR", funding_source_details: { id: "x", type: 1, display_string: "x" } };
    expect(((await (await GET(req("act_100000000000002"))).json()) as Record<string, unknown>).status).toBe("unavailable");
  });

  it("returns postpaid for non-prepaid accounts without exposing the bill", async () => {
    h.graph = { is_prepay_account: false, currency: "INR", balance: "18248", funding_source_details: { id: "x", type: 1, display_string: "5100********1234" } };
    const res = await GET(req("act_848420044582449"));
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("postpaid");
    expect(body.amount).toBeNull();
    expect(JSON.stringify(body)).not.toContain("18248");
    expect(JSON.stringify(body)).not.toContain("1234");
  });

  it("verifies the exact live Vacation Triangle shape from display_string (never `balance`)", async () => {
    // Captured live 2026-12-16: type 20, "Available Balance (₹146.15 INR)",
    // balance field deliberately different — must never be exposed.
    h.graph = {
      is_prepay_account: true,
      currency: "INR",
      balance: "270766",
      funding_source_details: { id: "6927528800694656", type: 20, display_string: "Available Balance (₹146.15 INR)" },
    };
    const res = await GET(req("act_2149164298713227"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: "verified", amount: 146.15, currency: "INR" });
    expect(JSON.stringify(body)).not.toContain("270766");
    expect(body).not.toHaveProperty("funding_source_details");
  });

  it("verifies a genuine labelled zero (₹0.00 is data, not N/A)", async () => {
    h.graph = { is_prepay_account: true, currency: "INR", funding_source_details: { id: "x", type: 20, display_string: "Available Balance (₹0.00 INR)" } };
    const res = await GET(req("act_100000000000002"));
    expect(await res.json()).toMatchObject({ status: "verified", amount: 0, currency: "INR" });
  });

  it("dedupes overlapping concurrent requests into one Meta call", async () => {
    let resolveGraph: (v: unknown) => void = () => {};
    h.graphDeferred = new Promise((resolve) => { resolveGraph = resolve; });
    const p1 = GET(req("act_100000000000002"));
    const p2 = GET(req("act_100000000000002"));
    // Let both handlers reach the shared in-flight promise.
    await new Promise((r) => setTimeout(r, 20));
    expect(h.graphCalls).toBe(1);
    resolveGraph({ is_prepay_account: true, currency: "INR", funding_source_details: { id: "x", type: 20, display_string: "Available Balance (₹146.15 INR)" } });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(((await r1.json()) as Record<string, unknown>).amount).toBe(146.15);
    expect(h.graphCalls).toBe(1);
  });

  it("returns unavailable when the type-20 source or figure is missing", async () => {
    h.graph = { is_prepay_account: true, currency: "INR", funding_source_details: { id: "x", type: 1, display_string: "x" } };
    expect(((await (await GET(req("act_100000000000002"))).json()) as Record<string, unknown>).status).toBe("unavailable");
    h.graph = { is_prepay_account: true, currency: "INR", funding_source_details: { id: "x", type: 20, display_string: "no numbers here" } };
    expect(((await (await GET(req("act_100000000000002"))).json()) as Record<string, unknown>).status).toBe("unavailable");
  });

  it("returns unavailable (never throws) when Meta fails", async () => {
    h.graphError = new Error("Meta is down");
    const res = await GET(req("act_100000000000002"));
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>).status).toBe("unavailable");
  });
});
