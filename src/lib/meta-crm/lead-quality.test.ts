// Meta CRM lead-quality — mapping + payload contracts.
//
// Pins: exact five-event mapping (case-insensitive), legacy/unmapped
// values never map, all five states explicitly selectable, payload uses
// system_generated + user_data.lead_id, no event_id, invalid
// inputs throw without touching the network.

import { describe, expect, it, vi } from "vitest";

import {
  CRM_EVENT_NAMES,
  CRM_EVENT_SOURCE,
  CRM_LEAD_EVENT_SOURCE,
  INITIAL_LEAD_OUTBOUND_EVENT,
  LEAD_QUALITY_OPTIONS,
  LEAD_QUALITY_TOOLTIP,
  buildCrmEventPayload,
  buildCrmEventsUrl,
  buildCrmRequestBody,
  canonicalEquivalents,
  describeCrmRequestBodyIssue,
  isCrmEventName,
  isKnownCrmEventName,
  isSafeJsonInteger,
  isSendableEventName,
  leadQualityToEvent,
  legacyEventToDisplay,
  normalizeInitialEventName,
  parseCrmRequestBody,
  resolveOutboundEventName,
  sendCrmEvent,
  serializeCrmRequestBody,
  toCanonicalEventName,
  validateMetaLeadId,
} from "./lead-quality";
import { MetaCrmError } from "./datasets";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("leadQualityToEvent", () => {
  it("maps the five canonical display values to exact Meta event names", () => {
    expect(leadQualityToEvent("Lead")).toBe("Lead");
    expect(leadQualityToEvent("Interested")).toBe("Interested");
    expect(leadQualityToEvent("Qualified")).toBe("Qualified");
    expect(leadQualityToEvent("Booked")).toBe("Booked");
    expect(leadQualityToEvent("Junk")).toBe("Junk");
    // Legacy display values map forward without a DB rewrite.
    expect(leadQualityToEvent("Interested Lead")).toBe("Interested");
    expect(leadQualityToEvent("Qualified Lead")).toBe("Qualified");
    expect(leadQualityToEvent("Booking Confirmed")).toBe("Booked");
    // Disqualified is never equated with Junk.
    expect(leadQualityToEvent("Disqualified Lead")).toBeNull();
  });

  it("matches case-insensitively with whitespace tolerance", () => {
    expect(leadQualityToEvent("  qualified ")).toBe("Qualified");
    expect(leadQualityToEvent("BOOKED")).toBe("Booked");
    expect(leadQualityToEvent("  Interested LEAD ")).toBe("Interested");
  });

  it("never maps legacy, empty, or unknown values", () => {
    for (const bad of ["Hot", "Warm", "Cold", "Fake", "Contacted", "Disqualified Lead", "", "  ", null, undefined, 42]) {
      expect(leadQualityToEvent(bad as string | null)).toBeNull();
    }
  });

  it("keeps exactly five canonical options in order with exact event names", () => {
    expect([...CRM_EVENT_NAMES]).toEqual([
      "Lead",
      "Interested",
      "Qualified",
      "Booked",
      "Junk",
    ]);
    expect([...LEAD_QUALITY_OPTIONS]).toEqual([
      "Lead",
      "Interested",
      "Qualified",
      "Booked",
      "Junk",
    ]);
    expect(LEAD_QUALITY_OPTIONS).not.toContain("Booking Confirmed");
    expect(LEAD_QUALITY_OPTIONS).not.toContain("Interested Lead");
    expect(LEAD_QUALITY_OPTIONS).not.toContain("Qualified Lead");
    // Every send is manual, so the initial state is explicitly
    // selectable — saving it can never duplicate an auto-event.
    expect(LEAD_QUALITY_OPTIONS).toContain("Lead");
    expect(LEAD_QUALITY_TOOLTIP.length).toBeGreaterThan(20);
  });

  it("retains legacy identifiers for history only (never for new sends)", () => {
    expect(isCrmEventName("InterestedLead")).toBe(false);
    expect(isCrmEventName("QualifiedLead")).toBe(false);
    expect(isCrmEventName("BookingConfirmed")).toBe(false);
    expect(isKnownCrmEventName("InterestedLead")).toBe(true);
    expect(isKnownCrmEventName("BookingConfirmed")).toBe(true);
    expect(toCanonicalEventName("InterestedLead")).toBe("Interested");
    expect(toCanonicalEventName("QualifiedLead")).toBe("Qualified");
    expect(toCanonicalEventName("BookingConfirmed")).toBe("Booked");
    expect(toCanonicalEventName("DisqualifiedLead")).toBeNull();
    expect(legacyEventToDisplay("InterestedLead")).toBe("Interested");
    expect(legacyEventToDisplay("BookingConfirmed")).toBe("Booked");
    expect(legacyEventToDisplay("DisqualifiedLead")).toBe("Disqualified Lead");
    expect(canonicalEquivalents("Interested")).toEqual(["Interested", "InterestedLead"]);
    expect(canonicalEquivalents("Booked")).toEqual(["Booked", "BookingConfirmed"]);
  });
});

