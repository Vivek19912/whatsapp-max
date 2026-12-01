// Meta CRM delivery preview integrity — prepare → preview →
// confirm → submit contracts.
//
// Pure unit tests (no DB, no Meta): token round-trips, tamper and
// expiry rejection, preview-vs-actual byte equality through the
// shared builder, drift detection, and wire-format preservation
// (numeric-when-safe lead_id, exact snapshot bytes).

import { describe, expect, it } from "vitest";

import {
  assertPreviewFresh,
  canonicalWireJson,
  deliveryTypeForKind,
  formatWireJson,
  hashRequestBody,
  hashRequestBodyAsStored,
  issuePreviewTokenForBody,
  prepareDeliveryPreview,
  previewEndpointFor,
  verifyDeliveryPreviewToken,
} from "./delivery-preview";
import {
  buildCrmEventPayload,
  buildCrmRequestBody,
  serializeCrmRequestBody,
} from "./lead-quality";

const BASE = {
  accountId: "acct-1",
  datasetId: "1830596054845292",
  eventName: "Qualified" as const,
  eventTimeIso: "2026-11-22T10:00:00.000Z",
  metaLeadId: "1176464514919762",
  match: { em: [], ph: [] as string[] },
};

function transitionToken(overrides: Record<string, unknown> = {}) {
  return prepareDeliveryPreview({
    kind: "transition",
    ...BASE,
    ...(overrides as Partial<typeof BASE>),
  });
}

