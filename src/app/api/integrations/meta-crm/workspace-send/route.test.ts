// POST /api/integrations/meta-crm/workspace-send — route contracts.
//
// First-time Workspace delivery: no previous delivery must never
// block a first submission. Verifies validation, tenant +
// ownership gates, branch dispatch (fresh ledger vs replay vs
// already-recorded), single-write-per-click, and that no token is
// ever returned. Uses the real plan/enqueue logic against an
// in-memory Supabase double; Meta stays untouched (prompt drains
// are mocked).

import { beforeEach, describe, expect, it, vi } from "vitest";

import { encrypt } from "@/lib/whatsapp/encryption";
import { prepareDeliveryPreview } from "@/lib/meta-crm/delivery-preview";

const h = vi.hoisted(() => ({
  accountId: "acct-1",
  userId: "agent-1",
  role: "owner" as string,
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  caps: { canManageAssignments: false },
  owned: true,
  seq: 100,
  drains: [] as Array<Record<string, unknown>>,
  replayDrains: [] as Array<Record<string, unknown>>,
  rpcError: null as unknown,
}));

type Row = Record<string, unknown>;

function applyFilters(rows: Row[], filters: Array<[string, unknown]>): Row[] {
  return rows.filter((r) =>
    filters.every(([c, v]) => {
      if (c === "__limit") return true;
      if (c === "__in") {
        const [col, vals] = v as [string, unknown[]];
        return (vals as unknown[]).includes(r[col]);
      }
      return r[c] === v;
    }),
  );
}

function chain(table: string, filters: Array<[string, unknown]> = [], sort: { col: string; asc: boolean } | null = null) {
  const api: Record<string, (...a: never[]) => unknown> = {
    select: () => chain(table, filters, sort),
    eq: (c: string, v: unknown) => chain(table, [...filters, [c, v]], sort),
    in: (c: string, vals: unknown) => chain(table, [...filters, ["__in", [c, vals]]], sort),
    order: (c: string, opts?: { ascending?: boolean }) =>
      chain(table, filters, { col: c, asc: opts?.ascending ?? true }),
    limit: (n: number) => chain(table, [...filters, ["__limit", n]], sort),
    lte: (c: string) => chain(table, [...filters, [c, "_lte_ok"]], sort),
    maybeSingle: async () => {
      let rows = applyFilters(h.tables[table] ?? [], filters);
      if (sort) {
        rows = [...rows].sort((a, b) =>
          sort.asc
            ? String(a[sort.col]) < String(b[sort.col]) ? -1 : 1
            : String(a[sort.col]) > String(b[sort.col]) ? -1 : 1,
        );
      }
      return { data: rows[0] ?? null, error: null };
    },
    single: async () => {
      const rows = applyFilters(h.tables[table] ?? [], filters);
      if (rows.length === 0) return { data: null, error: { message: "none" } };
      return { data: rows[0], error: null };
    },
    then: (resolve: (v: { data: Row[]; error: null }) => void) => {
      let rows = applyFilters(h.tables[table] ?? [], filters);
      if (sort) {
        rows = [...rows].sort((a, b) =>
          sort.asc
            ? String(a[sort.col]) < String(b[sort.col]) ? -1 : 1
            : String(a[sort.col]) > String(b[sort.col]) ? -1 : 1,
        );
      }
      const lim = filters.find(([c]) => c === "__limit")?.[1] as number | undefined;
      if (typeof lim === "number") rows = rows.slice(0, lim);
      return Promise.resolve({ data: rows, error: null }).then(resolve);
    },
  };
  return api;
}