describe("buildCrmEventPayload", () => {
  it("builds a CRM payload with system_generated + lead_id + required custom_data and NO event_id", () => {
    const payload = buildCrmEventPayload({
      eventName: "Qualified",
      eventTimeIso: "2026-11-22T10:00:00.000Z",
      metaLeadId: "123456789012345",
    });
    expect(payload).toEqual({
      event_name: "Qualified",
      event_time: Math.floor(Date.parse("2026-11-22T10:00:00.000Z") / 1000),
      action_source: "system_generated",
      user_data: { lead_id: "123456789012345" },
      custom_data: { lead_event_source: "Leadfix", event_source: "crm" },
    });
    expect(payload).not.toHaveProperty("event_id");
  });

  it("identifies the CRM to Meta as Leadfix with event_source crm", () => {
    expect(CRM_LEAD_EVENT_SOURCE).toBe("Leadfix");
    expect(CRM_EVENT_SOURCE).toBe("crm");
    const payload = buildCrmEventPayload({
      eventName: "Lead",
      eventTimeIso: "2026-11-22T10:00:00.000Z",
      metaLeadId: "123456789012345",
    });
    expect(payload.custom_data).toEqual({
      lead_event_source: "Leadfix",
      event_source: "crm",
    });
    const wire = serializeCrmRequestBody(buildCrmRequestBody(payload));
    expect(wire).toContain('"lead_event_source":"Leadfix"');
    expect(wire).not.toContain("WhatsApp Max");
  });

  it("omits event_id for all five canonical events", () => {
    const cases: Array<[string, "Lead" | "Interested" | "Qualified" | "Booked" | "Junk"]> = [
      ["Lead", "Lead"],
      ["Interested", "Interested"],
      ["Qualified", "Qualified"],
      ["Booked", "Booked"],
      ["Junk", "Junk"],
    ];
    for (const [, eventName] of cases) {
      const payload = buildCrmEventPayload({
        eventName,
        eventTimeIso: "2026-11-22T10:00:00.000Z",
        metaLeadId: "1176464514919762",
        match: { em: ["aaa"], ph: ["bbb"] },
      });
      expect(payload.event_name).toBe(eventName);
      expect(payload).not.toHaveProperty("event_id");
      const wire = JSON.parse(serializeCrmRequestBody(buildCrmRequestBody(payload)));
      expect(wire.data).toHaveLength(1);
      expect(wire.data[0]).not.toHaveProperty("event_id");
    }
  });

  it("refuses fabricated times and missing lead ids", () => {
    expect(() =>
      buildCrmEventPayload({
        eventName: "Lead",
        eventTimeIso: "not-a-date",
        metaLeadId: "123",
      }),
    ).toThrow(MetaCrmError);
    expect(() =>
      buildCrmEventPayload({
        eventName: "Lead",
        eventTimeIso: "2026-11-22T10:00:00.000Z",
        metaLeadId: "   ",
      }),
    ).toThrow(MetaCrmError);
  });

  it("rejects non-numeric, substituted, or over-long lead ids (never coerced)", () => {
    for (const bad of ["LEAD1", "FORM-99", "12ab34", "", "1".repeat(21)]) {
      expect(() => validateMetaLeadId(bad)).toThrow(MetaCrmError);
      expect(() =>
        buildCrmEventPayload({
          eventName: "Lead",
          eventTimeIso: "2026-11-22T10:00:00.000Z",
          metaLeadId: bad,
        }),
      ).toThrow(MetaCrmError);
    }
    expect(validateMetaLeadId("  1176464514919762  ")).toBe("1176464514919762");
  });

  it("rejects future event times (occurrence only, never the future)", () => {
    expect(() =>
      buildCrmEventPayload({
        eventName: "Qualified",
        eventTimeIso: new Date(Date.now() + 60 * 60_000).toISOString(),
        metaLeadId: "1176464514919762",
      }),
    ).toThrow(MetaCrmError);
  });

  it("includes pre-hashed match data when provided, omits it otherwise", () => {
    const withMatch = buildCrmEventPayload({
      eventName: "Qualified",
      eventTimeIso: "2026-11-22T10:00:00.000Z",
      metaLeadId: "1176464514919762",
      match: { em: ["aaa"], ph: ["bbb"] },
    });
    expect(withMatch.user_data).toEqual({
      lead_id: "1176464514919762",
      em: ["aaa"],
      ph: ["bbb"],
    });
    const without = buildCrmEventPayload({
      eventName: "Lead",
      eventTimeIso: "2026-11-22T10:00:00.000Z",
      metaLeadId: "1176464514919762",
    });
    expect(without.user_data).toEqual({ lead_id: "1176464514919762" });
  });

  it("pins the v27.0 events endpoint with the dataset id as text", () => {
    expect(buildCrmEventsUrl("1830596054845292")).toBe(
      "https://graph.facebook.com/v27.0/1830596054845292/events",
    );
  });
});

