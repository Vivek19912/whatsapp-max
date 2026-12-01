// POST/GET /api/integrations/meta-crm/replays — replay endpoint contracts.
//
// Thin-handler tests: auth gating, validation, delegation to the
// replay library, and prompt-drain scheduling. No Meta calls, no
// real DB — the library itself is covered in replays.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

import { prepareDeliveryPreview } from "@/lib/meta-crm/delivery-preview";

const h = vi.hoisted(() => ({
  role: "admin" as string,
  accountId: "acct-1",
  userId: "admin-1",
  eligibility: null as null | Record<string, unknown>,
  enqueue: null as null | Record<string, unknown>,
  scheduled: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/auth/account", () => ({
  getCurrentAccount: async () => {
    if (h.role !== "admin" && h.role !== "agent" && h.role !== "owner") {
      throw Object.assign(new Error("Forbidden"), { status: 403 });
    }
    return { supabase: {}, accountId: h.accountId, userId: h.userId, role: h.role };
  },
  requireRole: async (need: string) => {
    const rank: Record<string, number> = { viewer: 1, agent: 2, admin: 3, owner: 4 };
    if ((rank[h.role] ?? 0) < (rank[need] ?? 99)) {
      throw Object.assign(new Error("Forbidden"), { status: 403 });
    }
    return { supabase: {}, accountId: h.accountId, userId: h.userId, role: h.role };
  },
  toErrorResponse: (err: unknown) =>
    Response.json(
      { error: err instanceof Error ? err.message : "error" },
      { status: (err as { status?: number })?.status ?? 500 },
    ),
}));

vi.mock("@/lib/flows/admin-client", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data:
                table === "meta_crm_events"
                  ? { flow_run_id: "run-1", event_time: "2026-11-22T10:00:00.000Z" }
                  : null,
              error: null,
            }),
          }),
        }),
      }),
    }),
  }),
}));

vi.mock("@/lib/meta-crm/matching", () => ({
  resolveLeadMatchHashes: async () => ({ em: [], ph: [], emailInvalid: false, phoneInvalid: false }),
}));

vi.mock("@/lib/meta-crm/replays", () => ({
  getReplayEligibility: async (...args: unknown[]) => {
    void args;
    if (!h.eligibility) throw new Error("eligibility not stubbed");
    return h.eligibility;
  },
  enqueueReplay: async (...args: unknown[]) => {
    void args;
    if (!h.enqueue) throw new Error("enqueue not stubbed");
    return h.enqueue;
  },
}));

vi.mock("@/lib/meta-crm/trigger", () => ({
  scheduleReplayDrainSoon: (opts: unknown) => {
    h.scheduled.push(opts as Record<string, unknown>);
  },
}));

const { GET, POST } = await import("./route");

const getUrl = (q: string) => new Request(`https://app.test/api/integrations/meta-crm/replays?${q}`);
const postBody = (body: unknown) =>
  new Request("https://app.test/api/integrations/meta-crm/replays", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  h.role = "admin";
  h.accountId = "acct-1";
  h.userId = "admin-1";
  h.eligibility = null;
  h.enqueue = null;
  h.scheduled = [];
});

describe("GET /api/integrations/meta-crm/replays", () => {
  it("returns eligibility details for one historical event", async () => {
    h.eligibility = {
      eligible: true,
      reason: null,
      message: "Ready",
      info: { originalEventId: "evt-1", destinationDatasetId: "DS2" },
    };
    const res = await GET(getUrl("original_event_id=evt-1"));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; eligible: boolean };
    expect(json.ok).toBe(true);
    expect(json.eligible).toBe(true);
  });

  it("requires original_event_id", async () => {
    expect((await GET(getUrl(""))).status).toBe(400);
  });
});

describe("POST /api/integrations/meta-crm/replays", () => {
  const OCCURRENCE = "2026-11-22T10:00:00.000Z";
  function replayToken() {
    return prepareDeliveryPreview({
      kind: "replay",
      accountId: "acct-1",
      datasetId: "DS2",
      eventName: "Qualified",
      eventTimeIso: OCCURRENCE,
      metaLeadId: "1133748386126059",
      match: { em: [], ph: [] },
      originalEventId: "evt-1",
    });
  }
  function eligibleStub(token: ReturnType<typeof prepareDeliveryPreview>) {
    return {
      eligible: true,
      reason: null,
      message: "Ready",
      info: {
        originalEventId: "evt-1",
        eventName: "Qualified",
        fromQuality: "Lead",
        toQuality: "Qualified",
        eventTime: OCCURRENCE,
        metaLeadId: "1133748386126059",
        originalDatasetId: "DS1",
        destinationDatasetId: "DS2",
        originalStatus: "sent",
        originalSentAt: null,
        status: null,
        sentAt: null,
      },
      payloadPreview: {
        requestBody: token.requestBody,
        payloadHash: token.payloadHash,
        previewToken: token.previewToken,
        deliveryType: "Replay",
        eventTime: token.eventTime,
        expiresAt: token.expiresAt,
      },
    };
  }

  it("enqueues exactly one replay and schedules its prompt drain", async () => {
    const token = replayToken();
    h.eligibility = eligibleStub(token);
    h.enqueue = { enqueued: true, replayId: "replay-9", deduplicated: false };
    const res = await POST(postBody({ original_event_id: "evt-1", preview_token: token.previewToken }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; queued: boolean; replayId: string };
    expect(json).toMatchObject({ ok: true, queued: true, replayId: "replay-9" });
    expect(h.scheduled).toHaveLength(1);
    expect(h.scheduled[0]).toMatchObject({ accountId: "acct-1", replayIds: ["replay-9"] });
  });

  it("refuses to submit without a preview token (no payload seen, no write)", async () => {
    h.eligibility = { eligible: true, reason: null, message: "Ready", info: {}, payloadPreview: null };
    h.enqueue = { enqueued: true, replayId: "replay-9", deduplicated: false };
    const res = await POST(postBody({ original_event_id: "evt-1" }));
    expect(res.status).toBe(400);
    expect(h.scheduled).toHaveLength(0);
  });

  it("rejects ineligible resubmissions without scheduling a drain", async () => {
    h.eligibility = { eligible: false, reason: "already_sent", message: "Already sent.", info: null, payloadPreview: null };
    const res = await POST(
      postBody({ original_event_id: "evt-1", preview_token: replayToken().previewToken }),
    );
    expect(res.status).toBe(400);
    expect(h.scheduled).toHaveLength(0);
  });

  it("requires the admin role", async () => {
    h.role = "viewer";
    expect((await POST(postBody({ original_event_id: "evt-1" }))).status).toBe(403);
  });
});
