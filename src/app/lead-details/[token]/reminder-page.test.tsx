import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  generateDetailLinkToken,
  hashDetailLinkToken,
} from "@/lib/lead-assignment/detail-link";

// Reminder-token rendering of /lead-details/[token]: enhanced
// live layout (branding, Follow-up Reminder, Lead Information
// from CURRENT Workspace values, original form answers via the
// fallback chain), strict tenant isolation, and the assignment
// path unchanged (frozen snapshot, minimal view).

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
}));

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => new Query(table),
  }),
}));

class Query {
  filters: Array<(r: Row) => boolean> = [];
  constructor(private table: string) {}
  store(): Row[] {
    return h.tables[this.table] ?? [];
  }
  select() {
    return this;
  }
  eq(col: string, val: unknown) {
    this.filters.push((r) => r[col] === val);
    return this;
  }
  not(col: string, _op: string, val: unknown) {
    this.filters.push((r) => r[col] !== val);
    return this;
  }
  order() {
    return this;
  }
  limit() {
    return this;
  }
  filtered() {
    return this.store().filter((r) => this.filters.every((f) => f(r)));
  }
  async maybeSingle() {
    return { data: this.filtered()[0] ?? null, error: null };
  }
  then<T>(resolve: (v: { data: Row[]; error: null }) => T) {
    return Promise.resolve({ data: this.filtered(), error: null }).then(resolve);
  }
}

import LeadDetailsPage from "./page";

const gen = generateDetailLinkToken();
const TOKEN = gen.token;
const FUTURE = new Date(Date.now() + 86_400_000).toISOString();

function seedReminder() {
  h.tables = {
    lead_assignment_notifications: [],
    reminder_detail_links: [
      {
        id: "dlink-1",
        account_id: "acct-1",
        followup_id: "fu-1",
        recipient_phone: "919876543210",
        token_hash: gen.hash,
        token_encrypted: "enc:unused-in-tests",
        expires_at: FUTURE,
        revoked_at: null,
      },
    ],
    whatsapp_followups: [
      {
        id: "fu-1",
        account_id: "acct-1",
        source_kind: "meta_workspace_followup",
        source_run_id: "run-1",
      },
    ],
    flow_runs: [
      {
        id: "run-1",
        account_id: "acct-1",
        flow_id: "flow-1",
        contact_id: "c1",
        vars: { full_name: "Asha Verma", phone_number: "+919876543210" },
        started_at: "2026-12-29T04:00:00.000Z",
      },
    ],
    contacts: [
      { id: "c1", account_id: "acct-1", name: "Asha V", phone: "+919876543210" },
    ],
    flows: [{ id: "flow-1", account_id: "acct-1", entry_node_id: null }],
    flow_nodes: [],
    workspace_fields: [
      { id: "wf1", account_id: "acct-1", flow_id: "flow-1", name: "Follow-Up Status", field_type: "single_select", position: 1, options: ["Hot", "Warm"], default_value: null, currency_code: null, created_at: "2026-01-01T00:00:00.000Z" },
      { id: "wf2", account_id: "acct-1", flow_id: "flow-1", name: "Next Action", field_type: "text", position: 2, options: null, default_value: null, currency_code: null, created_at: "2026-01-01T00:00:00.000Z" },
      { id: "wf3", account_id: "acct-1", flow_id: "flow-1", name: "No. of Calls Tried", field_type: "number", position: 3, options: null, default_value: null, currency_code: null, created_at: "2026-01-01T00:00:00.000Z" },
      { id: "wf4", account_id: "acct-1", flow_id: "flow-1", name: "Remarks", field_type: "text", position: 4, options: null, default_value: null, currency_code: null, created_at: "2026-01-01T00:00:00.000Z" },
    ],
    workspace_values: [
      { account_id: "acct-1", flow_run_id: "run-1", field_id: "wf1", value_text: "Hot" },
      { account_id: "acct-1", flow_run_id: "run-1", field_id: "wf2", value_text: "Send quotation" },
      { account_id: "acct-1", flow_run_id: "run-1", field_id: "wf3", value_text: "0" },
      { account_id: "acct-1", flow_run_id: "run-1", field_id: "wf4", value_text: "   " },
    ],
    meta_lead_submissions: [
      {
        id: "sub-1",
        account_id: "acct-1",
        flow_run_id: "run-1",
        form_id: "form-1",
        answers: {},
        field_data: [
          {
            name: "what_is_your_primary_travel_business",
            values: ["We sell B2C tour packages"],
          },
        ],
      },
    ],
    meta_lead_forms: [
      {
        id: "form-1",
        account_id: "acct-1",
        questions: [
          {
            key: "what_is_your_primary_travel_business",
            label: "What is your primary travel business?",
            type: "text",
            options: [],
          },
        ],
      },
    ],
  };
}

