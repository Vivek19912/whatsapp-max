// Meta CRM dataset replays — per-destination delivery contracts.
//
// Uses an in-memory Supabase double; Meta is mocked via fetchImpl.
// No network, no tokens persisted. Covers: Y-specific delivery
// state, separate replay records, original-history preservation,
// pinned destinations, dedup, tenant isolation, strict
// events_received acceptance, and legacy-constraint preservation.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  drainReplayQueue,
  enqueueReplay,
  getReplayEligibility,
} from "./replays";
import { encrypt } from "@/lib/whatsapp/encryption";

const CRM_TOKEN = "CRM_TOKEN_dedicated_replay";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type Row = Record<string, unknown>;
type Filter = [string, unknown];

function makeDb(seed: Record<string, Row[]> = {}, opts: { insertError?: unknown } = {}) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  let seq = 1000;
  const ops: Array<{ table: string; op: string }> = [];

  function matches(rows: Row[], filters: Filter[]): Row[] {
    return rows.filter((r) =>
      filters.every(([c, v]) => {
        if (c === "__lte_next_retry") return true;
        if (c === "__in") {
          const [col, vals] = v as [string, unknown[]];
          return (vals as unknown[]).includes(r[col]);
        }
        return r[c] === v;
      }),
    );
  }

  function chain(table: string, filters: Filter[] = [], limit: number | null = null): unknown {
    const api: Record<string, (...a: never[]) => unknown> = {
      select: (...a: unknown[]) => {
        ops.push({ table, op: "select" });
        void a;
        return chain(table, filters, limit);
      },
      eq: (c: string, v: unknown) => chain(table, [...filters, [c, v]], limit),
      in: (c: string, vals: unknown) => chain(table, [...filters, ["__in", [c, vals]]], limit),
      order: () => chain(table, filters, limit),
      lte: () => chain(table, [...filters, ["__lte_next_retry", 1]], limit),
      limit: (n: number) => chain(table, filters, n),
      maybeSingle: async () => {
        const rows = matches(tables[table] ?? [], filters);
        return { data: rows[0] ?? null, error: null };
      },
      single: async () => {
        const rows = matches(tables[table] ?? [], filters);
        if (rows.length === 0) return { data: null, error: { message: "none" } };
        return { data: rows[0], error: null };
      },
      then: (resolve: (v: { data: Row[]; error: null }) => void) => {
        let rows = matches(tables[table] ?? [], filters);
        if (limit !== null) rows = rows.slice(0, limit);
        return Promise.resolve({ data: rows, error: null }).then(resolve);
      },
    };
    return api;
  }

  const db = {
    ops,
    tables,
    from(table: string) {
      return {
        select: (...a: unknown[]) => {
          ops.push({ table, op: "select" });
          void a;
          return chain(table);
        },
        insert: (payload: Row) => {
          ops.push({ table, op: "insert" });
          return {
            select: () => ({
              single: async () => {
                if (opts.insertError && table === "meta_crm_replays") {
                  return { data: null, error: opts.insertError };
                }
                if (table === "meta_crm_replays") {
                  const dup = (tables[table] ?? []).some(
                    (r) =>
                      r.original_event_id === payload.original_event_id &&
                      r.destination_dataset_id === payload.destination_dataset_id,
                  );
                  if (dup) return { data: null, error: { code: "23505", message: "duplicate" } };
                }
                const row: Row = {
                  id: `replay-${seq++}`,
                  status: "pending",
                  attempts: 0,
                  max_attempts: 8,
                  next_retry_at: new Date(0).toISOString(),
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                  ...payload,
                };
                (tables[table] ??= []).push(row);
                return { data: row, error: null };
              },
            }),
          };
        },
        update: (patch: Row) => {
          ops.push({ table, op: "update" });
          const apply = (filters: Filter[]) => {
            for (const r of tables[table] ?? []) {
              if (filters.every(([c, v]) => r[c] === v)) Object.assign(r, patch);
            }
          };
          const eq2 = (filters: Filter[]) => ({
            eq: (c2: string, v2: unknown) => {
              const all = [...filters, [c2, v2] as Filter];
              return {
                eq: (c3: string, v3: unknown) => {
                  const all3 = [...all, [c3, v3] as Filter];
                  return { then: (res: (v: unknown) => void) => { apply(all3); return Promise.resolve({ data: null, error: null }).then(res); } };
                },
                then: (res: (v: unknown) => void) => { apply(all); return Promise.resolve({ data: null, error: null }).then(res); },
              };
            },
            then: (res: (v: unknown) => void) => { apply(filters); return Promise.resolve({ data: null, error: null }).then(res); },
          });
          return { eq: (c: string, v: unknown) => eq2([[c, v]]) };
        },
      };
    },
  };
  return db as unknown as import("@supabase/supabase-js").SupabaseClient & {
    ops: typeof ops;
    tables: typeof tables;
  };
}

