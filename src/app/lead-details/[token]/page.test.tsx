import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  generateDetailLinkToken,
  type DetailLinkRow,
} from "@/lib/lead-assignment/detail-link";

const h = vi.hoisted(() => ({
  row: null as DetailLinkRow | null,
  formName: null as string | null,
}));

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const api: Record<string, unknown> = {
        select: () => api,
        eq: () => api,
        maybeSingle: async () =>
          table === "lead_assignment_notifications"
            ? { data: h.row, error: null }
            : { data: h.formName ? { form_name: h.formName } : null, error: null },
      };
      return api;
    },
  }),
}));

import LeadDetailsPage from "./page";

const TOKEN = generateDetailLinkToken().token;

function liveRow(overrides: Partial<DetailLinkRow> = {}): DetailLinkRow {
  return {
    account_id: "acct-1",
    form_id: "form-1",
    lead_name: "Asha Verma",
    lead_phone: "+919876543210",
    lead_details_structured: [
      { question: "What is your primary travel business?", answer: "We sell B2C tour packages" },
      { question: "phone_number_verified", answer: "true" },
      { question: "Company name", answer: "Open Earth" },
      { question: "What is your email?", answer: "asha@example.com" },
      { question: "How can we contact you?", answer: "Please email me at asha@example.com" },
    ],
    detail_link_expires_at: new Date(Date.now() + 86400000).toISOString(),
    detail_link_revoked_at: null,
    created_at: "2026-12-29T10:00:00.000Z",
    ...overrides,
  };
}

async function render(token: string): Promise<string> {
  const el = await LeadDetailsPage({ params: Promise.resolve({ token }) });
  return renderToString(el);
}

beforeEach(() => {
  h.row = liveRow();
  h.formName = "Travel Enquiry Form";
});

describe("/lead-details/[token] page", () => {
  it("renders the simplified name + Q&A layout for a live token (no phone/form/branding)", async () => {
    const html = await render(TOKEN);
    expect(html).toContain("Asha Verma");
    expect(html).toContain("What is your primary travel business?");
    expect(html).toContain("We sell B2C tour packages");
    expect(html).toContain("Company name");
    expect(html).toContain("Open Earth");
    // Simplified public design: none of the old chrome/metadata.
    expect(html).not.toContain("+919876543210");
    expect(html).not.toContain("tel:");
    expect(html).not.toContain("Travel Enquiry Form");
    expect(html).not.toContain("LeadFix");
    expect(html).not.toContain("Lead Details");
    expect(html).not.toContain("Customer");
    expect(html).not.toContain("Form Responses");
    expect(html).not.toContain("Received:");
    // Email answers excluded entirely; internal fields excluded.
    expect(html).not.toContain("asha@example.com");
    expect(html).not.toContain("What is your email?");
    expect(html).not.toContain("How can we contact you?");
    expect(html).not.toContain("phone_number_verified");
    expect(html).not.toContain(TOKEN);
  });

  it("renders the generic invalid message for expired links (no lead data)", async () => {
    h.row = liveRow({
      detail_link_expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    const html = await render(TOKEN);
    expect(html).toContain("This lead details link is invalid or has expired.");
    expect(html).not.toContain("Asha Verma");
    expect(html).not.toContain("B2C tour packages");
  });

  it("renders the same generic message for revoked links", async () => {
    h.row = liveRow({ detail_link_revoked_at: new Date().toISOString() });
    const html = await render(TOKEN);
    expect(html).toContain("This lead details link is invalid or has expired.");
    expect(html).not.toContain("Asha Verma");
  });

  it("renders the same generic message for unknown and malformed tokens", async () => {
    h.row = null;
    expect(await render(TOKEN)).toContain("This lead details link is invalid or has expired.");
    expect(await render("abc")).toContain("This lead details link is invalid or has expired.");
    expect(await render("")).toContain("This lead details link is invalid or has expired.");
  });

  it("shows the empty state when the snapshot has no usable answers", async () => {
    h.row = liveRow({ lead_details_structured: [] });
    const html = await render(TOKEN);
    expect(html).toContain("No additional form responses provided.");
    expect(html).toContain("Asha Verma");
  });
});
