// Load My Forms — measured performance + safety contracts.
//
// The production incident: 144 forms processed strictly sequentially
// (1 Meta detail call + 3 DB round trips each) crossed the proxy timeout
// (504). These tests pin the fix: bounded concurrency (max 6), bulk DB
// writes, per-form failure isolation with partial-success reporting,
// settings preservation, and dedupe of overlapping syncs.

import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  accountId: "acct-1",
  forms: [] as Row[],
  pages: [{ account_id: "acct-1", page_id: "1029384756" }] as Row[],
  formCount: 0,
  detailDelayMs: 30,
  listDelayMs: 0,
  failFormIds: new Set<string>(),
  listCalls: 0,
  detailCalls: 0,
  inFlight: 0,
  maxInFlight: 0,
  lastDetailOpts: null as Record<string, unknown> | null,
}));

function matches(rows: Row[], filters: Array<[string, unknown]>) {
  return rows.filter((r) =>
    filters.every(([c, v]) => (Array.isArray(v) ? v.includes(r[c]) : r[c] === v)),
  );
}

function table(name: string): Row[] {
  if (name === "meta_lead_pages") return h.pages;
  if (name === "meta_lead_forms") return h.forms;
  return [];
}

function builder(tableName: string) {
  const filters: Array<[string, unknown]> = [];
  const matched = () => matches(table(tableName), filters);
  let pendingPatch: Row | null = null;
  const applyPending = () => {
    if (pendingPatch) {
      for (const r of matched()) Object.assign(r, pendingPatch);
      pendingPatch = null;
    }
  };
  const b: Record<string, unknown> = {
    select: () => b,
    eq: (col: string, val: unknown) => {
      filters.push([col, val]);
      return b;
    },
    in: (col: string, vals: unknown[]) => {
      filters.push([col, vals]);
      return b;
    },
    order: () => b,
    upsert: async (rows: Row[], opts?: { onConflict?: string }) => {
      const keys = String(opts?.onConflict ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const row of rows) {
        const existing =
          keys.length > 0
            ? table(tableName).find((r) => keys.every((k) => r[k] === row[k]))
            : undefined;
        if (existing) Object.assign(existing, row);
        else table(tableName).push({ questions: [], enabled: false, id: `row-${table(tableName).length + 1}`, ...row });
      }
      return { data: null, error: null };
    },
    update: (patch: Row) => {
      pendingPatch = patch;
      return b;
    },
    maybeSingle: async () => {
      applyPending();
      return { data: matched()[0] ?? null, error: null };
    },
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
      applyPending();
      return Promise.resolve({ data: matched(), error: null }).then(
        res as (v: unknown) => unknown,
        rej as ((e: unknown) => unknown) | undefined,
      );
    },
  };
  return b;
}

const db = { from: (t: string) => builder(t) } as unknown as SupabaseClient;

vi.mock("@/lib/auth/account", () => ({
  getCurrentAccount: async () => ({ supabase: db, accountId: h.accountId, userId: "u1" }),
  requireRole: async () => ({ supabase: db, accountId: h.accountId, userId: "u1" }),
  toErrorResponse: (err: unknown) =>
    Response.json({ error: err instanceof Error ? err.message : "error" }, { status: 500 }),
}));

vi.mock("@/lib/flows/admin-client", () => ({
  supabaseAdmin: () => db,
}));

vi.mock("@/lib/meta-lead-ads/config", () => ({
  metaLeadAdsConfig: () => ({
    appId: "1",
    appSecret: "s",
    webhookVerifyToken: "v",
    graphVersion: "v26.0",
  }),
}));

vi.mock("@/lib/meta-lead-ads/store", () => ({
  getPageToken: async () => "page-token",
  getUserToken: async () => "user-token",
}));

vi.mock("@/lib/meta-lead-ads/graph-client", () => ({
  listForms: async () => {
    h.listCalls += 1;
    if (h.listDelayMs > 0) await new Promise((r) => setTimeout(r, h.listDelayMs));
    return Array.from({ length: h.formCount }, (_, i) => ({
      id: `F${i}`,
      name: `Form ${i}`,
      status: "ACTIVE",
      locale: "en_US",
    }));
  },
  getForm: async (_c: unknown, _t: string, formId: string, opts?: Record<string, unknown>) => {
    h.detailCalls += 1;
    h.lastDetailOpts = (opts ?? null) as Record<string, unknown> | null;
    h.inFlight += 1;
    h.maxInFlight = Math.max(h.maxInFlight, h.inFlight);
    try {
      await new Promise((r) => setTimeout(r, h.detailDelayMs));
      if (h.failFormIds.has(formId)) throw new Error("meta down");
      return {
        id: formId,
        name: `Form ${formId.slice(1)}`,
        status: "ACTIVE",
        locale: "en_US",
        questions: [{ key: "service", label: "Which service?", type: "CUSTOM", options: [{ key: "k", value: "V" }] }],
      };
    } finally {
      h.inFlight -= 1;
    }
  },
}));