describe("CRM request body (documented `data` wrapper)", () => {
  it("wraps the event in a top-level data array with all CRM parameters and no event_id", () => {
    const payload = buildCrmEventPayload({
      eventName: "Interested",
      eventTimeIso: "2026-11-22T10:00:00.000Z",
      metaLeadId: "1176464514919762",
    });
    const body = buildCrmRequestBody(payload);
    expect(body).toEqual({
      data: [
        {
          event_name: "Interested",
          event_time: Math.floor(Date.parse("2026-11-22T10:00:00.000Z") / 1000),
          action_source: "system_generated",
          user_data: { lead_id: "1176464514919762" },
          custom_data: { lead_event_source: "Leadfix", event_source: "crm" },
        },
      ],
    });
    expect(body.data[0]).not.toHaveProperty("event_id");
    // The serializer emits exactly-representable ids as JSON numbers
    // (Meta's documented integer type); parsing them back yields the
    // numeric form of the same event.
    const reparsed = parseCrmRequestBody(serializeCrmRequestBody(body));
    expect(reparsed.data[0]).toEqual({
      ...body.data[0],
      user_data: { lead_id: 1176464514919762 },
    });
  });

  it("serializes safe ids as JSON numbers (documented integer type)", () => {
    const payload = buildCrmEventPayload({
      eventName: "Lead",
      eventTimeIso: "2026-11-22T10:00:00.000Z",
      metaLeadId: "1176464514919762",
    });
    expect(isSafeJsonInteger("1176464514919762")).toBe(true);
    const parsed = JSON.parse(serializeCrmRequestBody(buildCrmRequestBody(payload)));
    expect(parsed.data[0].user_data.lead_id).toBe(1176464514919762);
  });

  it("preserves over-range ids as exact strings (never imprecise numbers)", () => {
    const huge = "99999999999999999999";
    expect(isSafeJsonInteger(huge)).toBe(false);
    const parsed = JSON.parse(
      serializeCrmRequestBody(
        buildCrmRequestBody(
          buildCrmEventPayload({
            eventName: "Lead",
            eventTimeIso: "2026-11-22T10:00:00.000Z",
            metaLeadId: huge.slice(0, 20),
          }),
        ),
      ),
    );
    // Exact digits survive; a float conversion would corrupt them.
    expect(parsed.data[0].user_data.lead_id).toBe(huge.slice(0, 20));
    expect(typeof parsed.data[0].user_data.lead_id).toBe("string");
  });

  it("never emits event_id on the wire for any payload", () => {
    const payload = buildCrmEventPayload({
      eventName: "Booked",
      eventTimeIso: "2026-11-22T10:00:00.000Z",
      metaLeadId: "1176464514919762",
      match: { em: ["aaa"], ph: ["bbb"] },
    });
    const wire = String(serializeCrmRequestBody(buildCrmRequestBody(payload)));
    expect(wire).not.toContain("event_id");
    expect(JSON.parse(wire).data[0]).not.toHaveProperty("event_id");
  });
});

