import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { sendReminderViaTemplate } from "./reminder-send";
import { hashDetailLinkToken } from "@/lib/lead-assignment/detail-link";

// Dynamic "View Lead Details" URL-button support in reminder sends:
//   - workspace-linked reminder + valid lead-details button →
//     per-recipient token in buttonParams, hash persisted, token
//     never in renderedText, retry reuses the same token;
//   - standalone reminder + such template → fail-closed
//     template_invalid with a clear Workspace-link message;
//   - no-button templates unchanged; generic dynamic URL buttons
//     still rejected pre-flight.

const h = vi.hoisted(() => ({
  links: [] as Array<Record<string, unknown>>,
  templateCalls: [] as Array<Record<string, unknown>>,
  wamidSeq: 0,
}));

vi.mock("@/lib/whatsapp/encryption", () => ({
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) =>
    s.startsWith("enc:") ? s.slice(4) : `decrypted(${s})`,
  isLegacyFormat: () => false,
}));

vi.mock("@/lib/whatsapp/meta-api", () => ({
  sendTextMessage: async () => ({ messageId: "wamid-text" }),
  sendTemplateMessage: async (args: Record<string, unknown>) => {
    h.templateCalls.push(args);
    h.wamidSeq += 1;
    return { messageId: `wamid-${h.wamidSeq}` };
  },
}));

type Row = Record<string, unknown>;

const LINK_BUTTON = {
  type: "URL",
  text: "View Lead Details",
  url: "https://leadfix.in/lead-details/{{1}}",
};

class Query {
  filters: Array<(r: Row) => boolean> = [];
  patch: Row | null = null;
  constructor(private table: string) {}
  store(): Row[] {
    if (this.table === "reminder_detail_links") return h.links;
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
    if (this.table === "message_templates") {
      return { data: hTemplate.current, error: null };
    }
    if (this.table === "whatsapp_config") {
      return {
        data: { phone_number_id: "pn-1", access_token: "tok" },
        error: null,
      };
    }
    if (this.table === "accounts") {
      return {
        data: {
          id: "acct-1",
          reminder_template_name: "reminder_tpl",
          reminder_template_language: "en_US",
        },
        error: null,
      };
    }
    return { data: this.filtered()[0] ?? null, error: null };
  }
  async insert(row: Row) {
    this.store().push({ id: `link-${h.links.length + 1}`, revoked_at: null, ...row });
    return { data: null, error: null };
  }
  update(patch: Row) {
    this.patch = patch;
    return this;
  }
  then<T>(resolve: (v: { data: null; error: null }) => T) {
    if (this.patch) {
      for (const r of this.filtered()) Object.assign(r, this.patch);
    }
    return Promise.resolve({ data: null, error: null }).then(resolve);
  }
}

const hTemplate = vi.hoisted(() => ({ current: null as Row | null }));

function fakeDb() {
  return { from: (table: string) => new Query(table) } as never;
}

function template(overrides: Partial<Row> = {}): Row {
  return {
    account_id: "acct-1",
    name: "reminder_tpl",
    language: "en_US",
    status: "APPROVED",
    body_text: "Reminder: {{1}}",
    header_type: null,
    header_content: null,
    footer_text: null,
    buttons: null,
    ...overrides,
  };
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_SITE_URL = "https://leadfix.in";
});

beforeEach(() => {
  h.links = [];
  h.templateCalls = [];
  h.wamidSeq = 0;
  hTemplate.current = template({
    buttons: [LINK_BUTTON],
  });
});

const LINKED = {
  to: "919876543210",
  text: "Call Asha about the Goa package",
  followupId: "fu-1",
  sourceRunId: "run-1",
};

describe("sendReminderViaTemplate dynamic lead-details button", () => {
  it("populates buttonParams with a per-recipient token and persists only its hash", async () => {
    const res = await sendReminderViaTemplate(fakeDb(), "acct-1", LINKED);
    expect(res.via).toBe("template");
    expect(h.templateCalls).toHaveLength(1);
    const params = (
      h.templateCalls[0] as {
        messageParams: { body: string[]; buttonParams?: Record<number, string> };
      }
    ).messageParams;
    const token = params.buttonParams?.[0];
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(h.links).toHaveLength(1);
    expect(h.links[0].token_hash).toBe(hashDetailLinkToken(token!));
    expect(h.links[0].token_encrypted).toBe(`enc:${token}`);
    // The bearer token never reaches persisted/rendered text.
    expect(res.renderedText ?? "").not.toContain(token!);
  });

  it("retry reuses the identical token for the same recipient", async () => {
    await sendReminderViaTemplate(fakeDb(), "acct-1", LINKED);
    await sendReminderViaTemplate(fakeDb(), "acct-1", LINKED);
    const tokens = h.templateCalls.map(
      (c) =>
        (c as { messageParams: { buttonParams?: Record<number, string> } })
          .messageParams.buttonParams?.[0],
    );
    expect(tokens[1]).toBe(tokens[0]);
    expect(h.links).toHaveLength(1);
  });

  it("mints a different token per recipient", async () => {
    await sendReminderViaTemplate(fakeDb(), "acct-1", LINKED);
    await sendReminderViaTemplate(fakeDb(), "acct-1", {
      ...LINKED,
      to: "919999999999",
    });
    const tokens = h.templateCalls.map(
      (c) =>
        (c as { messageParams: { buttonParams?: Record<number, string> } })
          .messageParams.buttonParams?.[0],
    );
    expect(tokens[1]).not.toBe(tokens[0]);
    expect(h.links).toHaveLength(2);
  });

  it("rejects standalone reminders (no Workspace lead) fail-closed with a clear error", async () => {
    await expect(
      sendReminderViaTemplate(fakeDb(), "acct-1", {
        to: LINKED.to,
        text: LINKED.text,
        followupId: "fu-standalone",
        sourceRunId: null,
      }),
    ).rejects.toMatchObject({
      code: "template_invalid",
      message: expect.stringContaining("Workspace lead"),
    });
    expect(h.templateCalls).toHaveLength(0);
    expect(h.links).toHaveLength(0);
  });

  it("templates without buttons keep working unchanged", async () => {
    hTemplate.current = template({ buttons: null });
    const res = await sendReminderViaTemplate(fakeDb(), "acct-1", {
      to: LINKED.to,
      text: LINKED.text,
    });
    expect(res.via).toBe("template");
    const params = (
      h.templateCalls[0] as { messageParams: { buttonParams?: unknown } }
    ).messageParams;
    expect(params.buttonParams).toBeUndefined();
    expect(h.links).toHaveLength(0);
  });

  it("generic dynamic URL buttons (foreign origin) still fail pre-flight", async () => {
    hTemplate.current = template({
      buttons: [
        {
          type: "URL",
          text: "Open",
          url: "https://evil.example/lead-details/{{1}}",
        },
      ],
    });
    await expect(
      sendReminderViaTemplate(fakeDb(), "acct-1", LINKED),
    ).rejects.toMatchObject({ code: "template_invalid" });
    expect(h.templateCalls).toHaveLength(0);
    expect(h.links).toHaveLength(0);
  });
});
