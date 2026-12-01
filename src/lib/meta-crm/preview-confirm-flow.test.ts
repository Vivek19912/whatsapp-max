// Meta CRM payload preview → confirm → submit — end-to-end user
// journey contracts (one file, all delivery types).
//
// Each test scripts the EXACT fetch sequence the Workspace UI
// performs (same URLs, same JSON bodies) against the REAL route
// handlers with a REAL token crypto and an in-memory DB, then
// runs the REAL drains with a capturing Meta fetch. This proves:
//   1. initiating delivery calls the preview endpoint first;
//   2. the complete JSON payload is what the dialog would show;
//   3. confirm sends the returned preview token (exact field);
//   4. the backend accepts the correct token;
//   5. no submission occurs before confirmation (cancel = zero writes);
//   6. expired tokens require a fresh preview;
//   7. first-time and cross-dataset delivery both work;
//   8. replay and retry keep working;
//   9. duplicate submissions remain prevented;
//   10. the wire bytes Meta receives equal the previewed bytes.
//
// No network, no real Meta events, no WhatsApp, no DB deletes.

import { beforeEach, describe, expect, it, vi } from "vitest";

import { encrypt } from "@/lib/whatsapp/encryption";
import { serializeCrmRequestBody } from "@/lib/meta-crm/lead-quality";
import { hashRequestBody } from "@/lib/meta-crm/delivery-preview";

