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
      return { supabase: {}, accountId: h.accountId };
    },
  };
});

vi.mock("@/lib/meta-ads-analytics/store", () => ({
  getAdsConnectionToken: async (_db: unknown, accountId: string, adAccountId: string) => {
    if (accountId !== h.accountId || !h.token) return null;
    void adAccountId;
    return { token: h.token, tokenAppId: null };
  },
}));

vi.mock("@/lib/meta-ads-analytics/config", () => ({
  metaAdsAnalyticsConfig: () => h.config,
}));

vi.mock("@/lib/meta-ads-analytics/graph-client", () => ({
  adsGraphRequest: async () => {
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
});

describe("GET /api/meta-ads-analytics/balance", () => {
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