const X = "1111111111111111";
const Y = "2222222222222222";

function sentRow(over: Partial<Row> = {}): Row {
  return {
    id: "evt-x1",
    account_id: "acct-1",
    flow_id: "flow-1",
    flow_run_id: "run-1",
    submission_id: "sub-1",
    meta_lead_id: "123456789012345",
    event_name: "Qualified",
    from_quality: "Qualified",
    to_quality: "Qualified",
    event_time: "2026-11-22T10:00:00.000Z",
    dataset_id: X,
    status: "sent",
    sent_at: "2026-11-22T10:05:00.000Z",
    created_at: "2026-11-22T10:00:00.000Z",
    updated_at: "2026-11-22T10:05:00.000Z",
    ...over,
  };
}

function configRow(over: Partial<Row> = {}): Row {
  return {
    account_id: "acct-1",
    enabled: true,
    dataset_id: Y,
    verified_at: "2026-11-30T19:20:47.000Z",
    access_token: encrypt(CRM_TOKEN),
    allowed_flow_ids: null,
    ...over,
  };
}

describe("replay eligibility (Y-specific delivery state)", () => {
  it("an X-sent event is eligible for Y (Not Sent there) with full provenance info", async () => {
    const db = makeDb({ meta_crm_events: [sentRow()], meta_crm_config: [configRow()] });
    const out = await getReplayEligibility(db, { accountId: "acct-1", originalEventId: "evt-x1" });
    expect(out.eligible).toBe(true);
    expect(out.info).toMatchObject({
      originalEventId: "evt-x1",
      eventName: "Qualified",
      fromQuality: "Qualified",
      toQuality: "Qualified",
      eventTime: "2026-11-22T10:00:00.000Z",
      originalDatasetId: X,
      destinationDatasetId: Y,
      originalStatus: "sent",
    });
    expect(out.info?.status).toBeNull();
  });

  it("eligible replays include the exact cross-dataset payload preview plus a signed token", async () => {
    const db = makeDb({ meta_crm_events: [sentRow()], meta_crm_config: [configRow()] });
    const out = await getReplayEligibility(db, { accountId: "acct-1", originalEventId: "evt-x1" });
    expect(out.eligible).toBe(true);
    const preview = out.payloadPreview;
    expect(preview).not.toBeNull();
    expect(preview?.deliveryType).toBe("Replay");
    expect(preview?.requestBody.data).toHaveLength(1);
    expect(preview?.requestBody.data[0]).toMatchObject({
      event_name: "Qualified",
      // Original occurrence preserved, never refreshed.
      event_time: Math.floor(Date.parse("2026-11-22T10:00:00.000Z") / 1000),
      action_source: "system_generated",
      user_data: { lead_id: "123456789012345" },
      custom_data: { lead_event_source: "Leadfix", event_source: "crm" },
    });
    expect(typeof preview?.previewToken).toBe("string");
    expect(preview?.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    // No credentials travel with the preview.
    expect(JSON.stringify(preview)).not.toContain("CRM_TOKEN");
  });

  it("ineligible replays carry no payload preview", async () => {
    const db = makeDb({ meta_crm_events: [sentRow()], meta_crm_config: [configRow({ enabled: false })] });
    const out = await getReplayEligibility(db, { accountId: "acct-1", originalEventId: "evt-x1" });
    expect(out.eligible).toBe(false);
    expect(out.payloadPreview).toBeNull();
  });

  it("legacy QualifiedLead history maps to canonical Qualified for Y", async () => {
    const db = makeDb({
      meta_crm_events: [sentRow({ event_name: "QualifiedLead", from_quality: "Qualified Lead", to_quality: "Qualified Lead" })],
      meta_crm_config: [configRow()],
    });
    const out = await getReplayEligibility(db, { accountId: "acct-1", originalEventId: "evt-x1" });
    expect(out.eligible).toBe(true);
    expect(out.info?.eventName).toBe("Qualified");
  });

  it("blocks when the event was never sent, when the dataset matches, and when the config is off", async () => {
    const pending = makeDb({
      meta_crm_events: [sentRow({ id: "e1", status: "pending", sent_at: null })],
      meta_crm_config: [configRow()],
    });
    expect((await getReplayEligibility(pending, { accountId: "acct-1", originalEventId: "e1" })).reason).toBe("not_sent");

    const sameDs = makeDb({
      meta_crm_events: [sentRow()],
      meta_crm_config: [configRow({ dataset_id: X })],
    });
    expect((await getReplayEligibility(sameDs, { accountId: "acct-1", originalEventId: "evt-x1" })).reason).toBe("same_dataset");

    const disabled = makeDb({
      meta_crm_events: [sentRow()],
      meta_crm_config: [configRow({ enabled: false })],
    });
    expect((await getReplayEligibility(disabled, { accountId: "acct-1", originalEventId: "evt-x1" })).reason).toBe("disabled");
  });

  it("reports already-sent when a Y replay exists and blocks other tenants", async () => {
    const db = makeDb({
      meta_crm_events: [sentRow()],
      meta_crm_config: [configRow()],
      meta_crm_replays: [
        {
          id: "replay-1",
          original_event_id: "evt-x1",
          destination_dataset_id: Y,
          account_id: "acct-1",
          status: "sent",
          sent_at: "2026-12-01T10:00:00.000Z",
        },
      ],
    });
    const out = await getReplayEligibility(db, { accountId: "acct-1", originalEventId: "evt-x1" });
    expect(out.eligible).toBe(false);
    expect(out.reason).toBe("already_sent");

    // Tenant isolation: another account cannot see or replay this event.
    const foreign = await getReplayEligibility(db, { accountId: "acct-2", originalEventId: "evt-x1" });
    expect(foreign.eligible).toBe(false);
    expect(foreign.reason).toBe("missing_original");
  });
});

describe("enqueueReplay", () => {
  it("creates one pinned replay row and preserves the original transition", async () => {
    const db = makeDb({ meta_crm_events: [sentRow()], meta_crm_config: [configRow()] });
    const before = JSON.stringify(db.tables.meta_crm_events);
    const out = await enqueueReplay(db, { accountId: "acct-1", originalEventId: "evt-x1", actorUserId: "admin-1" });
    expect(out.enqueued).toBe(true);
    if (!out.enqueued) throw new Error("expected enqueue");
    expect(out.deduplicated).toBe(false);
    const rows = db.tables.meta_crm_replays ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      original_event_id: "evt-x1",
      account_id: "acct-1",
      meta_lead_id: "123456789012345",
      event_name: "Qualified",
      from_quality: "Qualified",
      to_quality: "Qualified",
      event_time: "2026-11-22T10:00:00.000Z",
      original_dataset_id: X,
      destination_dataset_id: Y,
      status: "pending",
      requested_by: "admin-1",
    });
    // Original ledger history byte-identical.
    expect(JSON.stringify(db.tables.meta_crm_events)).toBe(before);
  });

  it("repeated submission to Y collapses to the recorded replay (no duplicate row)", async () => {
    const db = makeDb({ meta_crm_events: [sentRow()], meta_crm_config: [configRow()] });
    const first = await enqueueReplay(db, { accountId: "acct-1", originalEventId: "evt-x1", actorUserId: "admin-1" });
    const second = await enqueueReplay(db, { accountId: "acct-1", originalEventId: "evt-x1", actorUserId: "admin-1" });
    expect(first.enqueued && second.enqueued).toBe(true);
    if (!first.enqueued || !second.enqueued) throw new Error("expected enqueue");
    expect(second.deduplicated).toBe(true);
    expect(second.replayId).toBe(first.replayId);
    expect(db.tables.meta_crm_replays).toHaveLength(1);
  });

  it("different leads and different events have independent replay identities", async () => {
    const db = makeDb({
      meta_crm_events: [
        sentRow({ id: "e1", meta_lead_id: "111" }),
        sentRow({ id: "e2", meta_lead_id: "222" }),
        sentRow({ id: "e3", meta_lead_id: "111", event_name: "Lead", from_quality: "", to_quality: "Lead" }),
      ],
      meta_crm_config: [configRow()],
    });
    // Make the mock distinguish by original_event_id for lookup.
    const r1 = await enqueueReplay(db, { accountId: "acct-1", originalEventId: "e1", actorUserId: "admin-1" });
    const r2 = await enqueueReplay(db, { accountId: "acct-1", originalEventId: "e2", actorUserId: "admin-1" });
    const r3 = await enqueueReplay(db, { accountId: "acct-1", originalEventId: "e3", actorUserId: "admin-1" });
    expect(r1.enqueued && r2.enqueued && r3.enqueued).toBe(true);
    expect(db.tables.meta_crm_replays).toHaveLength(3);
  });

  it("maps a replays-CHECK rejection (migration 189 missing) to an actionable 400", async () => {
    const db = makeDb(
      { meta_crm_events: [sentRow()], meta_crm_config: [configRow()] },
      {
        insertError: {
          code: "23514",
          message:
            'new row for relation "meta_crm_replays" violates check constraint "meta_crm_replays_event_name_check"',
        },
      },
    );
    const err = (await enqueueReplay(db, { accountId: "acct-1", originalEventId: "evt-x1", actorUserId: "admin-1" }).catch(
      (e: unknown) => e,
    )) as { code?: unknown; status?: unknown; message?: unknown };
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("invalid_input");
    expect(err.status).toBe(400);
    expect(String(err.message)).toContain("189_meta_crm_canonical_event_names");
    expect(db.tables.meta_crm_replays ?? []).toHaveLength(0);
  });

  it("persists the confirmed snapshot on the fresh replay for exact drain delivery", async () => {
    const { prepareDeliveryPreview } = await import("./delivery-preview");
    const prepared = prepareDeliveryPreview({
      kind: "replay",
      accountId: "acct-1",
      datasetId: Y,
      eventName: "Qualified",
      eventTimeIso: "2026-11-22T10:00:00.000Z",
      metaLeadId: "123456789012345",
      match: { em: [], ph: [] },
      originalEventId: "evt-x1",
    });
    const db = makeDb({ meta_crm_events: [sentRow()], meta_crm_config: [configRow()] });
    const out = await enqueueReplay(db, {
      accountId: "acct-1",
      originalEventId: "evt-x1",
      actorUserId: "admin-1",
      payloadSnapshot: prepared.requestBody,
      payloadHash: prepared.payloadHash,
    });
    expect(out.enqueued).toBe(true);
    if (!out.enqueued) throw new Error("expected enqueue");
    const row = db.tables.meta_crm_replays.find((r) => r.id === out.replayId);
    expect(row?.payload_snapshot).toEqual(prepared.requestBody);
    expect(row?.payload_hash).toBe(prepared.payloadHash);
  });
});

