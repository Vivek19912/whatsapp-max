// Regression tests for the act_act_ endpoint bug.
//
// These tests inspect the ACTUAL outgoing request URLs (captured from the
// fetch layer) — not merely mocked Meta responses. Every URL must contain
// exactly one act_ prefix and no doubled slashes, for numeric and
// canonical account IDs, across daily, period and metadata fetches.

import { describe, expect, it, vi } from "vitest";

import {
  adsCampaignsEdgePath,
  adsInsightsObjectId,
  syncAdAccount,
} from "@/lib/meta-ads-analytics/sync";

const config = { appId: "platform-app", appSecret: "platform-secret", graphVersion: "v26.0" };
const NUMERIC = "848420044582449";
const CANONICAL = "act_848420044582449";

describe("adsInsightsObjectId", () => {
  it("accepts numeric IDs", () => {
    expect(adsInsightsObjectId(NUMERIC)).toBe(CANONICAL);
  });
  it("accepts canonical act_ IDs without doubling the prefix", () => {
    expect(adsInsightsObjectId(CANONICAL)).toBe(CANONICAL);
  });
  it("rejects invalid IDs", () => {
    expect(() => adsInsightsObjectId("")).toThrow();
    expect(() => adsInsightsObjectId("abc")).toThrow();
    expect(() => adsInsightsObjectId("act_")).toThrow();
    expect(() => adsInsightsObjectId("123")).toThrow();
  });
  it("never emits act_act_", () => {
    for (const raw of [NUMERIC, CANONICAL, "  act_848420044582449  "]) {
      expect(adsInsightsObjectId(raw)).not.toContain("act_act_");
    }
  });
});

describe("adsCampaignsEdgePath", () => {
  it("builds the documented campaigns edge for both input formats", () => {
    expect(adsCampaignsEdgePath(NUMERIC)).toBe(`/${CANONICAL}/campaigns`);
    expect(adsCampaignsEdgePath(CANONICAL)).toBe(`/${CANONICAL}/campaigns`);
  });
  it("never appends /insights and never doubles the prefix", () => {
    for (const raw of [NUMERIC, CANONICAL]) {
      const p = adsCampaignsEdgePath(raw);
      expect(p).not.toContain("/insights");
      expect(p).not.toContain("act_act_");
      expect(p).not.toContain("adcampaigns");
    }
  });
});

describe("syncAdAccount request URLs", () => {
  function stubFetch(captured: string[]) {
    return vi.fn(async (url: string) => {
      captured.push(url);
      const u = new URL(url);
      const path = u.pathname;
      const params = u.searchParams;
      let body: unknown = { data: [] };
      if (path.endsWith("/insights")) {
        if (params.get("time_increment") === "1") {
          body = params.get("level") === "campaign"
            ? { data: [{ date_start: "2026-12-06", campaign_id: "111", campaign_name: "C1", spend: "10", impressions: "100", actions: [] }] }
            : { data: [{ date_start: "2026-12-06", spend: "10", impressions: "100", reach: "50", frequency: "2", actions: [] }] };
        } else {
          body = { data: [{ spend: "10", impressions: "100", reach: "50", frequency: "2", clicks: "5", actions: [] }] };
        }
      } else if (path.endsWith("/campaigns")) {
        body = { data: [{ id: "111", name: "C1", status: "ACTIVE", effective_status: "ACTIVE" }], paging: {} };
      }
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
  }

  function mockDb(runId: string) {
    const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    type Chain = {
      eq: () => Chain;
      neq: () => Chain;
      maybeSingle: () => Promise<unknown>;
      then: (resolve: (v: unknown) => void) => void;
    };
    const chain = (result: unknown): Chain => ({
      eq: () => chain(result),
      neq: () => chain(result),
      maybeSingle: async () => result,
      then: (resolve: (v: unknown) => void) => {
        void Promise.resolve(result).then(resolve);
      },
    });
    const db = {
      from: (table: string) => {
        if (table === "meta_ads_sync_state") {
          return {
            select: () => chain({ data: { status: "running", claimed_by: runId }, error: null }),
            update: () => chain({ error: null }),
          };
        }
        if (table === "meta_ads_account_connections") {
          return {
            select: () => chain({ data: { status: "connected" }, error: null }),
            update: () => chain({ error: null }),
          };
        }
        throw new Error(`unexpected table ${table}`);
      },
      rpc: async (name: string, args: Record<string, unknown>) => {
        rpcCalls.push({ name, args });
        return { data: null, error: null };
      },
    };
    return { db: db as never, rpcCalls };
  }

  it("emits single-prefix, single-slash URLs for a canonical account ID", async () => {
    const captured: string[] = [];
    vi.stubGlobal("fetch", stubFetch(captured));
    try {
      const runId = "run-1";
      const { db, rpcCalls } = mockDb(runId);
      const out = await syncAdAccount({
        db, config, accountId: "acct-1", adAccountId: CANONICAL,
        token: "tok", currency: "INR", timezone: "Asia/Kolkata",
        runId, from: "2026-12-06", to: "2026-12-06",
      });
      expect(out.ok).toBe(true);
      expect(captured.length).toBeGreaterThan(0);
      const paths = captured.map((u) => new URL(u).pathname);
      // No doubled prefix or doubled slashes anywhere.
      for (const p of paths) {
        expect(p).not.toContain("act_act_");
        expect(p).not.toContain("//");
      }
      // Account-level daily grain.
      expect(paths.some((p) => p.endsWith(`/${CANONICAL}/insights`))).toBe(true);
      // Campaign metadata uses the documented edge (not /insights).
      expect(paths.some((p) => p.endsWith(`/${CANONICAL}/campaigns`))).toBe(true);
      // Per-campaign period grain.
      expect(paths.some((p) => p.endsWith("/111/insights"))).toBe(true);
      // Fenced publish + coverage note + backfill check ran.
      const byName = rpcCalls.map((r) => r.name);
      expect(byName).toContain("publish_meta_ads_cache");
      expect(byName).toContain("note_meta_ads_coverage");
      expect(byName).toContain("get_meta_ads_coverage");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("emits identical URLs for a numeric account ID", async () => {
    const captured: string[] = [];
    vi.stubGlobal("fetch", stubFetch(captured));
    try {
      const runId = "run-2";
      const { db } = mockDb(runId);
      const out = await syncAdAccount({
        db, config, accountId: "acct-1", adAccountId: NUMERIC,
        token: "tok", currency: "INR", timezone: "Asia/Kolkata",
        runId, from: "2026-12-06", to: "2026-12-06",
      });
      expect(out.ok).toBe(true);
      const paths = captured.map((u) => new URL(u).pathname);
      for (const p of paths) {
        expect(p).not.toContain("act_act_");
        expect(p).not.toContain("//");
      }
      expect(paths.some((p) => p.endsWith(`/${CANONICAL}/insights`))).toBe(true);
      expect(paths.some((p) => p.endsWith(`/${CANONICAL}/campaigns`))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fails closed on an invalid account ID without any Meta request", async () => {
    const captured: string[] = [];
    vi.stubGlobal("fetch", stubFetch(captured));
    try {
      const { db } = mockDb("run-3");
      const out = await syncAdAccount({
        db, config, accountId: "acct-1", adAccountId: "not-an-id",
        token: "tok", currency: null, timezone: "UTC",
        runId: "run-3", from: "2026-12-06", to: "2026-12-06",
      });
      expect(out.ok).toBe(false);
      expect(captured).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