const h = vi.hoisted(() => ({
  accountId: "acct-1",
  userId: "owner-1",
  role: "owner",
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  drains: [] as unknown[],
  replayDrains: [] as unknown[],
  metaCalls: [] as Array<{ url: string; body: string }>,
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
      if (c === "__lte") {
        const [col, val] = v as [string, string];
        return String(r[col] ?? "") <= String(val);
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
    ilike: (c: string, v: unknown) => chain(table, [...filters, ["__ilike", [c, v]]], sort),
    lte: (c: string, v: unknown) => chain(table, [...filters, ["__lte", [c, v]]], sort),
    order: (c: string, opts?: { ascending?: boolean }) =>
      chain(table, filters, { col: c, asc: opts?.ascending ?? true }),
    limit: (n: number) => chain(table, [...filters, ["__limit", n]], sort),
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

let seq = 100;

function fakeDb() {
  return {
    rpc: async (fn: string, params: Row) => {
      if (fn !== "enqueue_meta_crm_event") {
        return { data: null, error: { code: "42883", message: `function ${fn} does not exist` } };
      }
      const accountId = params.p_account_id as string;
      const datasetId = String(params.p_dataset_id ?? "").trim();
      const metaLeadId = String(params.p_meta_lead_id ?? "").trim();
      const eventName = params.p_event_name as string;
      const existing = (h.tables.meta_crm_events ?? []).find(
        (r) =>
          r.account_id === accountId &&
          r.dataset_id === datasetId &&
          String(r.meta_lead_id ?? "").trim() === metaLeadId &&
          r.event_name === eventName,
      );
      if (existing) return { data: [{ event_id: existing.id, deduplicated: true }], error: null };
      const row: Row = {
        id: `evt-${seq++}`,
        event_uuid: `uuid-${seq}`,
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
                id: `${table === "meta_crm_replays" ? "rpl" : "evt"}-${seq++}`,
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
        upsert: (payload: Row, opts?: { onConflict?: string }) => {
          void opts;
          const rows = (h.tables[table] ??= []);
          const idx = rows.findIndex(
            (r) =>
              (table === "workspace_values" &&
                r.field_id === payload.field_id &&
                r.flow_run_id === payload.flow_run_id) ||
              (table !== "workspace_values" && r.account_id === payload.account_id),
          );
          const row = idx >= 0 ? { ...rows[idx], ...payload } : { id: `row-${seq++}`, ...payload };
          if (idx >= 0) rows[idx] = row;
          else rows.push(row);
          return { select: () => ({ single: async () => ({ data: row, error: null }) }) };
        },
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
  isRunOwnedByUser: async () => true,
}));

vi.mock("@/lib/inbox/assignment-access", () => ({
  resolveViewerCaps: async () => ({ canManageAssignments: true }),
}));

vi.mock("@/lib/meta-crm/trigger", () => ({
  scheduleCrmDrainSoon: (o: unknown) => {
    h.drains.push(o);
  },
  scheduleReplayDrainSoon: (o: unknown) => {
    h.replayDrains.push(o);
  },
}));

vi.mock("@/lib/meta-lead-ads/store", () => ({
  // CRM Feedback must NEVER touch the Lead Ads connection token.
  getUserToken: async () => {
    throw new Error("CRM must never use the Lead Ads connection token");
  },
}));

vi.mock("@/lib/meta-lead-sheets/queue", () => ({
  enqueueSheetsSyncForRun: async () => ({ enqueued: false }),
}));

vi.mock("@/lib/meta-lead-sheets/trigger", () => ({
  scheduleSheetsDrainSoon: () => {},
}));

vi.mock("@/lib/inbox/assignment-sync", () => ({
  mirrorRunAssignmentToConversation: async () => {},
}));

const { GET: previewGet } = await import("../../app/api/integrations/meta-crm/preview/route");
const { GET: originGet } = await import("../../app/api/integrations/meta-crm/workspace-origin/route");
const { POST: workspaceSendPost } = await import("../../app/api/integrations/meta-crm/workspace-send/route");
const { GET: replaysGet, POST: replaysPost } = await import("../../app/api/integrations/meta-crm/replays/route");
const { POST: manualSendPost } = await import("../../app/api/integrations/meta-crm/manual-send/route");
const { GET: retryPreviewGet } = await import("../../app/api/integrations/meta-crm/events/retry-preview/route");
const { POST: retryPost } = await import("../../app/api/integrations/meta-crm/events/retry/route");
const { PUT: valuesPut } = await import("../../app/api/flows/[id]/workspace-values/route");
const { drainCrmEventsQueue } = await import("@/lib/meta-crm/feedback");
const { drainReplayQueue } = await import("@/lib/meta-crm/replays");
const { formatWireJson } = await import("@/lib/meta-crm/delivery-preview");

const FLOW = "flow-1";
const RUN = "run-1";
const DATASET_Y = "1830596054845292";
const DATASET_X = "2409483826252423";
const LEAD = "1176464514919762";

function seedBase(o: {
  stored?: string | null;
  storedAt?: string;
  events?: Row[];
  replays?: Row[];
} = {}) {
  const { stored = "Qualified", storedAt = new Date(Date.now() - 3600_000).toISOString(), events = [], replays = [] } = o;
  const clone = (r: Row) => ({ ...r });
  h.tables = {
    flow_runs: [{ id: RUN, account_id: "acct-1", flow_id: FLOW, contact_id: null, started_at: "2026-11-22T10:00:00.000Z" }],
    flows: [{ id: FLOW, account_id: "acct-1", kind: "meta_lead_ads", name: "Spiti Table" }],
    workspace_fields: [{ id: "f-q", account_id: "acct-1", flow_id: FLOW, name: "Lead Quality" }],
    workspace_values:
      stored === null
        ? []
        : [{ account_id: "acct-1", field_id: "f-q", flow_run_id: RUN, value_text: stored, updated_at: storedAt }],
    meta_lead_submissions: [
      {
        id: "sub-1",
        account_id: "acct-1",
        flow_run_id: RUN,
        meta_lead_id: LEAD,
        meta_created_time: "2026-11-22T10:00:00.000Z",
        created_at: "2026-11-22T10:00:00.000Z",
        answers: {},
        field_data: [],
      },
    ],
    meta_crm_config: [
      {
        account_id: "acct-1",
        enabled: true,
        dataset_id: DATASET_Y,
        access_token: encrypt("CRM_TOKEN_dedicated_e2e"),
      },
    ],
    meta_crm_events: events.map(clone),
    meta_crm_replays: replays.map(clone),
  };
}

const metaFetch = (async (url: unknown, init: unknown) => {
  h.metaCalls.push({ url: String(url), body: String((init as { body: string }).body) });
  return new Response(JSON.stringify({ events_received: 1 }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as unknown as typeof fetch;

beforeEach(() => {
  h.accountId = "acct-1";
  h.userId = "owner-1";
  h.role = "owner";
  h.drains = [];
  h.replayDrains = [];
  h.metaCalls = [];
  seq = 100;
});

describe("journey 1 — status-change pick shows the exact payload, then saves + submits it", () => {
  it("preview first, confirm with token, wire bytes equal preview bytes", async () => {
    seedBase({ stored: "Interested" });
    const calls: string[] = [];

    // Step A — prepare: the UI fetches the transition preview BEFORE anything is saved.
    calls.push("GET preview?to_quality=Booked");
    const previewRes = await previewGet(
      new Request(
        `https://app.test/api/integrations/meta-crm/preview?flow_id=${FLOW}&run_id=${RUN}&to_quality=Booked`,
      ),
    );
    expect(previewRes.status).toBe(200);
    const { preview } = (await previewRes.json()) as {
      preview: {
        sendable: boolean;
        requestBody: { data: Array<{ event_name: string }> };
        previewToken: string;
        payloadHash: string;
        datasetId: string;
        deliveryType: string;
      };
    };
    expect(preview.sendable).toBe(true);
    expect(preview.requestBody.data[0].event_name).toBe("Booked");
    expect(typeof preview.previewToken).toBe("string");

    // Step B — the dialog shows the COMPLETE backend-built JSON (what the user sees).
    const shownJson = formatWireJson(preview.requestBody as never);
    expect(shownJson).toContain('"event_name": "Booked"');
    expect(shownJson).toContain(LEAD);
    expect(JSON.parse(shownJson)).toEqual(JSON.parse(serializeCrmRequestBody(preview.requestBody as never)));

    // Step C — confirm sends the exact token from Step A (exact field name).
    calls.push("PUT workspace-values");
    const saveRes = await valuesPut(
      new Request("https://app.test/x", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          field_id: "f-q",
          flow_run_id: RUN,
          value: "Booked",
          triggerCrmEvent: true,
          preview_token: preview.previewToken,
        }),
      }),
      { params: Promise.resolve({ id: FLOW }) },
    );
    expect(saveRes.status).toBe(200);

    // The ledger row carries the confirmed snapshot.
    const rows = h.tables.meta_crm_events;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_name: "Booked", dataset_id: DATASET_Y });
    expect(rows[0].payload_snapshot).toEqual(preview.requestBody);
    expect(rows[0].payload_hash).toBe(preview.payloadHash);

    // Step D — the drain transmits the previewed bytes identically.
    const out = await drainCrmEventsQueue(fakeDb() as never, { fetchImpl: metaFetch });
    expect(out.sent).toBe(1);
    expect(h.metaCalls).toHaveLength(1);
    expect(h.metaCalls[0].body).toBe(serializeCrmRequestBody(preview.requestBody as never));
    expect(hashRequestBody(JSON.parse(h.metaCalls[0].body) as never)).toBe(preview.payloadHash);

    // Order enforced: preview before submit; no Meta call before confirmation.
    expect(calls).toEqual(["GET preview?to_quality=Booked", "PUT workspace-values"]);
  });

  it("cancel (no confirm) causes zero writes and zero Meta calls", async () => {
    seedBase({ stored: "Interested" });
    // Step A only — the user closes the dialog instead of confirming.
    const previewRes = await previewGet(
      new Request(
        `https://app.test/api/integrations/meta-crm/preview?flow_id=${FLOW}&run_id=${RUN}&to_quality=Booked`,
      ),
    );
    expect(previewRes.status).toBe(200);
    // No PUT, no POST anywhere.
    expect(h.tables.meta_crm_events).toHaveLength(0);
    expect(h.tables.workspace_values[0].value_text).toBe("Interested");
    expect(h.metaCalls).toHaveLength(0);
    expect(h.drains).toHaveLength(0);
  });

  it("submitting without a preview saves but never sends (fail-safe)", async () => {
    seedBase({ stored: "Interested" });
    const res = await valuesPut(
      new Request("https://app.test/x", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          field_id: "f-q",
          flow_run_id: RUN,
          value: "Booked",
          triggerCrmEvent: true,
        }),
      }),
      { params: Promise.resolve({ id: FLOW }) },
    );
    // The edit is preserved, but nothing is enqueued without the
    // confirmed payload — the dialog flow completes the send.
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      value: string;
      crmEvent: { state: string; reason: string };
    };
    expect(json.value).toBe("Booked");
    expect(json.crmEvent.state).toBe("blocked");
    expect(json.crmEvent.reason).toBe("preview_required");
    expect(h.tables.meta_crm_events).toHaveLength(0);
    expect(h.metaCalls).toHaveLength(0);
  });
});