describe("drainReplayQueue", () => {
  function seedReplay(over: Partial<Row> = {}): Row {
    return {
      id: "replay-1",
      original_event_id: "evt-x1",
      account_id: "acct-1",
      flow_id: "flow-1",
      flow_run_id: "run-1",
      submission_id: "sub-1",
      meta_lead_id: "123456789012345",
      event_name: "Qualified",
      from_quality: "Qualified",
      to_quality: "Qualified",
      event_time: "2026-11-22T10:00:00.000Z",
      original_dataset_id: X,
      destination_dataset_id: Y,
      status: "pending",
      attempts: 0,
      max_attempts: 8,
      last_error: null,
      meta_response: null,
      next_retry_at: new Date(0).toISOString(),
      sent_at: null,
      requested_by: "admin-1",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      ...over,
    };
  }

  it("sends to the pinned destination with Leadfix branding and marks Sent only on events_received >= 1", async () => {
    const db = makeDb({
      meta_crm_events: [sentRow()],
      meta_crm_config: [configRow()],
      meta_crm_replays: [seedReplay()],
    });
    let url = "";
    let body: unknown = null;
    const out = await drainReplayQueue(db, {
      fetchImpl: (async (u: unknown, init: unknown) => {
        url = String(u);
        body = JSON.parse(String((init as { body: string }).body));
        return jsonResponse({ events_received: 1, fbtrace_id: "abc" });
      }) as unknown as typeof fetch,
    });
    expect(out).toEqual({ attempted: 1, sent: 1, failed: 0, skipped: 0 });
    expect(url).toBe(`https://graph.facebook.com/v27.0/${Y}/events`);
    expect(body).toEqual({
      data: [
        expect.objectContaining({
          event_name: "Qualified",
          event_time: Math.floor(Date.parse("2026-11-22T10:00:00.000Z") / 1000),
          action_source: "system_generated",
          user_data: expect.objectContaining({ lead_id: expect.anything() }),
          custom_data: { lead_event_source: "Leadfix", event_source: "crm" },
        }),
      ],
    });
    expect((body as { data: Array<{ event_id?: unknown }> }).data[0]).not.toHaveProperty("event_id");
    const row = db.tables.meta_crm_replays[0];
    expect(row.status).toBe("sent");
    expect(row.sent_at).toBeTruthy();
    expect(row.meta_response).toEqual({ events_received: 1, fbtrace_id: "abc" });
    // Original event untouched (still X, still sent, no new fields).
    expect(db.tables.meta_crm_events[0].dataset_id).toBe(X);
    expect(db.tables.meta_crm_events[0].status).toBe("sent");
  });

  it("uses the pinned Y destination even after the account config moves to Z", async () => {
    const Z = "3333333333333333";
    const db = makeDb({
      meta_crm_events: [sentRow()],
      meta_crm_config: [configRow({ dataset_id: Z })],
      meta_crm_replays: [seedReplay()],
    });
    let url = "";
    const out = await drainReplayQueue(db, {
      fetchImpl: (async (u: unknown) => {
        url = String(u);
        return jsonResponse({ events_received: 1 });
      }) as unknown as typeof fetch,
    });
    expect(out.sent).toBe(1);
    expect(url).toBe(`https://graph.facebook.com/v27.0/${Y}/events`);
    expect(url).not.toContain(Z);
  });

  it("treats events_received: 0 as failure, never Sent", async () => {
    const db = makeDb({
      meta_crm_events: [sentRow()],
      meta_crm_config: [configRow()],
      meta_crm_replays: [seedReplay()],
    });
    const out = await drainReplayQueue(db, {
      fetchImpl: (async () => jsonResponse({ events_received: 0, messages: [] })) as unknown as typeof fetch,
    });
    expect(out).toEqual({ attempted: 1, sent: 0, failed: 1, skipped: 0 });
    expect(db.tables.meta_crm_replays[0].status).toBe("pending");
    expect(db.tables.meta_crm_replays[0].attempts).toBe(1);
  });

  it("treats Meta rejection as failure with the recorded diagnostic", async () => {
    const db = makeDb({
      meta_crm_events: [sentRow()],
      meta_crm_config: [configRow()],
      meta_crm_replays: [seedReplay()],
    });
    const out = await drainReplayQueue(db, {
      fetchImpl: (async () =>
        jsonResponse({ error: { message: "Invalid dataset", code: 100 } }, 400)) as unknown as typeof fetch,
    });
    expect(out.failed).toBe(1);
    expect(db.tables.meta_crm_replays[0].status).toBe("pending");
    expect(String(db.tables.meta_crm_replays[0].last_error ?? "")).toContain("Invalid dataset");
  });

  it("skips (never sends) when feedback is disabled and never touches the original", async () => {
    const db = makeDb({
      meta_crm_events: [sentRow()],
      meta_crm_config: [configRow({ enabled: false })],
      meta_crm_replays: [seedReplay()],
    });
    let called = false;
    const out = await drainReplayQueue(db, {
      fetchImpl: (async () => {
        called = true;
        return jsonResponse({ events_received: 1 });
      }) as unknown as typeof fetch,
    });
    expect(called).toBe(false);
    expect(out.skipped).toBe(1);
    expect(db.tables.meta_crm_replays[0].status).toBe("skipped");
  });

  it("transmits the stored confirmed snapshot byte-identically, ignoring later contact edits", async () => {
    const { prepareDeliveryPreview, hashRequestBody } = await import("./delivery-preview");
    const { serializeCrmRequestBody } = await import("./lead-quality");
    const prepared = prepareDeliveryPreview({
      kind: "replay",
      accountId: "acct-1",
      datasetId: Y,
      eventName: "Qualified",
      eventTimeIso: "2026-11-22T10:00:00.000Z",
      metaLeadId: "123456789012345",
      match: { em: ["orighash"], ph: [] },
      originalEventId: "evt-x1",
    });
    const db = makeDb({
      meta_crm_events: [sentRow()],
      meta_crm_config: [configRow()],
      meta_crm_replays: [
        seedReplay({
          payload_snapshot: prepared.requestBody,
          payload_hash: prepared.payloadHash,
        }),
      ],
      // Current contact state differs from confirm time.
      flow_runs: [{ id: "run-1", account_id: "acct-1", contact_id: "c-1" }],
      contacts: [{ id: "c-1", account_id: "acct-1", email: "changed@example.com", phone: null }],
    });
    const rawBodies: string[] = [];
    const out = await drainReplayQueue(db, {
      fetchImpl: (async (_u: unknown, init: unknown) => {
        rawBodies.push(String((init as { body: string }).body));
        return jsonResponse({ events_received: 1 });
      }) as unknown as typeof fetch,
    });
    expect(out).toEqual({ attempted: 1, sent: 1, failed: 0, skipped: 0 });
    expect(rawBodies).toHaveLength(1);
    expect(rawBodies[0]).toBe(serializeCrmRequestBody(prepared.requestBody));
    expect(hashRequestBody(JSON.parse(rawBodies[0]) as never)).toBe(prepared.payloadHash);
    expect(JSON.stringify(rawBodies[0])).not.toContain("changed");
    expect(db.tables.meta_crm_replays[0].status).toBe("sent");
    expect(db.tables.meta_crm_events[0].dataset_id).toBe(X);
  });

  it("skips replays with a corrupt snapshot instead of sending unpreviewed bytes", async () => {
    const db = makeDb({
      meta_crm_events: [sentRow()],
      meta_crm_config: [configRow()],
      meta_crm_replays: [seedReplay({ payload_snapshot: { data: [{ bogus: true }] }, payload_hash: "x" })],
    });
    let called = false;
    const out = await drainReplayQueue(db, {
      fetchImpl: (async () => {
        called = true;
        return jsonResponse({ events_received: 1 });
      }) as unknown as typeof fetch,
    });
    expect(called).toBe(false);
    expect(out).toEqual({ attempted: 1, sent: 0, failed: 0, skipped: 1 });
    // Precise schema reason names the failing field (no PII, no generic error).
    expect(String(db.tables.meta_crm_replays[0].last_error ?? "")).toContain("event_name must be a canonical CRM event");
  });

  it("retries of failed replays resend the stored snapshot (same occurrence, same bytes)", async () => {
    const { prepareDeliveryPreview } = await import("./delivery-preview");
    const prepared = prepareDeliveryPreview({
      kind: "replay",
      accountId: "acct-1",
      datasetId: Y,
      eventName: "Qualified",
      eventTimeIso: "2026-11-22T10:00:00.000Z",
      metaLeadId: "123456789012345",
      match: { em: [], ph: [] },
      originalEventId: "evt-x1",
    });
    const { getRetryReplayPreview } = await import("./replays");
    const db = makeDb({
      meta_crm_events: [sentRow()],
      meta_crm_config: [configRow()],
      meta_crm_replays: [
        seedReplay({
          status: "failed",
          attempts: 8,
          payload_snapshot: prepared.requestBody,
          payload_hash: prepared.payloadHash,
        }),
      ],
    });
    // The retry preview shows the exact confirmed bytes for the failed replay.
    const retryPreview = await getRetryReplayPreview(db, { accountId: "acct-1", replayId: "replay-1" });
    expect(retryPreview.sendable).toBe(true);
    expect(retryPreview.requestBody).toEqual(prepared.requestBody);
    expect(typeof retryPreview.previewToken).toBe("string");
    expect(retryPreview.previewToken.length).toBeGreaterThan(0);
  });

  it("accepts pre-fix replay snapshots after the JSONB round-trip reorders keys", async () => {
    const { prepareDeliveryPreview, hashRequestBodyAsStored } = await import("./delivery-preview");
    const { serializeCrmRequestBody } = await import("./lead-quality");
    const prepared = prepareDeliveryPreview({
      kind: "replay",
      accountId: "acct-1",
      datasetId: Y,
      eventName: "Qualified",
      eventTimeIso: "2026-11-22T10:00:00.000Z",
      metaLeadId: "123456789012345",
      match: { em: ["orighash"], ph: [] },
      originalEventId: "evt-x1",
    });
    const pgOrder = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(pgOrder);
      if (v !== null && typeof v === "object") {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(v as Record<string, unknown>).sort(
          (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0),
        )) {
          out[k] = pgOrder((v as Record<string, unknown>)[k]);
        }
        return out;
      }
      return v;
    };
    const storedSnapshot = pgOrder(JSON.parse(JSON.stringify(prepared.requestBody)));
    const db = makeDb({
      meta_crm_events: [sentRow()],
      meta_crm_config: [configRow()],
      meta_crm_replays: [
        seedReplay({
          payload_snapshot: storedSnapshot as never,
          payload_hash: hashRequestBodyAsStored(prepared.requestBody),
        }),
      ],
    });
    const rawBodies: string[] = [];
    const out = await drainReplayQueue(db, {
      fetchImpl: (async (_u: unknown, init: unknown) => {
        rawBodies.push(String((init as { body: string }).body));
        return jsonResponse({ events_received: 1 });
      }) as unknown as typeof fetch,
    });
    expect(out).toEqual({ attempted: 1, sent: 1, failed: 0, skipped: 0 });
    expect(rawBodies).toHaveLength(1);
    expect(JSON.parse(rawBodies[0])).toEqual(JSON.parse(serializeCrmRequestBody(prepared.requestBody)));
    expect(db.tables.meta_crm_replays[0].status).toBe("sent");
  });
});