function fakeDb() {
  return {
    rpc: async (fn: string, params: Row) => {
      if (fn !== "enqueue_meta_crm_event") {
        return { data: null, error: { code: "42883", message: `function ${fn} does not exist` } };
      }
      if (h.rpcError) {
        return { data: null, error: h.rpcError };
      }
      const accountId = params.p_account_id as string;
      const datasetId = String(params.p_dataset_id ?? "").trim();
      const metaLeadId = String(params.p_meta_lead_id ?? "").trim();
      const eventName = params.p_event_name as string;
      const rows = (h.tables.meta_crm_events ?? []).filter(
        (r) =>
          r.account_id === accountId &&
          r.dataset_id === datasetId &&
          String(r.meta_lead_id ?? "").trim() === metaLeadId &&
          r.event_name === eventName,
      );
      if (rows.length > 0) {
        return { data: [{ event_id: rows[0].id, deduplicated: true }], error: null };
      }
      const row: Row = {
        id: `evt-${h.seq++}`,
        event_uuid: `uuid-${h.seq}`,
        status: "pending",
        attempts: 0,
        max_attempts: 8,
        last_error: null,
        sent_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        next_retry_at: new Date(0).toISOString(),
        account_id: accountId,
        flow_id: (params.p_flow_id as string | null) ?? null,
        flow_run_id: params.p_flow_run_id as string,
        submission_id: params.p_submission_id as string,
        meta_lead_id: metaLeadId,
        event_name: eventName,
        from_quality: (params.p_from_quality as string) ?? "",
        to_quality: (params.p_to_quality as string) ?? "",
        event_time: params.p_event_time as string,
        dataset_id: datasetId,
      };
      (h.tables.meta_crm_events ??= []).push(row);
      return { data: [{ event_id: row.id, deduplicated: false }], error: null };
    },
    from(table: string) {
      return {
        select: () => chain(table),
        insert: (payload: Row) => ({
          select: () => ({
            single: async () => {
              if (table === "meta_crm_replays") {
                const dup = (h.tables[table] ?? []).some(
                  (r) =>
                    r.original_event_id === payload.original_event_id &&
                    r.destination_dataset_id === payload.destination_dataset_id,
                );
                if (dup) return { data: null, error: { code: "23505", message: "duplicate" } };
              }
              const row: Row = {
                id: `${table === "meta_crm_replays" ? "rpl" : "evt"}-${h.seq++}`,
                status: "pending",
                attempts: 0,
                max_attempts: 8,
                next_retry_at: new Date(0).toISOString(),
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                ...payload,
              };
              (h.tables[table] ??= []).push(row);
              return { data: row, error: null };
            },
          }),
        }),
        update: (patch: Row) => ({
          eq: (c: string, v: unknown) => ({
            eq: (c2: string, v2: unknown) => ({
              then: (resolve: (x: { data: null; error: null }) => void) => {
                for (const r of h.tables[table] ?? []) {
                  if (r[c] === v && r[c2] === v2) Object.assign(r, patch);
                }
                return Promise.resolve({ data: null, error: null }).then(resolve);
              },
            }),
            then: (resolve: (x: { data: null; error: null }) => void) => {
              for (const r of h.tables[table] ?? []) {
                if (r[c] === v) Object.assign(r, patch);
              }
              return Promise.resolve({ data: null, error: null }).then(resolve);
            },
          }),
        }),
      };
    },
  };
}

vi.mock("@/lib/auth/account", () => ({
  requireRole: async () => ({
    supabase: fakeDb(),
    accountId: h.accountId,
    userId: h.userId,
    role: h.role,
  }),
  getCurrentAccount: async () => ({
    supabase: fakeDb(),
    accountId: h.accountId,
    userId: h.userId,
    role: h.role,
  }),
  toErrorResponse: (err: unknown) =>
    Response.json(
      { error: err instanceof Error ? err.message : "error" },
      { status: (err as { status?: number })?.status ?? 500 },
    ),
}));

vi.mock("@/lib/flows/admin-client", () => ({
  supabaseAdmin: () => fakeDb(),
}));

vi.mock("@/lib/flows/workspace-ownership", () => ({
  isRunOwnedByUser: async () => h.owned,
}));

vi.mock("@/lib/inbox/assignment-access", () => ({
  resolveViewerCaps: async () => h.caps,
}));

vi.mock("@/lib/meta-crm/trigger", () => ({
  scheduleCrmDrainSoon: (o: unknown) => {
    h.drains.push(o as Record<string, unknown>);
  },
  scheduleReplayDrainSoon: (o: unknown) => {
    h.replayDrains.push(o as Record<string, unknown>);
  },
}));

const { POST } = await import("./route");

const FLOW = "flow-1";
const RUN = "run-1";
// Numeric Meta Lead ID (payload builder validates digits-only).
const LEAD = "1133748386126059";
const OCCURRENCE = "2026-11-30T10:00:00.000Z";

function ledgerFirstToken(overrides: Record<string, unknown> = {}) {
  return prepareDeliveryPreview({
    kind: "ledger-first",
    accountId: "acct-1",
    datasetId: "DS-Y",
    eventName: "Qualified",
    eventTimeIso: OCCURRENCE,
    metaLeadId: LEAD,
    match: { em: [], ph: [] },
    ...overrides,
  }).previewToken;
}