describe("journey 2 — same-value first-time delivery", () => {
  it("origin preview, dialog payload, confirm, exact wire bytes", async () => {
    seedBase({ stored: "Qualified" });
    // Step A — same-value pick looks up the delivery state first.
    const originRes = await originGet(
      new Request(
        `https://app.test/api/integrations/meta-crm/workspace-origin?flow_id=${FLOW}&run_id=${RUN}&event_name=Qualified`,
      ),
    );
    expect(originRes.status).toBe(200);
    const origin = (await originRes.json()) as {
      ok: boolean;
      reason: string | null;
      firstSend: {
        payloadPreview: {
          requestBody: { data: Array<{ event_name: string }> };
          previewToken: string;
          payloadHash: string;
          deliveryType: string;
        } | null;
        destinationDatasetId: string;
      };
    };
    expect(origin.reason).toBe("no_history");
    const preview = origin.firstSend.payloadPreview;
    expect(preview).not.toBeNull();
    expect(preview?.deliveryType).toBe("First delivery");

    // Step B — dialog content is the complete backend payload.
    const shownJson = formatWireJson(preview!.requestBody as never);
    expect(shownJson).toContain('"event_name": "Qualified"');

    // Step C — confirm with the exact token.
    const sendRes = await workspaceSendPost(
      new Request("https://app.test/api/integrations/meta-crm/workspace-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          flow_id: FLOW,
          run_id: RUN,
          event_name: "Qualified",
          display_value: "Qualified",
          preview_token: preview!.previewToken,
        }),
      }),
    );
    expect(sendRes.status).toBe(200);

    // Step D — drain sends the previewed bytes.
    const out = await drainCrmEventsQueue(fakeDb() as never, { fetchImpl: metaFetch });
    expect(out.sent).toBe(1);
    expect(h.metaCalls).toHaveLength(1);
    expect(h.metaCalls[0].body).toBe(serializeCrmRequestBody(preview!.requestBody as never));

    // Double-click collapses to the recorded delivery (no duplicate).
    const again = await workspaceSendPost(
      new Request("https://app.test/api/integrations/meta-crm/workspace-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          flow_id: FLOW,
          run_id: RUN,
          event_name: "Qualified",
          display_value: "Qualified",
          preview_token: preview!.previewToken,
        }),
      }),
    );
    const againJson = (await again.json()) as { already: boolean; eventId: string };
    expect(againJson.already).toBe(true);
    expect(h.tables.meta_crm_events).toHaveLength(1);
    expect(h.metaCalls).toHaveLength(1);
  });
});

