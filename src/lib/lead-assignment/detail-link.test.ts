import { afterEach, describe, expect, it, vi } from "vitest";

import {
  detailLinkExpiresAt,
  generateDetailLinkToken,
  hashDetailLinkToken,
  isDetailLinkRowLive,
  isDetailLinkTokenFormat,
  loadLeadDetailLink,
  parseLeadDetailEntries,
  DETAIL_LINK_EXPIRY_DAYS,
  type DetailLinkRow,
} from "./detail-link";
import {
  configuredAppOrigin,
  findLeadDetailsButtonIndex,
  isValidLeadDetailsButtonUrl,
} from "./detail-link-url";

afterEach(() => vi.unstubAllEnvs());

const ORIGIN = "https://leadfix.in";

describe("detail link tokens", () => {
  it("mints 43-char base64url tokens with 256-bit entropy", () => {
    const a = generateDetailLinkToken();
    const b = generateDetailLinkToken();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(isDetailLinkTokenFormat(a.token)).toBe(true);
  });

  it("hashes deterministically with SHA-256 and never equals the token", () => {
    const { token, hash } = generateDetailLinkToken();
    expect(hash).toBe(hashDetailLinkToken(token));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
  });

  it("rejects malformed token shapes without DB-shaped values", () => {
    for (const bad of ["", "short", "a".repeat(44), "has space ".repeat(5), 42, null, undefined]) {
      expect(isDetailLinkTokenFormat(bad)).toBe(false);
    }
  });

  it("expires 30 days out", () => {
    const now = new Date("2026-12-29T00:00:00.000Z");
    expect(detailLinkExpiresAt(now).getTime() - now.getTime()).toBe(
      DETAIL_LINK_EXPIRY_DAYS * 24 * 60 * 60 * 1000,
    );
  });
});

describe("lead-details URL button validation", () => {
  const url = (u: string) => [{ type: "URL", text: "View Lead Details", url: u }];

  it("accepts the exact configured-origin lead-details suffix URL", () => {
    expect(findLeadDetailsButtonIndex(url(`${ORIGIN}/lead-details/{{1}}`), ORIGIN)).toBe(0);
    expect(isValidLeadDetailsButtonUrl(`${ORIGIN}/lead-details/{{1}}`, ORIGIN)).toBe(true);
  });

  it("uses the button's index in the FULL buttons array", () => {
    const buttons = [
      { type: "QUICK_REPLY", text: "Call" },
      { type: "PHONE_NUMBER", text: "Call us" },
      { type: "URL", text: "View Lead Details", url: `${ORIGIN}/lead-details/{{1}}` },
    ];
    expect(findLeadDetailsButtonIndex(buttons, ORIGIN)).toBe(2);
  });

  it("rejects wrong origin, unsafe paths, mid-URL variables and static URLs", () => {
    const bad = [
      "https://evil.example/lead-details/{{1}}",
      "http://leadfix.in/lead-details/{{1}}",
      `${ORIGIN}/other/{{1}}`,
      `${ORIGIN}/lead-details/{{1}}/extra`,
      `${ORIGIN}/lead-details/{{1}}?next=https://evil.example`,
      `${ORIGIN}/lead-details/`,
      `${ORIGIN}/lead-details/static-token`,
      "not-a-url",
    ];
    for (const u of bad) {
      expect(findLeadDetailsButtonIndex(url(u), ORIGIN), u).toBeNull();
    }
  });

  it("configuredAppOrigin prefers APP_URL, then the canonical SITE_URL var", () => {
    // Regression: production sets NEXT_PUBLIC_SITE_URL (the
    // codebase-wide canonical var), not NEXT_PUBLIC_APP_URL.
    // Reading only APP_URL fell back to the marketing domain and
    // every leadfix.in link template failed origin validation.
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://leadfix.in");
    expect(configuredAppOrigin()).toBe("https://leadfix.in");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test/");
    expect(configuredAppOrigin()).toBe("https://app.example.test");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
    expect(configuredAppOrigin()).toBe("https://interscalechat.co.in");
  });

  it("path-only mode (empty origin) still requires https lead-details path", () => {
    expect(findLeadDetailsButtonIndex(url(`${ORIGIN}/lead-details/{{1}}`), "")).toBe(0);
    expect(findLeadDetailsButtonIndex(url("http://leadfix.in/lead-details/{{1}}"), "")).toBeNull();
  });
});

describe("parseLeadDetailEntries", () => {
  it("keeps well-formed pairs and drops malformed/internal entries", () => {
    const parsed = parseLeadDetailEntries([
      { question: "Travel destination", answer: "Bali" },
      { question: "phone_number_verified", answer: "true" },
      { question: "city", answer: "  " },
      { question: 42, answer: "x" },
      "junk",
      null,
      { question: "Company name", answer: "Open Earth" },
    ]);
    expect(parsed).toEqual([
      { question: "Travel destination", answer: "Bali" },
      { question: "Company name", answer: "Open Earth" },
    ]);
    expect(parseLeadDetailEntries(null)).toEqual([]);
    expect(parseLeadDetailEntries("nope")).toEqual([]);
  });
});

describe("loadLeadDetailLink", () => {
  const NOW = new Date("2026-12-29T12:00:00.000Z");
  const baseRow: DetailLinkRow = {
    account_id: "acct-1",
    form_id: "form-1",
    lead_name: "Asha",
    lead_phone: "+919876543210",
    lead_details_structured: [{ question: "City", answer: "Goa" }],
    detail_link_expires_at: "2027-01-28T12:00:00.000Z",
    detail_link_revoked_at: null,
    created_at: "2026-12-29T10:00:00.000Z",
  };

  function fakeDb(row: DetailLinkRow | null) {
    return {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: row, error: null }),
          }),
        }),
      }),
    } as never;
  }

  it("resolves a live token to its row", async () => {
    const { token } = generateDetailLinkToken();
    const out = await loadLeadDetailLink(fakeDb(baseRow), token, NOW);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.row.lead_name).toBe("Asha");
  });

  it("collapses unknown, expired and revoked to the same failure", async () => {
    const { token } = generateDetailLinkToken();
    expect(await loadLeadDetailLink(fakeDb(null), token, NOW)).toEqual({ ok: false });
    expect(
      await loadLeadDetailLink(
        fakeDb({ ...baseRow, detail_link_expires_at: "2026-12-28T12:00:00.000Z" }),
        token,
        NOW,
      ),
    ).toEqual({ ok: false });
    expect(
      await loadLeadDetailLink(
        fakeDb({ ...baseRow, detail_link_revoked_at: "2026-12-29T11:00:00.000Z" }),
        token,
        NOW,
      ),
    ).toEqual({ ok: false });
    expect(
      await loadLeadDetailLink(fakeDb({ ...baseRow, detail_link_expires_at: null }), token, NOW),
    ).toEqual({ ok: false });
  });

  it("rejects malformed tokens before any lookup", async () => {
    expect(await loadLeadDetailLink(fakeDb(baseRow), "not-a-token", NOW)).toEqual({ ok: false });
    expect(await loadLeadDetailLink(fakeDb(baseRow), undefined, NOW)).toEqual({ ok: false });
  });

  it("isDetailLinkRowLive honours the expiry boundary", () => {
    expect(isDetailLinkRowLive(baseRow, NOW)).toBe(true);
    expect(
      isDetailLinkRowLive(
        { ...baseRow, detail_link_expires_at: NOW.toISOString() },
        NOW,
      ),
    ).toBe(false);
  });
});
