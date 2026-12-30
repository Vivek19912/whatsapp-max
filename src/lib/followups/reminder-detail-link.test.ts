import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  ensureReminderDetailLinkToken,
  loadAnyLeadDetailLink,
  loadReminderDetailLink,
} from "./reminder-detail-link";
import { hashDetailLinkToken } from "@/lib/lead-assignment/detail-link";

// Per-recipient token semantics: mint once per (reminder,
// recipient), reuse verbatim on retry while live (a delivered
// link is never invalidated by a resend), rotate only on
// expiry/revocation. Encryption is mocked round-trip; token
// generation is real.

const h = vi.hoisted(() => ({
  links: [] as Array<Record<string, unknown>>,
  followups: [] as Array<Record<string, unknown>>,
  notifications: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/whatsapp/encryption", () => ({
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) => (s.startsWith("enc:") ? s.slice(4) : s),
  isLegacyFormat: () => false,
}));

type Row = Record<string, unknown>;
const NOW = new Date("2026-12-30T10:00:00.000Z");

class Query {
  filters: Array<(r: Row) => boolean> = [];
  constructor(private table: string) {}
  store(): Row[] {
    if (this.table === "reminder_detail_links") return h.links;
    if (this.table === "whatsapp_followups") return h.followups;
    if (this.table === "lead_assignment_notifications") return h.notifications;
    return [];
  }
  select() {
    return this;
  }
  eq(col: string, val: unknown) {
    this.filters.push((r) => r[col] === val);
    return this;
  }
  filtered() {
    return this.store().filter((r) => this.filters.every((f) => f(r)));
  }
  async maybeSingle() {
    return { data: this.filtered()[0] ?? null, error: null };
  }
  async insert(row: Row) {
    const stored = { id: `link-${h.links.length + 1}`, revoked_at: null, ...row };
    this.store().push(stored);
    return { data: null, error: null };
  }
  update(patch: Row) {
    this.patch = patch;
    return this;
  }
  patch: Row | null = null;
  then<T>(resolve: (v: { data: null; error: null }) => T) {
    if (this.patch) {
      for (const r of this.filtered()) Object.assign(r, this.patch);
    }
    return Promise.resolve({ data: null, error: null }).then(resolve);
  }
}

function fakeDb() {
  return { from: (table: string) => new Query(table) } as never;
}

const ARGS = {
  accountId: "acct-1",
  followupId: "fu-1",
  recipientPhone: "919876543210",
  now: NOW,
};

beforeEach(() => {
  h.links = [];
  h.followups = [
    {
      id: "fu-1",
      account_id: "acct-1",
      source_kind: "meta_workspace_followup",
      source_run_id: "run-1",
    },
  ];
  h.notifications = [];
});

describe("ensureReminderDetailLinkToken", () => {
  it("mints a 43-char token, stores only its hash + encrypted copy", async () => {
    const token = await ensureReminderDetailLinkToken(fakeDb(), ARGS);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(h.links).toHaveLength(1);
    expect(h.links[0]).toMatchObject({
      account_id: "acct-1",
      followup_id: "fu-1",
      recipient_phone: "919876543210",
      token_hash: hashDetailLinkToken(token),
      token_encrypted: `enc:${token}`,
      revoked_at: null,
    });
    expect(Date.parse(String(h.links[0].expires_at))).toBeGreaterThan(NOW.getTime());
  });

  it("reuses the identical live token on retry (never invalidates a delivered link)", async () => {
    const first = await ensureReminderDetailLinkToken(fakeDb(), ARGS);
    const retry = await ensureReminderDetailLinkToken(fakeDb(), {
      ...ARGS,
      now: new Date(NOW.getTime() + 60_000),
    });
    expect(retry).toBe(first);
    expect(h.links).toHaveLength(1);
  });

  it("mints independent tokens per recipient", async () => {
    const a = await ensureReminderDetailLinkToken(fakeDb(), ARGS);
    const b = await ensureReminderDetailLinkToken(fakeDb(), {
      ...ARGS,
      recipientPhone: "919999999999",
    });
    expect(b).not.toBe(a);
    expect(h.links).toHaveLength(2);
  });

  it("rotates only after expiry", async () => {
    const first = await ensureReminderDetailLinkToken(fakeDb(), ARGS);
    h.links[0].expires_at = new Date(NOW.getTime() - 1000).toISOString();
    const rotated = await ensureReminderDetailLinkToken(fakeDb(), ARGS);
    expect(rotated).not.toBe(first);
    expect(h.links).toHaveLength(1);
    expect(h.links[0].token_hash).toBe(hashDetailLinkToken(rotated));
  });

  it("rotates after revocation", async () => {
    const first = await ensureReminderDetailLinkToken(fakeDb(), ARGS);
    h.links[0].revoked_at = NOW.toISOString();
    const rotated = await ensureReminderDetailLinkToken(fakeDb(), ARGS);
    expect(rotated).not.toBe(first);
    expect(h.links[0].revoked_at).toBeNull();
  });
});

describe("loadReminderDetailLink / loadAnyLeadDetailLink", () => {
  it("resolves a live reminder token to its workspace run", async () => {
    const token = await ensureReminderDetailLinkToken(fakeDb(), ARGS);
    const resolved = await loadReminderDetailLink(fakeDb(), token, NOW);
    expect(resolved).toMatchObject({
      accountId: "acct-1",
      followupId: "fu-1",
      recipientPhone: "919876543210",
      sourceRunId: "run-1",
    });
    const any = await loadAnyLeadDetailLink(fakeDb(), token, NOW);
    expect(any).toMatchObject({ ok: true, kind: "reminder", sourceRunId: "run-1" });
  });

  it("collapses expired, unknown and malformed tokens to null/false", async () => {
    const token = await ensureReminderDetailLinkToken(fakeDb(), ARGS);
    h.links[0].expires_at = new Date(NOW.getTime() - 1000).toISOString();
    expect(await loadReminderDetailLink(fakeDb(), token, NOW)).toBeNull();
    expect(await loadAnyLeadDetailLink(fakeDb(), token, NOW)).toEqual({ ok: false });
    expect(await loadReminderDetailLink(fakeDb(), "not-a-token", NOW)).toBeNull();
    expect(await loadAnyLeadDetailLink(fakeDb(), "nope", NOW)).toEqual({ ok: false });
  });

  it("never resolves a link whose reminder belongs to another account", async () => {
    const token = await ensureReminderDetailLinkToken(fakeDb(), ARGS);
    h.followups = [{ ...h.followups[0], account_id: "acct-other" }];
    expect(await loadReminderDetailLink(fakeDb(), token, NOW)).toBeNull();
  });
});
