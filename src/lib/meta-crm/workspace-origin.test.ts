// Workspace-origin lookup — dataset-specific delivery state for the
// Workspace Lead Quality dropdown. Uses an in-memory Supabase double;
// never touches Meta.

import { describe, expect, it } from "vitest";

import { getWorkspaceOrigin } from "./workspace-origin";
import { encrypt } from "@/lib/whatsapp/encryption";

type Row = Record<string, unknown>;

function makeDb(seed: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));

  type Filter = [string, unknown] | ["__in", [string, unknown[]]];
  function matches(rows: Row[], filters: Filter[]): Row[] {
    return rows.filter((r) =>
      filters.every((f) => {
        if (f[0] === "__in") {
          const [col, vals] = (f as ["__in", [string, unknown[]]])[1];
          return (vals as unknown[]).includes(r[col]);
        }
        const [c, v] = f as [string, unknown];
        return r[c] === v;
      }),
    );
  }

  type ChainApi = Record<string, (...args: never[]) => unknown>;

  function chain(table: string, filters: Filter[] = []): ChainApi {
    const api: ChainApi = {
      select: (() => chain(table, filters)) as (...args: never[]) => unknown,
      eq: ((c: string, v: unknown) => chain(table, [...filters, [c, v]])) as (...args: never[]) => unknown,
      in: ((c: string, vals: unknown) => chain(table, [...filters, ["__in", [c, vals]] as Filter])) as (...args: never[]) => unknown,
      order: (() => chain(table, filters)) as (...args: never[]) => unknown,
      limit: (() => chain(table, filters)) as (...args: never[]) => unknown,
      maybeSingle: (async () => {
        const rows = matches(tables[table] ?? [], filters);
        return { data: rows[0] ?? null, error: null };
      }) as (...args: never[]) => unknown,
      then: ((resolve: (v: { data: Row[]; error: null }) => void) => {
        const rows = matches(tables[table] ?? [], filters);
        return Promise.resolve({ data: rows, error: null }).then(resolve);
      }) as (...args: never[]) => unknown,
    };
    return api;
  }

  const db = {
    tables,
    from: (table: string) => ({
      select: () => chain(table),
    }),
  };
  return db as unknown as import("@supabase/supabase-js").SupabaseClient & {
    tables: typeof tables;
  };
}

const X = "2409483826252423";
const Y = "1184374750942020";

function baseDb(over: Record<string, Row[]> = {}) {
  return makeDb({
    flow_runs: [{ id: "run-1", account_id: "acct-1", flow_id: "flow-1", contact_id: "c-1" }],
    meta_lead_submissions: [{ id: "sub-1", account_id: "acct-1", flow_run_id: "run-1", meta_lead_id: "111" }],
    contacts: [{ id: "c-1", account_id: "acct-1", name: "Test Lead" }],
    flows: [{ id: "flow-1", account_id: "acct-1", name: "Table A" }],
    meta_crm_config: [
      {
        account_id: "acct-1",
        enabled: true,
        dataset_id: Y,
        access_token: encrypt("tok"),
        allowed_flow_ids: null,
      },
    ],
    ...over,
  });
}

function sentEvent(over: Partial<Row> = {}): Row {
  return {
    id: "evt-1",
    account_id: "acct-1",
    flow_id: "flow-1",
    flow_run_id: "run-1",
    submission_id: "sub-1",
    meta_lead_id: "111",
    event_name: "Lead",
    from_quality: "",
    to_quality: "Lead",
    event_time: "2026-01-01T10:00:00.000Z",
    dataset_id: X,
    status: "sent",
    sent_at: "2026-01-01T10:01:00.000Z",
    created_at: "2026-01-01T10:00:00.000Z",
    ...over,
  };
}