describe("sendCrmEvent", () => {
  it("POSTs one event array with Bearer auth", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url: url.toString(), init });
      return jsonResponse({ events_received: 1 });
    }) as unknown as typeof fetch;

    const { response } = await sendCrmEvent({
      datasetId: "1830596054845292",
      accessToken: "USER_TOKEN",
      payload: buildCrmEventPayload({
        eventName: "Lead",
        eventTimeIso: "2026-11-22T10:00:00.000Z",
        metaLeadId: "123",
      }),
      fetchImpl,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://graph.facebook.com/v27.0/1830596054845292/events");
    expect(calls[0].init.method).toBe("POST");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer USER_TOKEN");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.data).toHaveLength(1);
    // No event_id anywhere on the wire — by product decision.
    expect(body.data[0]).not.toHaveProperty("event_id");
    expect(String(calls[0].init.body)).not.toContain("event_id");
    // Documented integer form on the wire for exactly-representable ids.
    expect(body.data[0].user_data.lead_id).toBe(123);
    expect(response).toEqual({ events_received: 1 });
  });

  it("maps Meta #200 to forbidden with codes and never leaks the token", async () => {
    const fetchImpl = (async () =>
      jsonResponse({ error: { message: "No permission.", code: 200, error_subcode: 7 } }, 400)) as unknown as typeof fetch;
    const err = await sendCrmEvent({
      datasetId: "12345",
      accessToken: "SECRET_TOKEN_XYZ",
      payload: buildCrmEventPayload({
        eventName: "Lead",
        eventTimeIso: "2026-11-22T10:00:00.000Z",
        metaLeadId: "123",
      }),
      fetchImpl,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(MetaCrmError);
    expect((err as MetaCrmError).status).toBe(403);
    expect((err as MetaCrmError).metaCode).toBe(200);
    expect(String((err as Error).message)).not.toContain("SECRET_TOKEN_XYZ");
  });

  it("single POST with no retry on network failure", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("boom");
    }) as unknown as typeof fetch;
    const err = await sendCrmEvent({
      datasetId: "12345",
      accessToken: "TOK",
      payload: buildCrmEventPayload({
        eventName: "Lead",
        eventTimeIso: "2026-11-22T10:00:00.000Z",
        metaLeadId: "123",
      }),
      fetchImpl,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(MetaCrmError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("initial Lead outbound mapping", () => {
  it("normalizes the configured initial event name, failing closed to Lead", () => {
    expect(normalizeInitialEventName("initial_lead")).toBe("initial_lead");
    expect(normalizeInitialEventName("Lead")).toBe("Lead");
    expect(normalizeInitialEventName(undefined)).toBe("Lead");
    expect(normalizeInitialEventName(null)).toBe("Lead");
    expect(normalizeInitialEventName("")).toBe("Lead");
    expect(normalizeInitialEventName("INITIAL_LEAD")).toBe("Lead");
    expect(normalizeInitialEventName("Qualified")).toBe("Lead");
    expect(INITIAL_LEAD_OUTBOUND_EVENT).toBe("initial_lead");
  });

  it("resolves only the canonical initial Lead to the outbound name", () => {
    expect(resolveOutboundEventName("Lead", "initial_lead")).toBe("initial_lead");
    expect(resolveOutboundEventName("Lead", "Lead")).toBe("Lead");
    expect(resolveOutboundEventName("Lead")).toBe("Lead");
    expect(resolveOutboundEventName("Lead", null)).toBe("Lead");
    expect(resolveOutboundEventName("Lead", "bogus")).toBe("Lead");
    // Every other canonical event passes through byte-identically.
    for (const name of ["Interested", "Qualified", "Booked", "Junk"] as const) {
      expect(resolveOutboundEventName(name, "initial_lead")).toBe(name);
    }
  });

  it("maps initial_lead back to the canonical Lead everywhere", () => {
    expect(toCanonicalEventName("initial_lead")).toBe("Lead");
    expect(canonicalEquivalents("Lead")).toEqual(["Lead", "initial_lead"]);
    expect(isSendableEventName("initial_lead")).toBe(true);
    expect(isSendableEventName("Lead")).toBe(true);
    expect(isSendableEventName("Bogus")).toBe(false);
    // Internal stage names are unchanged.
    expect(leadQualityToEvent("initial_lead")).toBeNull();
    expect(leadQualityToEvent("Lead")).toBe("Lead");
  });

  it("emits initial_lead on the wire only when opted in, preserving everything else", () => {
    const base = {
      eventTimeIso: "2026-11-22T10:00:00.000Z",
      metaLeadId: "123456789012345",
    } as const;
    const def = buildCrmEventPayload({ eventName: "Lead", ...base });
    expect(def.event_name).toBe("Lead");
    const mapped = buildCrmEventPayload({ eventName: "Lead", initialEventName: "initial_lead", ...base });
    expect(mapped).toEqual({
      ...def,
      event_name: "initial_lead",
    });
    // Non-initial events are untouched even when opted in.
    const q = buildCrmEventPayload({ eventName: "Qualified", initialEventName: "initial_lead", ...base });
    expect(q.event_name).toBe("Qualified");
  });

  it("validates initial_lead payloads and still rejects unknown names", () => {
    const ok = buildCrmRequestBody(
      buildCrmEventPayload({
        eventName: "Lead",
        initialEventName: "initial_lead",
        eventTimeIso: "2026-11-22T10:00:00.000Z",
        metaLeadId: "123456789012345",
      }),
    );
    expect(describeCrmRequestBodyIssue(ok)).toBeNull();
    expect(describeCrmRequestBodyIssue({ data: [{ event_name: "Bogus" }] })).toBe(
      "event_name must be a sendable CRM event",
    );
  });
});
