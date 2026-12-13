// Manual System User token helpers — pure validation, no I/O.

import { describe, expect, it } from "vitest";

import {
  MANUAL_TOKEN_MAX_LENGTH,
  manualInsightsProbeParams,
  manualVerifyErrorMessage,
  normalizeManualActId,
  sanitizeManualToken,
} from "@/lib/meta-ads-analytics/manual";

describe("sanitizeManualToken", () => {
  it("trims pasted tokens", () => {
    expect(sanitizeManualToken("  abc123  ")).toBe("abc123");
  });
  it("rejects blank and non-string input", () => {
    expect(sanitizeManualToken("")).toBeNull();
    expect(sanitizeManualToken("   ")).toBeNull();
    expect(sanitizeManualToken(null)).toBeNull();
    expect(sanitizeManualToken(undefined)).toBeNull();
    expect(sanitizeManualToken(123)).toBeNull();
  });
  it("rejects oversized input", () => {
    expect(sanitizeManualToken("x".repeat(MANUAL_TOKEN_MAX_LENGTH + 1))).toBeNull();
    expect(sanitizeManualToken("x".repeat(MANUAL_TOKEN_MAX_LENGTH))).toBe("x".repeat(MANUAL_TOKEN_MAX_LENGTH));
  });
});

describe("normalizeManualActId", () => {
  it("accepts digits with or without the act_ prefix", () => {
    expect(normalizeManualActId("1234567890")).toBe("act_1234567890");
    expect(normalizeManualActId("act_1234567890")).toBe("act_1234567890");
    expect(normalizeManualActId("  1234567890  ")).toBe("act_1234567890");
  });
  it("rejects invalid IDs", () => {
    expect(normalizeManualActId("")).toBeNull();
    expect(normalizeManualActId("   ")).toBeNull();
    expect(normalizeManualActId(null)).toBeNull();
    expect(normalizeManualActId("abc")).toBeNull();
    expect(normalizeManualActId("123")).toBeNull();
    expect(normalizeManualActId("act_")).toBeNull();
    expect(normalizeManualActId("12ab34")).toBeNull();
  });
});

describe("manualInsightsProbeParams", () => {
  it("requests a small read-only probe", () => {
    expect(manualInsightsProbeParams()).toMatchObject({
      date_preset: "last_7d",
      fields: "spend,impressions",
      limit: "1",
    });
  });
});

describe("manualVerifyErrorMessage", () => {
  it("maps auth failures to invalid-token guidance", () => {
    const r = manualVerifyErrorMessage({ code: "auth_error" });
    expect(r.status).toBe(401);
    expect(r.message).toMatch(/rejected by Meta/i);
  });
  it("maps rate limits to retry guidance", () => {
    const r = manualVerifyErrorMessage({ code: "rate_limited" });
    expect(r.status).toBe(429);
  });
  it("passes through safe account/permission detail", () => {
    const r = manualVerifyErrorMessage(new Error("This token has no advertising access."));
    expect(r.status).toBe(403);
    expect(r.message).toMatch(/advertising access/);
  });
  it("falls back to generic guidance without internals", () => {
    const r = manualVerifyErrorMessage(new Error("socket hang up"));
    expect(r.status).toBe(400);
    expect(r.message).not.toContain("socket");
  });
});