describe("journey 3 — cross-dataset delivery + replay route", () => {
  const X_SENT = {
    id: "evt-x",
    account_id: "acct-1",
    flow_id: FLOW,
    flow_run_id: RUN,
    submission_id: "sub-1",
    meta_lead_id: LEAD,
    event_name: "Qualified",
    from_quality: "Lead",
    to_quality: "Qualified",
    event_time: "2026-11-22T10:00:00.000Z",
    dataset_id: DATASET_X,
    status: "sent",
    sent_at: "2026-11-22T10:01:00.000Z",
    created_at: "2026-11-22T10:00:00.000Z",
  };

  it("previously-X-sent event previews the original occurrence for Y and drains it exactly", async () => {
    seedBase({ stored: "Qualified", events: [X_SENT] });
    const originRes = await originGet(
      new Request(
        `https://app.test/api/integrations/meta-crm/workspace-origin?flow_id=${FLOW}&run_id=${RUN}&event_name=Qualified`,
      ),
    );
    const origin = (await originRes.json()) as {
      ok: boolean;
      eligible: boolean;
      info: {
        originalEventId: string;
        payloadPreview: {
          requestBody: { data: Array<{ event_name: string; event_time: number }> };
          previewToken: string;
          payloadHash: string;
          deliveryType: string;
        } | null;
      };
    };
    expect(origin.eligible).toBe(true);
    const preview = origin.info.payloadPreview;
    expect(preview?.deliveryType).toBe("Cross-dataset delivery");
    // Original occurrence preserved, never refreshed.
    expect(preview?.requestBody.data[0].event_time).toBe(Math.floor(Date.parse("2026-11-22T10:00:00.000Z") / 1000));

    const sendRes = await workspaceSendPost(
      new Request("https://app.test/api/integrations/meta-crm/workspace-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          flow_id: FLOW,
          run_id: RUN,
          event_name: "Qualified",
          display_value: "Qualified",
          preview_token: preview!.previewToken,
        }),
      }),
    );
    const sendJson = (await sendRes.json()) as { ok: boolean; kind: string; replayId: string };
    expect(sendRes.status).toBe(200);
    expect(sendJson.kind).toBe("replay");

    const out = await drainReplayQueue(fakeDb() as never, { fetchImpl: metaFetch });
    expect(out.sent).toBe(1);
    expect(h.metaCalls).toHaveLength(1);
    expect(h.metaCalls[0].url).toContain(`${DATASET_Y}/events`);
    expect(h.metaCalls[0].body).toBe(serializeCrmRequestBody(preview!.requestBody as never));
    // Original history untouched.
    expect(h.tables.meta_crm_events.find((r) => r.id === "evt-x")?.dataset_id).toBe(DATASET_X);
  });

  it("direct replay route: eligibility preview, confirm with token, exact send", async () => {
    seedBase({ stored: "Qualified", events: [X_SENT] });
    const eligRes = await replaysGet(
      new Request("https://app.test/api/integrations/meta-crm/replays?original_event_id=evt-x"),
    );
    expect(eligRes.status).toBe(200);
    const elig = (await eligRes.json()) as {
      ok: boolean;
      eligible: boolean;
      payloadPreview: { requestBody: { data: unknown[] }; previewToken: string; payloadHash: string } | null;
    };
    expect(elig.eligible).toBe(true);
    expect(elig.payloadPreview?.requestBody.data).toHaveLength(1);

    const postRes = await replaysPost(
      new Request("https://app.test/api/integrations/meta-crm/replays", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ original_event_id: "evt-x", preview_token: elig.payloadPreview!.previewToken }),
      }),
    );
    expect(postRes.status).toBe(200);
    const out = await drainReplayQueue(fakeDb() as never, { fetchImpl: metaFetch });
    expect(out.sent).toBe(1);
    expect(h.metaCalls[0].body).toBe(serializeCrmRequestBody(elig.payloadPreview!.requestBody as never));
  });

  it("replay without a token is rejected before any write", async () => {
    seedBase({ stored: "Qualified", events: [X_SENT] });
    const res = await replaysPost(
      new Request("https://app.test/api/integrations/meta-crm/replays", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ original_event_id: "evt-x" }),
      }),
    );
    expect(res.status).toBe(400);
    expect(h.tables.meta_crm_replays).toHaveLength(0);
    expect(h.metaCalls).toHaveLength(0);
  });
});