describe("prepare → verify round-trip", () => {
  it("issues a verifiable token binding every input", () => {
    const prepared = transitionToken();
    expect(typeof prepared.previewToken).toBe("string");
    expect(prepared.previewToken).toContain(".");
    expect(prepared.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    const claims = verifyDeliveryPreviewToken(prepared.previewToken, {
      accountId: "acct-1",
      expectedKinds: ["transition"],
    });
    expect(claims).toMatchObject({
      kind: "transition",
      accountId: "acct-1",
      datasetId: BASE.datasetId,
      eventName: "Qualified",
      eventTimeIso: BASE.eventTimeIso,
      metaLeadId: BASE.metaLeadId,
      payloadHash: prepared.payloadHash,
    });
    expect(claims.exp).toBeGreaterThan(claims.iat);
  });

  it("rejects tampered tokens without leaking internals", () => {
    const prepared = transitionToken();
    const [body, sig] = prepared.previewToken.split(".");
    // Flip one character of the signed body.
    const tampered = `${body.slice(0, 10)}${body[10] === "A" ? "B" : "A"}${body.slice(11)}.${sig}`;
    const err = (() => {
      try {
        verifyDeliveryPreviewToken(tampered, { accountId: "acct-1", expectedKinds: ["transition"] });
        return null;
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err).not.toBeNull();
    expect(String(err?.message)).toContain("preview token");
    // Garbage is rejected the same way.
    expect(() =>
      verifyDeliveryPreviewToken("not-a-token", { accountId: "acct-1", expectedKinds: ["transition"] }),
    ).toThrow();
  });

  it("rejects foreign workspaces, wrong kinds, and expired tokens", () => {
    const prepared = transitionToken();
    // Wrong workspace.
    expect(() =>
      verifyDeliveryPreviewToken(prepared.previewToken, { accountId: "acct-2", expectedKinds: ["transition"] }),
    ).toThrow(/different workspace/);
    // Wrong delivery kind.
    expect(() =>
      verifyDeliveryPreviewToken(prepared.previewToken, { accountId: "acct-1", expectedKinds: ["replay"] }),
    ).toThrow(/not valid for this delivery/);
    // Expired.
    expect(() =>
      verifyDeliveryPreviewToken(prepared.previewToken, {
        accountId: "acct-1",
        expectedKinds: ["transition"],
        nowMs: prepared.expiresAt + 1000,
      }),
    ).toThrow(/expired/);
    // Missing token asks for a fresh preview.
    expect(() =>
      verifyDeliveryPreviewToken("", { accountId: "acct-1", expectedKinds: ["transition"] }),
    ).toThrow(/preview first/);
  });

  it("labels every delivery kind for the confirmation dialog", () => {
    expect(deliveryTypeForKind("transition")).toBe("Status change");
    expect(deliveryTypeForKind("ledger-first")).toBe("First delivery");
    expect(deliveryTypeForKind("replay")).toBe("Replay");
    expect(deliveryTypeForKind("retry-ledger")).toBe("Retry");
    expect(deliveryTypeForKind("retry-replay")).toBe("Retry");
  });

  it("shows a safe endpoint without credentials", () => {
    const endpoint = previewEndpointFor("1830596054845292");
    expect(endpoint).toBe("POST https://graph.facebook.com/v27.0/1830596054845292/events");
    expect(endpoint).not.toContain("Bearer");
    expect(endpoint).not.toContain("token");
  });
});

describe("preview-vs-actual byte equality", () => {
  it("prepares the identical body the shared builder produces", () => {
    const prepared = transitionToken();
    const expected = buildCrmRequestBody(
      buildCrmEventPayload({
        eventName: "Qualified",
        eventTimeIso: BASE.eventTimeIso,
        metaLeadId: BASE.metaLeadId,
        match: { em: [], ph: [] },
      }),
    );
    expect(prepared.requestBody).toEqual(expected);
    expect(prepared.payloadHash).toBe(hashRequestBody(expected));
  });

  it("assertPreviewFresh accepts identical state and rejects any drift", () => {
    const prepared = transitionToken();
    const claims = verifyDeliveryPreviewToken(prepared.previewToken, {
      accountId: "acct-1",
      expectedKinds: ["transition"],
    });
    const same = {
      claims,
      eventName: "Qualified" as const,
      eventTimeIso: BASE.eventTimeIso,
      metaLeadId: BASE.metaLeadId,
      datasetId: BASE.datasetId,
      match: { em: [], ph: [] as string[] },
    };
    expect(assertPreviewFresh(same)).toEqual(prepared.requestBody);
    // Any drift — matching data, occurrence, dataset, event — fails closed.
    expect(() =>
      assertPreviewFresh({ ...same, match: { em: ["abc"], ph: [] } }),
    ).toThrow(/preview changed/);
    expect(() =>
      assertPreviewFresh({ ...same, eventTimeIso: "2026-11-23T10:00:00.000Z" }),
    ).toThrow(/preview changed/);
    expect(() =>
      assertPreviewFresh({ ...same, datasetId: "999" }),
    ).toThrow(/preview changed/);
    expect(() =>
      assertPreviewFresh({ ...same, eventName: "Booked" as const }),
    ).toThrow(/preview changed/);
  });

  it("issuePreviewTokenForBody binds prebuilt bytes (retry of confirmed snapshots)", () => {
    const body = buildCrmRequestBody(
      buildCrmEventPayload({
        eventName: "Qualified",
        eventTimeIso: BASE.eventTimeIso,
        metaLeadId: BASE.metaLeadId,
        match: { em: ["emhash"], ph: [] },
      }),
    );
    const wireHash = hashRequestBody(body);
    const { previewToken } = issuePreviewTokenForBody({
      kind: "retry-ledger",
      accountId: "acct-1",
      datasetId: BASE.datasetId,
      eventName: "Qualified",
      eventTimeIso: BASE.eventTimeIso,
      metaLeadId: BASE.metaLeadId,
      matchEm: ["emhash"],
      matchPh: [],
      payloadHash: wireHash,
      eventTime: body.data[0].event_time,
      rowId: "evt-1",
    });
    const claims = verifyDeliveryPreviewToken(previewToken, {
      accountId: "acct-1",
      expectedKinds: ["retry-ledger"],
    });
    expect(claims.payloadHash).toBe(wireHash);
    expect(claims.matchEm).toEqual(["emhash"]);
    expect(claims.rowId).toBe("evt-1");
  });
});

describe("wire format preservation", () => {
  it("serializes safe lead ids as JSON numbers and huge ones as exact strings", () => {
    // 16 digits: exactly representable — Meta's documented integer form.
    const small = buildCrmRequestBody(
      buildCrmEventPayload({
        eventName: "Lead",
        eventTimeIso: BASE.eventTimeIso,
        metaLeadId: "1176464514919762",
        match: {},
      }),
    );
    expect(serializeCrmRequestBody(small)).toContain('"lead_id":1176464514919762');
    expect(formatWireJson(small)).toContain('"lead_id": 1176464514919762');
    // 20 digits: beyond the safe integer range — exact digit string,
    // never rounded by float precision.
    const big = buildCrmRequestBody(
      buildCrmEventPayload({
        eventName: "Lead",
        eventTimeIso: BASE.eventTimeIso,
        metaLeadId: "99999999999999999999",
        match: {},
      }),
    );
    expect(serializeCrmRequestBody(big)).toContain('"lead_id":"99999999999999999999"');
    expect(formatWireJson(big)).toContain('"lead_id": "99999999999999999999"');
  });

  it("pretty display preserves the exact transmitted bytes", () => {
    const body = buildCrmRequestBody(
      buildCrmEventPayload({
        eventName: "Qualified",
        eventTimeIso: BASE.eventTimeIso,
        metaLeadId: BASE.metaLeadId,
        match: { em: ["e"], ph: ["p"] },
      }),
    );
    // Re-parsing the pretty display yields the wire-identical object.
    const displayed = JSON.parse(formatWireJson(body)) as unknown;
    expect(displayed).toEqual(JSON.parse(serializeCrmRequestBody(body)) as unknown);
    expect(hashRequestBody(body)).toBe(hashRequestBody(JSON.parse(serializeCrmRequestBody(body)) as typeof body));
  });

  it("canonical hash is stable across key order (PostgreSQL JSONB normalizes order)", () => {
    const body = buildCrmRequestBody(
      buildCrmEventPayload({
        eventName: "Qualified",
        eventTimeIso: BASE.eventTimeIso,
        metaLeadId: BASE.metaLeadId,
        match: { em: ["e"], ph: ["p"] },
      }),
    );
    // Simulate the PG JSONB round-trip: keys reordered (length, then bytewise).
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
    const reordered = pgOrder(JSON.parse(serializeCrmRequestBody(body)) as unknown);
    expect(JSON.stringify(reordered)).not.toBe(serializeCrmRequestBody(body));
    // Canonical bytes — and therefore the integrity hash — are identical.
    expect(canonicalWireJson(reordered as typeof body)).toBe(canonicalWireJson(body));
    expect(hashRequestBody(reordered as typeof body)).toBe(hashRequestBody(body));
    // The legacy hash re-emits builder-order bytes, so it recognizes
    // the confirm-time hash however the row round-tripped storage.
    // (Before the fix this order-sensitive hash was the ONLY check —
    // that mismatch is exactly the production incident.)
    expect(hashRequestBodyAsStored(reordered as typeof body)).toBe(hashRequestBodyAsStored(body));
    expect(hashRequestBodyAsStored(body)).not.toBe(hashRequestBody(body));
  });

  it("orderAsBuilt reproduces builder emission order from any key order", async () => {
    const { orderAsBuilt } = await import("./lead-quality");
    const body = buildCrmRequestBody(
      buildCrmEventPayload({
        eventName: "Qualified",
        eventTimeIso: BASE.eventTimeIso,
        metaLeadId: BASE.metaLeadId,
        match: { em: ["e"], ph: ["p"] },
      }),
    );
    const reversed = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(reversed);
      if (v !== null && typeof v === "object") {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(v as Record<string, unknown>).reverse()) {
          out[k] = reversed((v as Record<string, unknown>)[k]);
        }
        return out;
      }
      return v;
    };
    const shuffledBody = reversed(
      JSON.parse(JSON.stringify(body)) as unknown,
    ) as typeof body;
    expect(JSON.stringify(shuffledBody)).not.toBe(serializeCrmRequestBody(body));
    expect(serializeCrmRequestBody(orderAsBuilt(shuffledBody))).toBe(serializeCrmRequestBody(body));
  });

  it("describeCrmRequestBodyIssue names the failing check without values", async () => {
    const { describeCrmRequestBodyIssue } = await import("./lead-quality");
    expect(describeCrmRequestBodyIssue(null)).toBe("body must be an object");
    expect(describeCrmRequestBodyIssue({ data: [] })).toBe("data must wrap exactly one event");
    expect(describeCrmRequestBodyIssue({ data: [{ event_name: "Bogus" }] })).toBe(
      "event_name must be a canonical CRM event",
    );
    const body = buildCrmRequestBody(
      buildCrmEventPayload({
        eventName: "Qualified",
        eventTimeIso: BASE.eventTimeIso,
        metaLeadId: BASE.metaLeadId,
        match: { em: [], ph: [] },
      }),
    );
    expect(describeCrmRequestBodyIssue(body)).toBeNull();
    const tampered = JSON.parse(JSON.stringify(body)) as typeof body;
    (tampered.data[0].user_data as { lead_id: string }).lead_id = "not-digits";
    expect(describeCrmRequestBodyIssue(tampered)).toBe("user_data.lead_id must be a digit string");
  });
});
