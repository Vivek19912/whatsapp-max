// Campaigns route — visibility allowlist forwarding to both RPCs.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  authed: true,
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  listRows: [] as Array<Record<string, unknown>>,
  countValue: 0,
}));

vi.mock("@/lib/meta-ads-analytics/api-auth", () => ({
  requireOwnerContext: async () => {
    if (!h.authed) throw Object.assign(new Error("Forbidden"), { status: 403 });
    return {
      accountId: "acct-1",
      supabase: {
        rpc: async (name: string, args: Record<string, unknown>) => {
          h.rpcCalls.push({ name, args });
          if (name === "get_meta_ads_campaigns") return { data: h.listRows, error: null };
          return { data: h.countValue, error: null };
        },
      },
    };
  },
  validatedAdAccountId: (v: unknown) => (typeof v === "string" && v ? v : null),
  validatedRange: (from: unknown, to: unknown) =>
    typeof from === "string" && typeof to === "string" ? { from, to } : null,
  errorResponse: (err: unknown) =>
    Response.json({ error: err instanceof Error ? err.message : "Error" }, { status: 500 }),
}));

const { GET } = await import("./route");

function request(qs: string): Request {
  return new Request(`https://leadfix.in/api/meta-ads-analytics/campaigns?${qs}`);
}

const BASE_QS = "ad_account=act_10001&from=2026-12-07&to=2026-12-13";

beforeEach(() => {
  h.authed = true;
  h.rpcCalls = [];
  h.listRows = [];
  h.countValue = 0;
});

describe("campaigns visibility", () => {
  it("defaults to all and forwards it to both RPCs", async () => {
    const res = await GET(request(BASE_QS));
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(h.rpcCalls.map((c) => [c.name, c.args]));
    expect(byName["get_meta_ads_campaigns"].p_visibility).toBe("all");
    expect(byName["get_meta_ads_campaigns_count"].p_visibility).toBe("all");
  });

  it("forwards active/paused/activity unchanged", async () => {
    for (const vis of ["active", "paused", "activity"]) {
      h.rpcCalls = [];
      const res = await GET(request(`${BASE_QS}&visibility=${vis}`));
      expect(res.status).toBe(200);
      for (const c of h.rpcCalls) expect(c.args.p_visibility).toBe(vis);
    }
  });

  it("falls back to all on unknown visibility", async () => {
    const res = await GET(request(`${BASE_QS}&visibility=archived`));
    expect(res.status).toBe(200);
    for (const c of h.rpcCalls) expect(c.args.p_visibility).toBe("all");
  });

  it("still requires owner auth", async () => {
    h.authed = false;
    const res = await GET(request(BASE_QS));
    expect(res.status).not.toBe(200);
  });
});
