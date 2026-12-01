// Transition confirm gate — verifyTransitionTokenForSave contracts.
//
// The save route calls this BEFORE writing anything: the signed
// token must verify and the live state must still equal the
// previewed inputs. Any drift fails closed (400 invalid, 409
// stale, 410 expired) with zero writes. Uses an in-memory double;
// no Meta, no tokens in assertions.

import { describe, expect, it } from "vitest";

import { prepareDeliveryPreview } from "./delivery-preview";
import { encrypt } from "@/lib/whatsapp/encryption";
import { verifyTransitionTokenForSave } from "./preview";

type Row = Record<string, unknown>;

function makeDb(seed: Record<string, Row[]>) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  const chain = (table: string, filters: Array<[string, unknown]> = []): unknown => {
    const api: Record<string, (...a: never[]) => unknown> = {
      select: () => chain(table, filters),
      eq: (c: string, v: unknown) => chain(table, [...filters, [c, v]]),
      maybeSingle: async () => ({
        data: (tables[table] ?? []).find((r) => filters.every(([c, v]) => r[c] === v)) ?? null,
        error: null,
      }),
    };
    return api;
  };
  return {
    from: (table: string) => ({ select: () => chain(table) }),
  } as never;
}

const ACCOUNT = "acct-1";
const FLOW = "flow-1";
const RUN = "run-1";
const DATASET = "1830596054845292";
const LEAD = "1176464514919762";
const OCCURRENCE = "2026-11-22T10:00:00.000Z";

function seedDb(over: { contactEmail?: string | null; datasetId?: string | null; enabled?: boolean } = {}) {
  const { contactEmail = null, datasetId = DATASET, enabled = true } = over;
  return makeDb({
    meta_crm_config: [
      {
        account_id: ACCOUNT,
        enabled,
        dataset_id: datasetId,
        access_token: encrypt("CRM_TOKEN_dedicated"),
      },
    ],
    meta_lead_submissions: [
      { account_id: ACCOUNT, flow_run_id: RUN, meta_lead_id: LEAD },
    ],
    flow_runs: [{ id: RUN, account_id: ACCOUNT, contact_id: contactEmail ? "c-1" : null }],
    contacts: contactEmail
      ? [{ id: "c-1", account_id: ACCOUNT, email: contactEmail, phone: null }]
      : [],
    workspace_values: [],
    meta_crm_events: [],
  });
}

function transitionToken(o: {
  stored?: string;
  fromQuality?: string;
  occurrence?: string;
  datasetId?: string;
  matchEm?: string[];
} = {}) {
  const {
    stored = "Qualified",
    fromQuality = "Interested",
    occurrence = OCCURRENCE,
    datasetId = DATASET,
    matchEm = [],
  } = o;
  return prepareDeliveryPreview({
    kind: "transition",
    accountId: ACCOUNT,
    datasetId,
    eventName: "Qualified",
    eventTimeIso: occurrence,
    metaLeadId: LEAD,
    match: { em: matchEm, ph: [] },
    fromQuality,
    toQuality: stored,
    flowId: FLOW,
    runId: RUN,
  }).previewToken;
}

describe("verifyTransitionTokenForSave", () => {
  async function rejectionOf(
    promise: Promise<unknown>,
  ): Promise<Error & { status?: number; code?: string }> {
    try {
      await promise;
    } catch (e) {
      return e as Error & { status?: number; code?: string };
    }
    throw new Error("expected the confirm gate to reject");
  }

  it("confirms identical state and returns the exact previewed body", async () => {
    const db = seedDb();
    const out = await verifyTransitionTokenForSave(db, {
      accountId: ACCOUNT,
      flowId: FLOW,
      runId: RUN,
      stored: "Qualified",
      previous: "Interested",
      previewToken: transitionToken(),
    });
    expect(out.eventName).toBe("Qualified");
    expect(out.datasetId).toBe(DATASET);
    expect(out.confirmedBody.data).toHaveLength(1);
    expect(out.confirmedBody.data[0]).toMatchObject({
      event_name: "Qualified",
      user_data: { lead_id: LEAD },
    });
    expect(out.claims.payloadHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects a missing token before any state is read", async () => {
    const db = seedDb();
    const err = await rejectionOf(
      verifyTransitionTokenForSave(db, {
        accountId: ACCOUNT,
        flowId: FLOW,
        runId: RUN,
        stored: "Qualified",
        previous: "Interested",
        previewToken: "",
      }),
    );
    expect(String(err.message)).toContain("preview token");
  });

  it("rejects a changed candidate status (400, save must not happen)", async () => {
    const db = seedDb();
    const err = await rejectionOf(
      verifyTransitionTokenForSave(db, {
        accountId: ACCOUNT,
        flowId: FLOW,
        runId: RUN,
        stored: "Booked",
        previous: "Interested",
        previewToken: transitionToken(),
      }),
    );
    expect(err.status).toBe(400);
  });

  it("rejects a moved previous value (409 stale)", async () => {
    const db = seedDb();
    const err = await rejectionOf(
      verifyTransitionTokenForSave(db, {
        accountId: ACCOUNT,
        flowId: FLOW,
        runId: RUN,
        stored: "Qualified",
        previous: "Booked",
        previewToken: transitionToken(),
      }),
    );
    expect(err.status).toBe(409);
    expect(err.code).toBe("stale_preview");
  });

  it("rejects a dataset switch between preview and confirm (409 stale)", async () => {
    const db = seedDb({ datasetId: "9999999999999999" });
    const err = await rejectionOf(
      verifyTransitionTokenForSave(db, {
        accountId: ACCOUNT,
        flowId: FLOW,
        runId: RUN,
        stored: "Qualified",
        previous: "Interested",
        previewToken: transitionToken(),
      }),
    );
    expect(err.status).toBe(409);
  });

  it("rejects contact edits that change the matching hashes (409 stale)", async () => {
    // Preview was taken with no contact email; the contact is then edited.
    const db = seedDb({ contactEmail: "new@example.com" });
    const err = await rejectionOf(
      verifyTransitionTokenForSave(db, {
        accountId: ACCOUNT,
        flowId: FLOW,
        runId: RUN,
        stored: "Qualified",
        previous: "Interested",
        previewToken: transitionToken(),
      }),
    );
    expect(err.status).toBe(409);
    expect(err.code).toBe("stale_preview");
  });

  it("accepts unchanged matching hashes resolved at confirm time", async () => {
    const { sha256Hex } = await import("./matching");
    const em = sha256Hex("buyer@example.com");
    const db = seedDb({ contactEmail: "buyer@example.com" });
    const out = await verifyTransitionTokenForSave(db, {
      accountId: ACCOUNT,
      flowId: FLOW,
      runId: RUN,
      stored: "Qualified",
      previous: "Interested",
      previewToken: transitionToken({ matchEm: [em] }),
    });
    expect(out.confirmedBody.data[0].user_data.em).toEqual([em]);
  });
});