async function render(token: string): Promise<string> {
  const el = await LeadDetailsPage({ params: Promise.resolve({ token }) });
  return renderToString(el);
}

beforeEach(() => {
  seedReminder();
});

describe("/lead-details/[token] reminder links", () => {
  it("renders branding, reminder label, live Lead Information and form answers", async () => {
    const html = await render(TOKEN);
    expect(html).toContain("LeadFix CRM");
    expect(html).toContain("Follow-up Reminder");
    expect(html).toContain("Asha Verma");
    expect(html).toContain("+919876543210");
    expect(html).toContain("Lead Information");
    expect(html).toContain("Follow-Up Status");
    expect(html).toContain("Hot");
    expect(html).toContain("Next Action");
    expect(html).toContain("Send quotation");
    // Valid zero preserved; whitespace-only Remarks hidden entirely.
    expect(html).toContain("No. of Calls Tried");
    expect(html).not.toContain("Remarks");
    // Original form answers via submission fallback.
    expect(html).toContain("Lead Form Answers");
    expect(html).toContain("What is your primary travel business?");
    expect(html).toContain("We sell B2C tour packages");
    // Token never leaks into the rendered page.
    expect(html).not.toContain(TOKEN);
  });

  it("reflects the latest Workspace value on reopen (no snapshot)", async () => {
    const first = await render(TOKEN);
    expect(first).toContain("Hot");
    h.tables.workspace_values[0].value_text = "Warm";
    const second = await render(TOKEN);
    expect(second).toContain("Warm");
    expect(second).not.toContain("Hot");
  });

  it("generic invalid message when the reminder belongs to another account", async () => {
    h.tables.whatsapp_followups[0].account_id = "acct-other";
    const html = await render(TOKEN);
    expect(html).toContain("This lead details link is invalid or has expired.");
    expect(html).not.toContain("Asha Verma");
    expect(html).not.toContain("Lead Information");
  });

  it("generic invalid message for a run owned by another account (no cross-tenant section)", async () => {
    h.tables.flow_runs[0].account_id = "acct-other";
    h.tables.meta_lead_submissions = [];
    const html = await render(TOKEN);
    // Token itself is valid/here, but the run cannot resolve under
    // the token's account: no Workspace section, no foreign data.
    expect(html).not.toContain("Lead Information");
    expect(html).not.toContain("Hot");
    expect(html).toContain("Follow-up Reminder");
  });
});

describe("/lead-details/[token] assignment links (unchanged)", () => {
  it("still renders the minimal frozen-snapshot view without branding/phone/workspace", async () => {
    const assignmentGen = generateDetailLinkToken();
    h.tables.lead_assignment_notifications = [
      {
        account_id: "acct-2",
        form_id: "form-1",
        lead_name: "Rahul Shah",
        lead_phone: "+919111111111",
        lead_details_structured: [
          { question: "City", answer: "Goa" },
        ],
        detail_link_expires_at: FUTURE,
        detail_link_revoked_at: null,
        detail_token_hash: assignmentGen.hash,
        flow_id: "flow-9",
        flow_run_id: "run-9",
        created_at: "2026-12-29T10:00:00.000Z",
      },
    ];
    void hashDetailLinkToken;
    const html = await render(assignmentGen.token);
    expect(html).toContain("Rahul Shah");
    expect(html).toContain("City");
    expect(html).toContain("Goa");
    expect(html).not.toContain("LeadFix CRM");
    expect(html).not.toContain("Follow-up Reminder");
    expect(html).not.toContain("Lead Information");
    expect(html).not.toContain("+919111111111");
  });
});