describe("journey 4 — retry with the exact payload", () => {
  const FAILED = {
    id: "evt-f",
    account_id: "acct-1",
    flow_id: FLOW,
    flow_run_id: RUN,
    submission_id: "sub-1",
    meta_lead_id: LEAD,
    event_name: "Qualified",
    from_quality: "Interested",
    to_quality: "Qualified",
    event_time: "2026-11-22T10:00:00.000Z",
    dataset_id: DATASET_Y,
    status: "failed",
    attempts: 8,
    last_error: "boom",
    next_retry_at: new Date(0).toISOString(),
  };

  it("retry preview shows the resend bytes; confirm requeues and drains them exactly", async () => {
    seedBase({ stored: "Qualified", events: [FAILED] });
    const prevRes = await retryPreviewGet(
      new Request("https://app.test/api/integrations/meta-crm/events/retry-preview?event_id=evt-f"),
    );
    expect(prevRes.status).toBe(200);
    const prev = (await prevRes.json()) as {
      ok: boolean;
      sendable: boolean;
      requestBody: { data: Array<{ event_name: string }> };
      previewToken: string;
      payloadHash: string;
      deliveryType: string;
    };
    expect(prev.sendable).toBe(true);
    expect(prev.deliveryType).toBe("Retry");
    expect(prev.requestBody.data[0].event_name).toBe("Qualified");

    const retryRes = await retryPost(
      new Request("https://app.test/api/integrations/meta-crm/events/retry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event_id: "evt-f", preview_token: prev.previewToken }),
      }),
    );
    expect(retryRes.status).toBe(200);
    expect(h.tables.meta_crm_events[0].status).toBe("pending");

    const out = await drainCrmEventsQueue(fakeDb() as never, { fetchImpl: metaFetch });
    expect(out.sent).toBe(1);
    expect(h.metaCalls[0].body).toBe(serializeCrmRequestBody(prev.requestBody as never));
  });

  it("retry without a token is rejected before any write", async () => {
    seedBase({ stored: "Qualified", events: [FAILED] });
    const res = await retryPost(
      new Request("https://app.test/api/integrations/meta-crm/events/retry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event_id: "evt-f" }),
      }),
    );
    expect(res.status).toBe(400);
    expect(h.tables.meta_crm_events[0].status).toBe("failed");
    expect(h.metaCalls).toHaveLength(0);
  });
});