describe("getWorkspaceOrigin — dataset-specific delivery", () => {
  it("1. event sent to X shows as eligible for Y with original provenance", async () => {
    const db = baseDb({ meta_crm_events: [sentEvent()] });
    const out = await getWorkspaceOrigin(db, {
      accountId: "acct-1",
      flowId: "flow-1",
      runId: "run-1",
      eventName: "Lead",
    });
    expect(out.eligible).toBe(true);
    expect(out.info?.originalEventId).toBe("evt-1");
    expect(out.info?.originalDatasetId).toBe(X);
    expect(out.info?.destinationDatasetId).toBe(Y);
    expect(out.info?.eventTime).toBe("2026-01-01T10:00:00.000Z");
    expect(out.info?.fromQuality).toBe("");
    expect(out.info?.toQuality).toBe("Lead");
    expect(out.currentDatasetId).toBe(Y);
  });

  it("5. event already sent to Y cannot be submitted again", async () => {
    const db = baseDb({
      meta_crm_events: [sentEvent(), sentEvent({ id: "evt-y", dataset_id: Y })],
    });
    const out = await getWorkspaceOrigin(db, {
      accountId: "acct-1",
      flowId: "flow-1",
      runId: "run-1",
      eventName: "Lead",
    });
    expect(out.eligible).toBe(false);
    expect(out.reason).toBe("already_sent");
  });

  it("already queued for Y blocks a second submission", async () => {
    const db = baseDb({
      meta_crm_events: [sentEvent(), sentEvent({ id: "evt-y2", dataset_id: Y, status: "pending" })],
    });
    const out = await getWorkspaceOrigin(db, {
      accountId: "acct-1",
      flowId: "flow-1",
      runId: "run-1",
      eventName: "Lead",
    });
    expect(out.eligible).toBe(false);
    expect(out.reason).toBe("already_queued");
  });

  it("replay sent to Y counts as sent for Y", async () => {
    const db = baseDb({
      meta_crm_events: [sentEvent()],
      meta_crm_replays: [
        {
          id: "rp-1",
          account_id: "acct-1",
          meta_lead_id: "111",
          event_name: "Lead",
          destination_dataset_id: Y,
          status: "sent",
          created_at: "2026-02-01T00:00:00.000Z",
        },
      ],
    });
    const out = await getWorkspaceOrigin(db, {
      accountId: "acct-1",
      flowId: "flow-1",
      runId: "run-1",
      eventName: "Lead",
    });
    expect(out.eligible).toBe(false);
    expect(out.reason).toBe("already_sent");
  });

  it("no_history carries a first-send preview instead of blocking", async () => {
    const db = baseDb({ meta_crm_events: [] });
    const out = await getWorkspaceOrigin(db, {
      accountId: "acct-1",
      flowId: "flow-1",
      runId: "run-1",
      eventName: "Lead",
    });
    expect(out.eligible).toBe(false);
    expect(out.reason).toBe("no_history");
    expect(out.firstSend).toMatchObject({
      eventName: "Lead",
      metaLeadId: "111",
      destinationDatasetId: "1184374750942020",
    });
  });

  it("10. different leads have independent delivery states", async () => {
    const db = baseDb({
      meta_crm_events: [sentEvent()],
      meta_lead_submissions: [
        { id: "sub-1", account_id: "acct-1", flow_run_id: "run-1", meta_lead_id: "111" },
        { id: "sub-2", account_id: "acct-1", flow_run_id: "run-2", meta_lead_id: "222" },
      ],
      flow_runs: [
        { id: "run-1", account_id: "acct-1", flow_id: "flow-1", contact_id: "c-1" },
        { id: "run-2", account_id: "acct-1", flow_id: "flow-1", contact_id: "c-1" },
      ],
    });
    const forLead2 = await getWorkspaceOrigin(db, {
      accountId: "acct-1",
      flowId: "flow-1",
      runId: "run-2",
      eventName: "Lead",
    });
    expect(forLead2.eligible).toBe(false);
    expect(forLead2.reason).toBe("no_history");
  });

  it("11. different Lead Quality events have independent states", async () => {
    const db = baseDb({ meta_crm_events: [sentEvent({ event_name: "Lead" })] });
    const out = await getWorkspaceOrigin(db, {
      accountId: "acct-1",
      flowId: "flow-1",
      runId: "run-1",
      eventName: "Qualified",
    });
    expect(out.eligible).toBe(false);
    expect(out.reason).toBe("no_history");
  });

  it("12. another account cannot access the event", async () => {
    const db = baseDb({ meta_crm_events: [sentEvent()] });
    const out = await getWorkspaceOrigin(db, {
      accountId: "acct-2",
      flowId: "flow-1",
      runId: "run-1",
      eventName: "Lead",
    });
    // Run belongs to acct-1; acct-2 sees run_not_found, never the row.
    expect(out.eligible).toBe(false);
    expect(["run_not_found", "missing_params"]).toContain(out.reason);
  });

  it("disabled config and table gate block with precise reasons", async () => {
    const disabled = baseDb({
      meta_crm_events: [sentEvent()],
      meta_crm_config: [
        { account_id: "acct-1", enabled: false, dataset_id: Y, access_token: encrypt("tok"), allowed_flow_ids: null },
      ],
    });
    expect(
      (
        await getWorkspaceOrigin(disabled, {
          accountId: "acct-1",
          flowId: "flow-1",
          runId: "run-1",
          eventName: "Lead",
        })
      ).reason,
    ).toBe("disabled");

    const locked = baseDb({
      meta_crm_events: [sentEvent()],
      meta_crm_config: [
        { account_id: "acct-1", enabled: true, dataset_id: Y, access_token: encrypt("tok"), allowed_flow_ids: [] },
      ],
    });
    expect(
      (
        await getWorkspaceOrigin(locked, {
          accountId: "acct-1",
          flowId: "flow-1",
          runId: "run-1",
          eventName: "Lead",
        })
      ).reason,
    ).toBe("table_not_selected");
  });

  it("run_not_found and no_meta_lead fail closed", async () => {
    const db = baseDb({ meta_crm_events: [sentEvent()] });
    expect(
      (
        await getWorkspaceOrigin(db, {
          accountId: "acct-1",
          flowId: "flow-1",
          runId: "missing",
          eventName: "Lead",
        })
      ).reason,
    ).toBe("run_not_found");

    const noLead = baseDb({
      meta_crm_events: [sentEvent()],
      meta_lead_submissions: [],
    });
    expect(
      (
        await getWorkspaceOrigin(noLead, {
          accountId: "acct-1",
          flowId: "flow-1",
          runId: "run-1",
          eventName: "Lead",
        })
      ).reason,
    ).toBe("no_meta_lead");
  });

  it("preserves original timestamp and transition (never fabricated)", async () => {
    const db = baseDb({
      meta_crm_events: [
        sentEvent({
          from_quality: "Interested",
          to_quality: "Qualified",
          event_name: "Qualified",
          event_time: "2026-03-04T05:06:07.000Z",
        }),
      ],
    });
    const out = await getWorkspaceOrigin(db, {
      accountId: "acct-1",
      flowId: "flow-1",
      runId: "run-1",
      eventName: "Qualified",
    });
    expect(out.info?.eventTime).toBe("2026-03-04T05:06:07.000Z");
    expect(out.info?.fromQuality).toBe("Interested");
    expect(out.info?.toQuality).toBe("Qualified");
  });

  it("legacy InterestedLead history seeds canonical Interested for Y", async () => {
    const db = baseDb({
      meta_crm_events: [
        sentEvent({
          event_name: "InterestedLead",
          from_quality: "Lead",
          to_quality: "Interested Lead",
        }),
      ],
    });
    const out = await getWorkspaceOrigin(db, {
      accountId: "acct-1",
      flowId: "flow-1",
      runId: "run-1",
      eventName: "Interested",
    });
    expect(out.eligible).toBe(true);
    expect(out.info?.originalEventId).toBe("evt-1");
  });
});