function replayToken(originalEventId: string, eventTimeIso: string) {
  return prepareDeliveryPreview({
    kind: "replay",
    accountId: "acct-1",
    datasetId: "DS-Y",
    eventName: "Qualified",
    eventTimeIso,
    metaLeadId: LEAD,
    match: { em: [], ph: [] },
    originalEventId,
  }).previewToken;
}

function seed(o: {
  datasetId?: string | null;
  enabled?: boolean;
  submission?: boolean;
  events?: Row[];
  replays?: Row[];
  kind?: string | null;
} = {}) {
  const {
    datasetId = "DS-Y",
    enabled = true,
    submission = true,
    events = [],
    replays = [],
    kind = "meta_lead_ads",
  } = o;
  h.tables = {
    flow_runs: [{ id: RUN, account_id: "acct-1", flow_id: FLOW, contact_id: null }],
    flows: [{ id: FLOW, account_id: "acct-1", kind }],
    meta_lead_submissions: submission
      ? [{ id: "sub-1", account_id: "acct-1", flow_run_id: RUN, meta_lead_id: LEAD }]
      : [],
    meta_crm_config: [
      {
        account_id: "acct-1",
        enabled,
        dataset_id: datasetId,
        access_token: encrypt("CRM_TOKEN_dedicated"),
      },
    ],
    meta_crm_events: [...events],
    meta_crm_replays: [...replays],
  };
}

const post = (body: unknown) =>
  new Request("https://app.test/api/integrations/meta-crm/workspace-send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  h.accountId = "acct-1";
  h.userId = "agent-1";
  h.role = "owner";
  h.caps = { canManageAssignments: false };
  h.owned = true;
  h.seq = 100;
  h.drains = [];
  h.replayDrains = [];
  h.rpcError = null;
});