describe("migration 188 guardrails", () => {
  const root = process.cwd();
  const read = (rel: string) => readFileSync(`${root}/${rel}`, "utf8");
  const replay = read("supabase/migrations/188_meta_crm_replays.sql");
  const legacy = read("supabase/migrations/175_meta_crm_feedback.sql");

  it("defines the per-destination unique identity", () => {
    expect(replay).toContain("CONSTRAINT meta_crm_replays_original_destination_key");
    expect(replay).toContain("UNIQUE (original_event_id, destination_dataset_id)");
  });

  it("never modifies existing ledger tables, claims, or statuses", () => {
    for (const target of ["meta_crm_events", "meta_crm_event_claims"]) {
      expect(replay).not.toMatch(new RegExp(`ALTER TABLE public\\.${target}[\\s\\S]{0,200}?DROP`, "i"));
      expect(replay).not.toContain(`UPDATE public.${target}`);
      expect(replay).not.toContain(`DELETE FROM public.${target}`);
      expect(replay).not.toContain(`TRUNCATE`);
    }
    expect(replay).not.toContain("DROP INDEX");
    expect(replay).not.toContain("DROP TABLE");
  });

  it("leaves migration 175 uniqueness intact", () => {
    expect(legacy).toContain("meta_crm_events_transition_key");
    expect(legacy).toContain("UNIQUE (account_id, flow_run_id, event_name, from_quality, to_quality)");
  });
});
