// Sync worker backfill chaining + coverage note fencing (mocked DB + Meta).

import { describe, expect, it, vi } from "vitest";

import { syncAdAccount } from "@/lib/meta-ads-analytics/sync";

const config = { appId: "platform-app", appSecret: "platform-secret", graphVersion: "v26.0" };

function stubFetch() {
  return vi.fn(async (url: string) => {
    const u = new URL(url);
    const path = u.pathname;
    const params = u.searchParams;
    let body: unknown = { data: [] };
    if (path.endsWith("/insights")) {
      if (params.get("time_increment") === "1") {
        body = params.get("level") === "campaign"
          ? { data: [{ date_start: "2026-12-06", campaign_id: "1", campaign_name: "C1", spend: "10", impressions: "100", actions: [] }] }
          : { data: [{ date_start: "2026-12-06", spend: "10", impressions: "100", reach: "50", frequency: "2", clicks: "5", actions: [] }] };
      } else {
        body = { data: [{ spend: "10", impressions: "100", reach: "50", frequency: "2", clicks: "5", actions: [] }] };
      }
    } else if (path.endsWith("/campaigns")) {
      body = { data: [{ id: "1", name: "C1", status: "ACTIVE", effective_status: "ACTIVE" }], paging: {} };
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

interface MockDbOpts {
  state?: Record<string, unknown>;
  noteError?: string | null;
  coverage?: { covered: boolean; missing_from?: string | null; missing_to?: string | null } | null;
}

function mockDb(runId: string, opts: MockDbOpts = {}) {
  const updates: Array<{ table: string; payload: Record<string, unknown> }> = [];
  const rpcs: Array<{ name: string; args: Record<string, unknown> }> = [];
  const chain = (result: unknown): Record<string, unknown> => ({
    eq: () => chain(result),
    neq: () => chain(result),
    maybeSingle: async () => result,
    then: (res: (v: unknown) => void) => Promise.resolve(result).then(res as never),
  });
  const state = {
    status: "running",
    claimed_by: runId,
    attempts: 0,
    max_attempts: 8,
    backfill_target: "2026-09-13",
    ...(opts.state ?? {}),
  };
  const db = {
    from: (table: string) => {
      if (table === "meta_ads_sync_state") {
        return {
          select: () => chain({ data: state, error: null }),
          update: (payload: Record<string, unknown>) => {
            updates.push({ table, payload });
            return chain({ error: null });
          },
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
      rpcs.push({ name, args });
      if (name === "publish_meta_ads_cache") return { data: null, error: null };
      if (name === "note_meta_ads_coverage") {
        if (opts.noteError) return { data: null, error: { message: opts.noteError } };
        return { data: null, error: null };
      }
      if (name === "get_meta_ads_coverage") {
        const cov = opts.coverage ?? { covered: true };
        return { data: [cov], error: null };
      }
      throw new Error(`unexpected rpc ${name}`);
    },
  };
  return { db: db as never, updates, rpcs };
}

const BASE_ARGS = {
  db: null as never,
  config,
  accountId: "acct-1",
  adAccountId: "act_10001",
  token: "tok",
  currency: "INR",
  timezone: "Asia/Kolkata",
  runId: "run-1",
  from: "2026-12-06",
  to: "2026-12-06",
};

describe("sync backfill chaining", () => {
  it("records coverage and schedules hourly when history is complete", async () => {
    vi.stubGlobal("fetch", stubFetch());
    try {
      const { db, updates, rpcs } = mockDb("run-1", { coverage: { covered: true } });
      const out = await syncAdAccount({ ...BASE_ARGS, db });
      expect(out.ok).toBe(true);
      expect(rpcs.some((r) => r.name === "note_meta_ads_coverage")).toBe(true);
      const success = updates.find((u) => (u.payload as Record<string, unknown>).status === "succeeded");
      expect(success).toBeDefined();
      const p = success!.payload as Record<string, unknown>;
      expect(p.sync_from).toBeNull();
      expect(p.backfill_target).toBe("2026-09-13");
      expect(Date.parse(p.next_run_at as string)).toBeGreaterThan(Date.now() + 30 * 60_000);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("queues the missing span immediately when history has gaps", async () => {
    vi.stubGlobal("fetch", stubFetch());
    try {
      const { db, updates } = mockDb("run-1", {
        coverage: { covered: false, missing_from: "2026-09-13", missing_to: "2026-10-31" },
      });
      const out = await syncAdAccount({ ...BASE_ARGS, db });
      expect(out.ok).toBe(true);
      const success = updates.find((u) => (u.payload as Record<string, unknown>).status === "succeeded");
      const p = success!.payload as Record<string, unknown>;
      expect(p.sync_from).toBe("2026-09-13");
      expect(p.sync_to).toBe("2026-10-31");
      expect(Date.parse(p.next_run_at as string)).toBeLessThanOrEqual(Date.now() + 60_000);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fails closed (no success) when the coverage note rejects a stale claim", async () => {
    vi.stubGlobal("fetch", stubFetch());
    try {
      const { db, updates } = mockDb("run-1", { noteError: "stale worker: claim lost" });
      const out = await syncAdAccount({ ...BASE_ARGS, db });
      expect(out.ok).toBe(false);
      expect(updates.some((u) => (u.payload as Record<string, unknown>).status === "succeeded")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