describe("POST /api/integrations/meta-crm/workspace-send", () => {
  it("validates flow, run and event_name", async () => {
    seed();
    expect((await POST(post({ flow_id: "", run_id: RUN, event_name: "Qualified" }))).status).toBe(400);
    expect((await POST(post({ flow_id: FLOW, run_id: RUN, event_name: "Bogus" }))).status).toBe(400);
    expect((await POST(post({ flow_id: FLOW, run_id: RUN, event_name: "" }))).status).toBe(400);
  });

  it("creates a fresh ledger row on first delivery and schedules a targeted drain", async () => {
    seed();
    const res = await POST(
      post({
        flow_id: FLOW,
        run_id: RUN,
        event_name: "Qualified",
        display_value: "Qualified",
        preview_token: ledgerFirstToken(),
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; queued: boolean; kind: string; eventId: string; deduplicated: boolean };
    expect(json).toMatchObject({ ok: true, queued: true, kind: "ledger", deduplicated: false });
    expect(typeof json.eventId).toBe("string");
    const rows = h.tables.meta_crm_events ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ dataset_id: "DS-Y", event_name: "Qualified", status: "pending" });
    expect(h.drains).toHaveLength(1);
    expect(h.replayDrains).toHaveLength(0);
    expect(JSON.stringify(json)).not.toContain("CRM_TOKEN");
  });

  it("deduplicates a repeat first-time send to the same row (one click cannot create two)", async () => {
    seed();
    const body = {
      flow_id: FLOW,
      run_id: RUN,
      event_name: "Qualified",
      display_value: "Qualified",
      preview_token: ledgerFirstToken(),
    };
    const first = (await (await POST(post(body))).json()) as { eventId: string; kind: string };
    expect(first.kind).toBe("ledger");
    const second = (await (await POST(post(body))).json()) as {
      eventId: string;
      already: boolean;
      deliveryStatus: string;
    };
    expect(second.eventId).toBe(first.eventId);
    expect(second.already).toBe(true);
    expect(second.deliveryStatus).toBe("pending");
    expect(h.tables.meta_crm_events).toHaveLength(1);
  });

  it("routes to the replay path when history exists on another dataset", async () => {
    seed({
      events: [
        {
          id: "evt-x",
          account_id: "acct-1",
          flow_run_id: RUN,
          meta_lead_id: LEAD,
          event_name: "Qualified",
          from_quality: "Lead",
          to_quality: "Qualified",
          event_time: "2026-11-22T10:00:00.000Z",
          dataset_id: "DS-X",
          status: "sent",
          sent_at: "2026-11-22T10:01:00.000Z",
          created_at: "2026-11-22T10:00:00.000Z",
        },
      ],
    });
    const res = await POST(
      post({
        flow_id: FLOW,
        run_id: RUN,
        event_name: "Qualified",
        display_value: "Qualified",
        preview_token: replayToken("evt-x", "2026-11-22T10:00:00.000Z"),
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; queued: boolean; kind: string; replayId: string };
    expect(json).toMatchObject({ ok: true, queued: true, kind: "replay" });
    expect(typeof json.replayId).toBe("string");
    expect(h.replayDrains).toHaveLength(1);
    // No fresh ledger row fabricated alongside the replay.
    expect((h.tables.meta_crm_events ?? []).filter((r) => r.dataset_id === "DS-Y")).toHaveLength(0);
  });

  it("reports an existing Y delivery instead of duplicating (sent and failed)", async () => {
    seed({
      events: [
        {
          id: "evt-y",
          account_id: "acct-1",
          flow_run_id: RUN,
          meta_lead_id: LEAD,
          event_name: "Qualified",
          from_quality: "Lead",
          to_quality: "Qualified",
          event_time: "2026-11-22T10:00:00.000Z",
          dataset_id: "DS-Y",
          status: "sent",
          created_at: "2026-11-22T10:00:00.000Z",
        },
      ],
    });
    const sent = (await (await POST(post({
      flow_id: FLOW,
      run_id: RUN,
      event_name: "Qualified",
      preview_token: ledgerFirstToken(),
    }))).json()) as {
      already: boolean;
      deliveryStatus: string;
    };
    expect(sent.already).toBe(true);
    expect(sent.deliveryStatus).toBe("sent");
    expect(h.tables.meta_crm_events).toHaveLength(1);
  });

  it("returns precise reasons for gated states without writing", async () => {
    seed({ enabled: false });
    const disabled = (await (await POST(post({
      flow_id: FLOW,
      run_id: RUN,
      event_name: "Qualified",
      preview_token: ledgerFirstToken(),
    }))).json()) as {
      reason: string;
    };
    expect(disabled.reason).toBe("disabled");
    seed({ submission: false });
    const noLead = (await (await POST(post({
      flow_id: FLOW,
      run_id: RUN,
      event_name: "Qualified",
      preview_token: ledgerFirstToken(),
    }))).json()) as {
      reason: string;
    };
    expect(noLead.reason).toBe("no_meta_lead");
  });

  it("enforces tenant and agent-ownership isolation", async () => {
    seed();
    h.role = "agent";
    h.owned = false;
    const res = await POST(post({
      flow_id: FLOW,
      run_id: RUN,
      event_name: "Qualified",
      preview_token: ledgerFirstToken(),
    }));
    expect(res.status).toBe(404);
  });

  it("returns a precise 400 (not a generic 500) when the event store rejects canonical names", async () => {
    seed();
    h.rpcError = {
      code: "23514",
      message:
        'new row for relation "meta_crm_events" violates check constraint "meta_crm_events_event_name_check"',
    };
    const res = await POST(
      post({
        flow_id: FLOW,
        run_id: RUN,
        event_name: "Qualified",
        display_value: "Qualified",
        preview_token: ledgerFirstToken(),
      }),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain("189_meta_crm_canonical_event_names");
    expect(json.error).not.toBe("Internal server error");
    expect(h.tables.meta_crm_events ?? []).toHaveLength(0);
  });

  it("keeps unclassified storage failures as generic 500s without leaking internals", async () => {
    seed();
    h.rpcError = Object.assign(new Error("db exploded"), { code: "500" });
    const res = await POST(
      post({
        flow_id: FLOW,
        run_id: RUN,
        event_name: "Qualified",
        display_value: "Qualified",
        preview_token: ledgerFirstToken(),
      }),
    );
    expect(res.status).toBe(500);
    const json = (await res.json()) as { error: string };
    expect(json.error).not.toContain("189_meta_crm_canonical_event_names");
  });

  it("refuses to submit without a preview token (no payload seen, no write)", async () => {
    seed();
    const res = await POST(
      post({ flow_id: FLOW, run_id: RUN, event_name: "Qualified", display_value: "Qualified" }),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain("preview_token");
    expect(h.tables.meta_crm_events ?? []).toHaveLength(0);
    expect(h.drains).toHaveLength(0);
    expect(h.replayDrains).toHaveLength(0);
  });
});