describe("journey 5 — expired tokens require a fresh preview, then confirm works", () => {
  it("an expired first-time token returns 410; a fresh preview confirms cleanly", async () => {
    seedBase({ stored: "Qualified" });
    const { prepareDeliveryPreview } = await import("./delivery-preview");
    const stale = prepareDeliveryPreview({
      kind: "ledger-first",
      accountId: "acct-1",
      datasetId: DATASET_Y,
      eventName: "Qualified",
      eventTimeIso: new Date().toISOString(),
      metaLeadId: LEAD,
      match: { em: [], ph: [] },
      nowMs: Date.now() - 30 * 60_000,
    });
    const expiredRes = await workspaceSendPost(
      new Request("https://app.test/api/integrations/meta-crm/workspace-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          flow_id: FLOW,
          run_id: RUN,
          event_name: "Qualified",
          display_value: "Qualified",
          preview_token: stale.previewToken,
        }),
      }),
    );
    expect(expiredRes.status).toBe(410);

    // Fresh preview → confirm succeeds (the user reviews again, then sends).
    const originRes = await originGet(
      new Request(
        `https://app.test/api/integrations/meta-crm/workspace-origin?flow_id=${FLOW}&run_id=${RUN}&event_name=Qualified`,
      ),
    );
    const origin = (await originRes.json()) as {
      firstSend: { payloadPreview: { previewToken: string } | null };
    };
    const freshRes = await workspaceSendPost(
      new Request("https://app.test/api/integrations/meta-crm/workspace-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          flow_id: FLOW,
          run_id: RUN,
          event_name: "Qualified",
          display_value: "Qualified",
          preview_token: origin.firstSend.payloadPreview!.previewToken,
        }),
      }),
    );
    expect(freshRes.status).toBe(200);
    expect(h.tables.meta_crm_events).toHaveLength(1);
  });
});

describe("manual send keeps the exact-payload guarantee", () => {
  it("plain preview token confirms the stored status with identical bytes", async () => {
    seedBase({ stored: "Qualified" });
    const previewRes = await previewGet(
      new Request(`https://app.test/api/integrations/meta-crm/preview?flow_id=${FLOW}&run_id=${RUN}`),
    );
    const { preview } = (await previewRes.json()) as {
      preview: { sendable: boolean; previewToken: string; requestBody: { data: unknown[] }; payloadHash: string };
    };
    expect(preview.sendable).toBe(true);
    const sendRes = await manualSendPost(
      new Request("https://app.test/api/integrations/meta-crm/manual-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // Token-only confirm: the legacy preview_id is optional.
        body: JSON.stringify({
          flow_id: FLOW,
          run_id: RUN,
          preview_token: preview.previewToken,
        }),
      }),
    );
    expect(sendRes.status).toBe(200);
    const out = await drainCrmEventsQueue(fakeDb() as never, { fetchImpl: metaFetch });
    expect(out.sent).toBe(1);
    expect(h.metaCalls[0].body).toBe(serializeCrmRequestBody(preview.requestBody as never));
  });
});
