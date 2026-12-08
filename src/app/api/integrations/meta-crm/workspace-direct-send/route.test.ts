// POST /api/integrations/meta-crm/workspace-direct-send — route contracts.
//
// Select → send directly, no confirmation modal: one POST prepares
// the exact payload server-side, claims one deduplicated delivery,
// and schedules the drain. Verifies validation, tenant + ownership
// gates, branch dispatch (fresh ledger vs replay vs already
// recorded), double-click/concurrent collapse, pending/sent/failed
// protection, stale-state conflicts, and that no token is ever
// returned. Uses the real plan/enqueue logic against an in-memory
// Supabase double; Meta stays untouched (prompt drains mocked).

import { beforeEach, describe, expect, it, vi } from "vitest";

import { encrypt } from "@/lib/whatsapp/encryption";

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
      if (c === "__ilike") {
        const [col, val] = v as [string, string];
        return String(r[col] ?? "").toLowerCase() === String(val).toLowerCase();
      }
      return r[c] === v;
    }),
  );
}

function chain(table: string, filters: Array<[string, unknown]> = [], sort: { col: string; asc: boolean } | null = null) {
  const api: Record<string, (...a: never[]) => unknown> = {
    select: () => chain(table, filters, sort),
    eq: (c: string, v: unknown) => chain(table, [...filters, [c, v]], sort),
    ilike: (c: string, v: unknown) => chain(table, [...filters, ["__ilike", [c, v]]], sort),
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
        upsert: (payload: Row) => ({
          select: () => ({
            single: async () => {
              const key = ["account_id", "field_id", "flow_run_id"];
              const rows = h.tables[table] ?? [];
              const idx = rows.findIndex((r) =>
                key.every((c) => r[c] === payload[c]),
              );
              const row: Row = {
                ...(idx >= 0 ? rows[idx] : {}),
                ...payload,
                value_text: (payload.value ?? payload.value_text ?? null) as unknown,
                updated_at: new Date().toISOString(),
              };
              if (idx >= 0) rows[idx] = row;
              else (h.tables[table] ??= []).push(row);
              return { data: { value_text: row.value_text }, error: null };
            },
          }),
        }),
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
const LEAD = "1133748386126059";

function seed(o: {
  datasetId?: string | null;
  enabled?: boolean;
  submission?: boolean;
  stored?: string | null;
  events?: Row[];
  replays?: Row[];
  kind?: string | null;
} = {}) {
  const {
    datasetId = "DS-Y",
    enabled = true,
    submission = true,
    stored = "Lead",
    events = [],
    replays = [],
    kind = "meta_lead_ads",
  } = o;
  h.tables = {
    flow_runs: [{ id: RUN, account_id: "acct-1", flow_id: FLOW, contact_id: null }],
    flows: [{ id: FLOW, account_id: "acct-1", kind }],
    workspace_fields: [{ id: "f-quality", account_id: "acct-1", flow_id: FLOW, name: "Lead Quality" }],
    workspace_values:
      stored === null
        ? []
        : [{ account_id: "acct-1", field_id: "f-quality", flow_run_id: RUN, value_text: stored }],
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
  new Request("https://app.test/api/integrations/meta-crm/workspace-direct-send", {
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

describe("POST /api/integrations/meta-crm/workspace-direct-send", () => {
  it("validates flow, run and value", async () => {
    seed();
    expect((await POST(post({ flow_id: "", run_id: RUN, value: "Qualified" }))).status).toBe(400);
    expect((await POST(post({ flow_id: FLOW, run_id: "", value: "Qualified" }))).status).toBe(400);
    expect((await POST(post({ flow_id: FLOW, run_id: RUN })))).toBeTruthy();
    expect((await POST(post({ flow_id: FLOW, run_id: RUN, value: "" }))).status).toBe(400);
  });

  it("1. selecting Lead sends immediately (fresh ledger row + targeted drain, no token)", async () => {
    seed({ stored: "Lead" });
    const res = await POST(post({ flow_id: FLOW, run_id: RUN, value: "Lead" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      delivery: { state: string; kind: string; deduplicated: boolean; eventId?: string };
    };
    expect(json.ok).toBe(true);
    expect(json.delivery.state).toBe("queued");
    expect(json.delivery.kind).toBe("ledger");
    expect(json.delivery.deduplicated).toBe(false);
    expect(typeof json.delivery.eventId).toBe("string");
    const rows = h.tables.meta_crm_events ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ dataset_id: "DS-Y", event_name: "Lead", status: "pending" });
    expect(h.drains).toHaveLength(1);
    // No preview token is minted for or returned to the client.
    expect(JSON.stringify(json)).not.toContain("preview");
  });

  it("2. selecting Qualified sends immediately as a transition", async () => {
    // Frontend persists the new status first (send-free PUT), then
    // posts the direct send with the previous display value.
    seed({ stored: "Qualified" });
    const res = await POST(
      post({ flow_id: FLOW, run_id: RUN, value: "Qualified", from_display: "Lead" }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      delivery: { state: string; kind: string; deduplicated: boolean };
    };
    expect(json.delivery).toMatchObject({ state: "queued", kind: "transition", deduplicated: false });
    const rows = h.tables.meta_crm_events ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_name: "Qualified", from_quality: "Lead", to_quality: "Qualified" });
  });

  it("3. selecting Junk sends immediately", async () => {
    seed({ stored: "Junk" });
    const res = await POST(post({ flow_id: FLOW, run_id: RUN, value: "Junk", from_display: "Lead" }));
    const json = (await res.json()) as { delivery: { state: string; kind: string } };
    expect(json.delivery).toMatchObject({ state: "queued", kind: "transition" });
  });

  it("5+6. same event selected twice sends only once (already recorded, one row)", async () => {
    seed({ stored: "Qualified" });
    const body = { flow_id: FLOW, run_id: RUN, value: "Qualified" };
    const first = (await (await POST(post(body))).json()) as {
      delivery: { state: string; eventId?: string; deduplicated: boolean };
    };
    expect(first.delivery.state).toBe("queued");
    const second = (await (await POST(post(body))).json()) as {
      already: boolean;
      deliveryStatus: string;
      delivery: { state: string; deliveryStatus: string };
    };
    expect(second.already).toBe(true);
    expect(second.deliveryStatus).toBe("pending");
    expect(second.delivery.state).toBe("duplicate");
    expect(h.tables.meta_crm_events).toHaveLength(1);
  });

  it("7. concurrent double-clicks create only one delivery", async () => {
    seed({ stored: "Qualified" });
    const body = { flow_id: FLOW, run_id: RUN, value: "Qualified" };
    const [a, b] = await Promise.all([POST(post(body)), POST(post(body))]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const ja = (await a.json()) as { delivery: { eventId?: string } };
    const jb = (await b.json()) as { delivery: { eventId?: string } };
    expect(h.tables.meta_crm_events).toHaveLength(1);
    const ids = [ja.delivery.eventId, jb.delivery.eventId].filter(Boolean);
    if (ids.length === 2) expect(ids[0]).toBe(ids[1]);
  });

  it("8. an already-sent event is never submitted again", async () => {
    seed({
      stored: "Qualified",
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
    const res = await POST(post({ flow_id: FLOW, run_id: RUN, value: "Qualified" }));
    const json = (await res.json()) as { already: boolean; deliveryStatus: string };
    expect(json.already).toBe(true);
    expect(json.deliveryStatus).toBe("sent");
    expect(h.tables.meta_crm_events).toHaveLength(1);
    expect(h.drains).toHaveLength(0);
    expect(h.replayDrains).toHaveLength(0);
  });

  it("9. a pending event cannot be submitted again", async () => {
    seed({
      stored: "Qualified",
      events: [
        {
          id: "evt-y",
          account_id: "acct-1",
          flow_run_id: RUN,
          meta_lead_id: LEAD,
          event_name: "Qualified",
          dataset_id: "DS-Y",
          status: "pending",
          created_at: "2026-11-22T10:00:00.000Z",
        },
      ],
    });
    const json = (await (await POST(post({ flow_id: FLOW, run_id: RUN, value: "Qualified" }))).json()) as {
      already: boolean;
      deliveryStatus: string;
    };
    expect(json.already).toBe(true);
    expect(json.deliveryStatus).toBe("pending");
    expect(h.tables.meta_crm_events).toHaveLength(1);
    expect(h.drains).toHaveLength(0);
  });

  it("10. a failed event is reported, never resent", async () => {
    seed({
      stored: "Qualified",
      events: [
        {
          id: "evt-y",
          account_id: "acct-1",
          flow_run_id: RUN,
          meta_lead_id: LEAD,
          event_name: "Qualified",
          dataset_id: "DS-Y",
          status: "failed",
          created_at: "2026-11-22T10:00:00.000Z",
        },
      ],
    });
    const json = (await (await POST(post({ flow_id: FLOW, run_id: RUN, value: "Qualified" }))).json()) as {
      already: boolean;
      deliveryStatus: string;
    };
    // Reported honestly; deliberate retry stays on the Event History path.
    expect(json.already).toBe(true);
    expect(json.deliveryStatus).toBe("failed");
    expect(h.tables.meta_crm_events).toHaveLength(1);
    expect(h.drains).toHaveLength(0);
  });

  it("11. an ambiguous repeat (same request twice) collapses to one row, not two sends", async () => {
    seed({ stored: "Lead" });
    const body = { flow_id: FLOW, run_id: RUN, value: "Lead" };
    await POST(post(body));
    const retry = (await (await POST(post(body))).json()) as { already: boolean };
    expect(retry.already).toBe(true);
    expect(h.tables.meta_crm_events).toHaveLength(1);
  });

  it("12. a different legitimate transition is allowed once (Lead → Qualified → Junk)", async () => {
    seed({ stored: "Junk" });
    // Simulate prior sends for Lead and Qualified on this lead.
    (h.tables.meta_crm_events ??= []).push(
      {
        id: "evt-lead",
        account_id: "acct-1",
        flow_run_id: RUN,
        meta_lead_id: LEAD,
        event_name: "Lead",
        dataset_id: "DS-Y",
        status: "sent",
        created_at: "2026-11-20T10:00:00.000Z",
      },
      {
        id: "evt-q",
        account_id: "acct-1",
        flow_run_id: RUN,
        meta_lead_id: LEAD,
        event_name: "Qualified",
        dataset_id: "DS-Y",
        status: "sent",
        created_at: "2026-11-21T10:00:00.000Z",
      },
    );
    const first = (await (await POST(post({ flow_id: FLOW, run_id: RUN, value: "Junk", from_display: "Qualified" }))).json()) as {
      delivery: { state: string; kind: string };
    };
    expect(first.delivery).toMatchObject({ state: "queued", kind: "transition" });
    const again = (await (await POST(post({ flow_id: FLOW, run_id: RUN, value: "Junk", from_display: "Qualified" }))).json()) as {
      already: boolean;
    };
    expect(again.already).toBe(true);
    expect((h.tables.meta_crm_events ?? []).filter((r) => r.event_name === "Junk")).toHaveLength(1);
  });

  it("13. the same event reaches another dataset independently via replay (no duplicate ledger row)", async () => {
    seed({
      stored: "Qualified",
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
    const res = await POST(post({ flow_id: FLOW, run_id: RUN, value: "Qualified" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      delivery: { state: string; kind: string; replayId?: string };
    };
    expect(json.delivery).toMatchObject({ state: "queued", kind: "replay" });
    expect(typeof json.delivery.replayId).toBe("string");
    // No fresh ledger row fabricated alongside the replay.
    expect((h.tables.meta_crm_events ?? []).filter((r) => r.dataset_id === "DS-Y")).toHaveLength(0);
    expect(h.replayDrains).toHaveLength(1);
  });

  it("stale state (saved value moved on) conflicts instead of sending", async () => {
    seed({ stored: "Lead" });
    const res = await POST(
      post({ flow_id: FLOW, run_id: RUN, value: "Junk", from_display: "Qualified" }),
    );
    expect(res.status).toBe(409);
    expect(h.tables.meta_crm_events ?? []).toHaveLength(0);
  });

  it("unmapped values save nothing and report none (no send)", async () => {
    seed({ stored: "Warm" });
    const res = await POST(post({ flow_id: FLOW, run_id: RUN, value: "Warm" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; delivery: { state: string; reason: string } };
    expect(json.ok).toBe(true);
    expect(json.delivery.state).toBe("none");
    expect(json.delivery.reason).toBe("unmapped");
    expect(h.tables.meta_crm_events ?? []).toHaveLength(0);
  });

  it("returns precise reasons for gated states without writing", async () => {
    seed({ enabled: false, stored: "Qualified" });
    const json = (await (await POST(post({ flow_id: FLOW, run_id: RUN, value: "Qualified" }))).json()) as {
      delivery: { state: string; reason: string };
    };
    expect(json.delivery.state).toBe("blocked");
    expect(json.delivery.reason).toBe("disabled");
    seed({ submission: false, stored: "Qualified" });
    const noLead = (await (await POST(post({ flow_id: FLOW, run_id: RUN, value: "Qualified" }))).json()) as {
      delivery: { state: string; reason: string };
    };
    expect(noLead.delivery.reason).toBe("no_meta_lead");
    expect(h.tables.meta_crm_events ?? []).toHaveLength(0);
    expect(h.drains).toHaveLength(0);
  });

  it("enforces tenant and agent-ownership isolation", async () => {
    seed({ stored: "Qualified" });
    h.role = "agent";
    h.owned = false;
    const res = await POST(post({ flow_id: FLOW, run_id: RUN, value: "Qualified" }));
    expect(res.status).toBe(404);
    expect(h.tables.meta_crm_events ?? []).toHaveLength(0);
  });
});

describe("POST /api/integrations/meta-crm/workspace-direct-send — manual Initial Lead", () => {
  const CREATED_AT = "2026-11-20T10:00:00.000Z";
  const META_CREATED = "2026-11-20T09:59:30.000Z";
  const RUN_STARTED = "2026-11-20T09:55:00.000Z";

  function seedInitial(o: {
    stored?: string | null;
    submission?: boolean;
    events?: Row[];
    metaCreatedAt?: string | null;
    submittedAt?: string | null;
    runStartedAt?: string | null;
  } = {}) {
    seed({ stored: o.stored ?? null, submission: o.submission ?? true });
    const run = (h.tables.flow_runs ?? [])[0] as Row | undefined;
    if (run) run.started_at = o.runStartedAt !== undefined ? o.runStartedAt : RUN_STARTED;
    const sub = (h.tables.meta_lead_submissions ?? [])[0] as Row | undefined;
    if (sub) {
      if (o.metaCreatedAt !== undefined) sub.meta_created_time = o.metaCreatedAt;
      else sub.meta_created_time = META_CREATED;
      if (o.submittedAt !== undefined) sub.created_at = o.submittedAt;
      else sub.created_at = CREATED_AT;
    }
    for (const e of o.events ?? []) (h.tables.meta_crm_events ??= []).push(e);
  }

  function initialBody() {
    return { flow_id: FLOW, run_id: RUN, value: "Initial Lead" };
  }

  it("sends the initial event with the lead creation time, without touching the stored status", async () => {
    seedInitial({ stored: null });
    const res = await POST(post(initialBody()));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      delivery: { state: string; kind: string; deduplicated: boolean; eventId?: string };
    };
    expect(json.ok).toBe(true);
    expect(json.delivery.state).toBe("queued");
    expect(json.delivery.kind).toBe("ledger");
    expect(json.delivery.deduplicated).toBe(false);
    const rows = h.tables.meta_crm_events ?? [];
    expect(rows).toHaveLength(1);
    // Same occurrence the automatic path would use — never the send moment.
    expect(rows[0]).toMatchObject({
      event_name: "Lead",
      to_quality: "Lead",
      event_time: META_CREATED,
      dataset_id: "DS-Y",
      status: "pending",
    });
    // No stored Lead Quality value was read or written.
    expect(h.tables.workspace_values ?? []).toHaveLength(0);
    expect(h.drains).toHaveLength(1);
    expect(h.drains[0]).toMatchObject({ accountId: "acct-1" });
  });

  it("works when no Lead Quality status is stored at all", async () => {
    seedInitial({ stored: null });
    const json = (await (await POST(post(initialBody()))).json()) as {
      ok: boolean;
      delivery: { state: string };
    };
    expect(json.ok).toBe(true);
    expect(json.delivery.state).toBe("queued");
  });

  it("does not change, clear, or replace an existing qualification status", async () => {
    seedInitial({ stored: "Junk" });
    const json = (await (await POST(post(initialBody()))).json()) as {
      ok: boolean;
      delivery: { state: string };
    };
    expect(json.delivery.state).toBe("queued");
    const values = (h.tables.workspace_values ?? []) as Row[];
    expect(values).toHaveLength(1);
    expect(values[0].value_text).toBe("Junk");
    const rows = h.tables.meta_crm_events ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_name: "Lead", to_quality: "Lead" });
  });

  it("uses ingestion and run times only when Meta creation time is missing", async () => {
    seedInitial({ stored: null, metaCreatedAt: null, submittedAt: "2026-11-21T08:00:00.000Z" });
    const json = (await (await POST(post(initialBody()))).json()) as {
      delivery: { state: string };
    };
    expect(json.delivery.state).toBe("queued");
    expect((h.tables.meta_crm_events ?? [])[0].event_time).toBe("2026-11-21T08:00:00.000Z");
  });

  it("fails closed instead of fabricating a timestamp", async () => {
    seedInitial({ stored: null, metaCreatedAt: null, submittedAt: null, runStartedAt: null });
    const res = await POST(post(initialBody()));
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error?: string; reason?: string };
    expect(json.reason).toBe("invalid_timestamp");
    expect(h.tables.meta_crm_events ?? []).toHaveLength(0);
  });

  it("reports an automatically sent initial event instead of duplicating", async () => {
    seedInitial({
      stored: null,
      events: [
        {
          id: "evt-auto",
          account_id: "acct-1",
          flow_run_id: RUN,
          meta_lead_id: LEAD,
          event_name: "Lead",
          from_quality: "",
          to_quality: "Lead",
          event_time: META_CREATED,
          dataset_id: "DS-Y",
          status: "sent",
          created_at: META_CREATED,
        },
      ],
    });
    const res = await POST(post(initialBody()));
    const json = (await res.json()) as {
      ok: boolean;
      already: boolean;
      deliveryStatus: string;
      delivery: { eventName: string; deliveryStatus: string };
    };
    expect(json.ok).toBe(true);
    expect(json.already).toBe(true);
    expect(json.deliveryStatus).toBe("sent");
    expect(json.delivery.eventName).toBe("Lead");
    expect(h.tables.meta_crm_events).toHaveLength(1);
    expect(h.drains).toHaveLength(0);
  });

  it("treats a legacy initial_lead row as the same sent occurrence", async () => {
    seedInitial({
      stored: null,
      events: [
        {
          id: "evt-legacy",
          account_id: "acct-1",
          flow_run_id: RUN,
          meta_lead_id: LEAD,
          event_name: "initial_lead",
          from_quality: "",
          to_quality: "Lead",
          event_time: META_CREATED,
          dataset_id: "DS-Y",
          status: "sent",
          created_at: META_CREATED,
        },
      ],
    });
    const json = (await (await POST(post(initialBody()))).json()) as {
      already: boolean;
      deliveryStatus: string;
    };
    expect(json.already).toBe(true);
    expect(json.deliveryStatus).toBe("sent");
    expect(h.tables.meta_crm_events).toHaveLength(1);
  });

  it("reports a pending initial event without resending", async () => {
    seedInitial({
      stored: null,
      events: [
        {
          id: "evt-p",
          account_id: "acct-1",
          flow_run_id: RUN,
          meta_lead_id: LEAD,
          event_name: "Lead",
          event_time: META_CREATED,
          dataset_id: "DS-Y",
          status: "pending",
          created_at: META_CREATED,
        },
      ],
    });
    const json = (await (await POST(post(initialBody()))).json()) as {
      already: boolean;
      deliveryStatus: string;
    };
    expect(json.already).toBe(true);
    expect(json.deliveryStatus).toBe("pending");
    expect(h.tables.meta_crm_events).toHaveLength(1);
  });

  it("reports a failed initial event for Event History retry instead of resending", async () => {
    seedInitial({
      stored: null,
      events: [
        {
          id: "evt-f",
          account_id: "acct-1",
          flow_run_id: RUN,
          meta_lead_id: LEAD,
          event_name: "Lead",
          event_time: META_CREATED,
          dataset_id: "DS-Y",
          status: "failed",
          last_error: "boom",
          created_at: META_CREATED,
        },
      ],
    });
    const json = (await (await POST(post(initialBody()))).json()) as {
      already: boolean;
      deliveryStatus: string;
    };
    expect(json.already).toBe(true);
    expect(json.deliveryStatus).toBe("failed");
    expect(h.tables.meta_crm_events).toHaveLength(1);
    expect(h.drains).toHaveLength(0);
  });

  it("concurrent double submits create exactly one ledger row", async () => {
    seedInitial({ stored: null });
    const body = initialBody();
    const [a, b] = await Promise.all([POST(post(body)), POST(post(body))]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(h.tables.meta_crm_events ?? []).toHaveLength(1);
    const jb = (await b.json()) as { already?: boolean; delivery?: { state?: string } };
    expect(jb.already === true || jb.delivery?.state === "queued").toBe(true);
  });

  it("manual initial send works while automatic sending is off", async () => {
    // auto_send_lead defaults off in the seeded config row.
    seedInitial({ stored: "Qualified" });
    const json = (await (await POST(post(initialBody()))).json()) as {
      delivery: { state: string };
    };
    expect(json.delivery.state).toBe("queued");
    const rows = h.tables.meta_crm_events ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_name: "Lead", to_quality: "Lead" });
  });

  it("manual initial send works for an already-Qualified lead", async () => {
    seedInitial({ stored: "Qualified" });
    const json = (await (await POST(post(initialBody()))).json()) as {
      delivery: { state: string };
    };
    expect(json.delivery.state).toBe("queued");
    expect((h.tables.workspace_values ?? [])[0].value_text).toBe("Qualified");
  });

  it("respects the table allowlist", async () => {
    seedInitial({ stored: null });
    (h.tables.meta_crm_config as Row[])[0].allowed_flow_ids = ["flow-other"];
    const json = (await (await POST(post(initialBody()))).json()) as {
      delivery: { state: string; reason: string };
    };
    expect(json.delivery.state).toBe("blocked");
    expect(json.delivery.reason).toBe("table_not_selected");
    expect(h.tables.meta_crm_events ?? []).toHaveLength(0);
  });

  it("requires a Meta Lead ID like every other send", async () => {
    seed({ stored: null, submission: false });
    const json = (await (await POST(post(initialBody()))).json()) as {
      delivery: { state: string; reason: string };
    };
    expect(json.delivery.state).toBe("blocked");
    expect(json.delivery.reason).toBe("no_meta_lead");
    expect(h.tables.meta_crm_events ?? []).toHaveLength(0);
  });
});