vi.mock("@/lib/meta-lead-ads/sync", () => ({
  getFormForImport: async () => null,
  importFormLeads: async () => ({ imported: 0, processed: 0, failed: 0, hasMore: false, error: null }),
}));

vi.mock("@/lib/meta-lead-ads/virtual-flow", () => ({
  ensureVirtualFlow: async () => "flow-1",
}));

vi.mock("@/lib/api/v1/contacts", () => ({
  resolveAuditUserId: async () => "u1",
}));

const { POST } = await import("./route");

function post() {
  return new Request("https://app.test/api/integrations/meta-lead-ads/forms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ page_id: "1029384756" }),
  });
}

beforeEach(() => {
  h.accountId = "acct-1";
  h.forms = [];
  h.pages = [{ account_id: "acct-1", page_id: "1029384756" }];
  h.formCount = 0;
  h.detailDelayMs = 30;
  h.listDelayMs = 0;
  h.failFormIds = new Set<string>();
  h.listCalls = 0;
  h.detailCalls = 0;
  h.inFlight = 0;
  h.maxInFlight = 0;
  h.lastDetailOpts = null;
});

describe("POST /forms — bounded-parallel bulk sync (measured)", () => {
  it.each([1, 50, 144, 300])("%i forms complete well under sequential time, concurrency <= 6", async (n) => {
    h.formCount = n;
    const t0 = Date.now();
    const res = await POST(post());
    const elapsed = Date.now() - t0;
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; forms: unknown[] };
    expect(json.ok).toBe(true);
    expect(json.forms).toHaveLength(n);
    expect(h.forms).toHaveLength(n);
    expect(h.detailCalls).toBe(n);
    // Every detail call carried the Load-My-Forms timeout bounds.
    expect(h.lastDetailOpts).toMatchObject({ timeoutMs: 15_000, maxAttempts: 2 });
    expect(h.maxInFlight).toBeLessThanOrEqual(6);
    if (n > 6) expect(h.maxInFlight).toBeGreaterThan(1);
    // Sequential would take n*30ms for details alone; parallel must be
    // comfortably below that (generous bound for shared CI runners).
    expect(elapsed).toBeLessThan(n * 30 * 0.6 + 1500);
  });

  it("preserves enabled state, cursor and prior questions on per-form failure; reports partial", async () => {
    h.formCount = 3;
    h.forms = [
      {
        id: "row-f0",
        account_id: "acct-1",
        page_id: "1029384756",
        form_id: "F0",
        form_name: "Old Name",
        questions: [{ key: "old", label: "Old?", type: "CUSTOM", options: [] }],
        enabled: true,
        import_cursor: "cursor-123",
        imported_count: 7,
      },
    ];
    h.failFormIds = new Set(["F0"]);
    const res = await POST(post());
    expect(res.status).toBe(207);
    const json = (await res.json()) as { ok: boolean; partial: boolean; failedFormIds: string[] };
    expect(json.ok).toBe(false);
    expect(json.partial).toBe(true);
    expect(json.failedFormIds).toEqual(["F0"]);
    const f0 = h.forms.find((f) => f.form_id === "F0");
    // Name refreshed, but settings + prior questions untouched.
    expect(f0?.form_name).toBe("Form 0");
    expect(f0?.enabled).toBe(true);
    expect(f0?.import_cursor).toBe("cursor-123");
    expect(f0?.imported_count).toBe(7);
    expect(f0?.questions).toEqual([{ key: "old", label: "Old?", type: "CUSTOM", options: [] }]);
    // Other forms synced fully.
    for (const id of ["F1", "F2"]) {
      const row = h.forms.find((f) => f.form_id === id);
      expect((row?.questions as Array<Record<string, unknown>>)?.[0]?.key).toBe("service");
      expect(row?.enabled).toBe(false);
    }
  });

  it("dedupes overlapping concurrent syncs for the same account+Page", async () => {
    h.formCount = 10;
    h.listDelayMs = 120;
    const [r1, r2] = await Promise.all([POST(post()), POST(post())]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    // One shared run: listForms fetched exactly once, no duplicate rows.
    expect(h.listCalls).toBe(1);
    expect(h.forms).toHaveLength(10);
    const ids = new Set(h.forms.map((f) => f.form_id));
    expect(ids.size).toBe(10);
  });
});
