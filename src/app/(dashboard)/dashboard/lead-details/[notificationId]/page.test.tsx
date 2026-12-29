import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  authMode: "ok" as "ok" | "unauthenticated" | "forbidden",
  userId: "user-1",
  role: "agent" as string,
  accountId: "acct-1",
  runOwned: false,
  row: null as Record<string, unknown> | null,
  assigneeUserId: "user-1" as string | null,
  formName: "Travel Form" as string | null,
}));

vi.mock("@/lib/auth/account", () => {
  class UnauthorizedError extends Error {
    readonly status = 401 as const;
    constructor(message = "Unauthorized") {
      super(message);
      this.name = "UnauthorizedError";
    }
  }
  class ForbiddenError extends Error {
    readonly status = 403 as const;
    constructor(message = "Forbidden") {
      super(message);
      this.name = "ForbiddenError";
    }
  }
  class TemporaryAuthError extends Error {
    readonly status = 503 as const;
    constructor(message = "Authentication service temporarily unavailable") {
      super(message);
      this.name = "TemporaryAuthError";
    }
  }
  return {
    UnauthorizedError,
    ForbiddenError,
    TemporaryAuthError,
    getCurrentAccount: async () => {
      if (h.authMode === "unauthenticated") throw new UnauthorizedError();
      if (h.authMode === "forbidden") throw new ForbiddenError();
      return { userId: h.userId, accountId: h.accountId, role: h.role, account: { id: h.accountId, name: "Acct" }, supabase: {} };
    },
  };
});

vi.mock("@/lib/flows/workspace-ownership", () => ({
  isRunOwnedByUser: async () => h.runOwned,
}));

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => fakeDb(),
}));

function fakeDb() {
  const state = { table: "", filters: [] as Array<[string, unknown]> };
  const api: Record<string, unknown> = {
    select: () => api,
    eq: (col: string, val: unknown) => {
      state.filters.push([col, val]);
      return api;
    },
    maybeSingle: async () => {
      if (state.table === "lead_assignment_notifications") {
        const row = h.row;
        if (!row) return { data: null, error: null };
        const matches = state.filters.every(([c, v]) => row[c] === v);
        return { data: matches ? row : null, error: null };
      }
      if (state.table === "lead_assignment_table_assignees") {
        return { data: h.assigneeUserId ? { user_id: h.assigneeUserId } : null, error: null };
      }
      if (state.table === "meta_lead_forms") {
        return { data: h.formName ? { form_name: h.formName } : null, error: null };
      }
      return { data: null, error: null };
    },
  };
  return {
    from: (table: string) => {
      state.table = table;
      state.filters = [];
      return api;
    },
  } as never;
}

import InternalLeadDetailsPage from "./page";

const PARAMS = { params: Promise.resolve({ notificationId: "notif-1" }) };

function liveRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "notif-1",
    account_id: "acct-1",
    assignee_id: "asg-1",
    flow_id: "flow-1",
    flow_run_id: "run-1",
    form_id: "form-1",
    lead_name: "Asha Verma",
    lead_phone: "+919876543210",
    lead_details_structured: [
      { question: "Travel destination", answer: "Bali" },
      { question: "phone_number_verified", answer: "true" },
      { question: "What is your email address?", answer: "asha@example.com" },
      { question: "How can we contact you?", answer: "Email me at asha@example.com please" },
    ],
    detail_token_hash: "a".repeat(64),
    created_at: "2026-12-29T10:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  h.authMode = "ok";
  h.userId = "user-1";
  h.role = "agent";
  h.accountId = "acct-1";
  h.runOwned = false;
  h.assigneeUserId = "user-1";
  h.formName = "Travel Form";
  h.row = liveRow();
});

describe("internal lead-details page", () => {
  it("renders the minimal snapshot for the assigned salesperson (no phone/form/branding/email answers)", async () => {
    const el = await InternalLeadDetailsPage(PARAMS);
    const html = renderToStaticMarkup(el);
    expect(html).toContain("Asha Verma");
    expect(html).toContain("Travel destination");
    expect(html).toContain("Bali");
    // Simplified internal design: none of these may appear.
    expect(html).not.toContain("+919876543210");
    expect(html).not.toContain("tel:");
    expect(html).not.toContain("Travel Form");
    expect(html).not.toContain("LeadFix");
    expect(html).not.toContain("Lead Details");
    expect(html).not.toContain("Customer");
    expect(html).not.toContain("Form Responses");
    // Email-containing answers hidden entirely (question + answer).
    expect(html).not.toContain("asha@example.com");
    expect(html).not.toContain("What is your email address?");
    expect(html).not.toContain("How can we contact you?");
    expect(html).not.toContain("phone_number_verified");
  });

  it("renders for owner/admin even when not the assignee", async () => {
    h.role = "admin";
    h.assigneeUserId = "someone-else";
    const el = await InternalLeadDetailsPage(PARAMS);
    expect(renderToStaticMarkup(el)).toContain("Asha Verma");
  });

  it("renders for the Workspace run owner when not the assignee", async () => {
    h.assigneeUserId = "someone-else";
    h.runOwned = true;
    const el = await InternalLeadDetailsPage(PARAMS);
    expect(renderToStaticMarkup(el)).toContain("Asha Verma");
  });

  it("notFound for an unrelated authenticated user", async () => {
    h.assigneeUserId = "someone-else";
    await expect(InternalLeadDetailsPage(PARAMS)).rejects.toThrow(/NEXT_NOT_FOUND|NEXT_HTTP_ERROR_FALLBACK/);
  });

  it("notFound for a foreign-account notification id", async () => {
    h.row = liveRow({ account_id: "acct-2" });
    await expect(InternalLeadDetailsPage(PARAMS)).rejects.toThrow(/NEXT_NOT_FOUND|NEXT_HTTP_ERROR_FALLBACK/);
  });

  it("notFound for unknown id and for a missing structured snapshot", async () => {
    h.row = null;
    await expect(InternalLeadDetailsPage(PARAMS)).rejects.toThrow(/NEXT_NOT_FOUND|NEXT_HTTP_ERROR_FALLBACK/);
    h.row = liveRow({ lead_details_structured: null });
    await expect(InternalLeadDetailsPage(PARAMS)).rejects.toThrow(/NEXT_NOT_FOUND|NEXT_HTTP_ERROR_FALLBACK/);
  });

  it("redirects to login when unauthenticated", async () => {
    h.authMode = "unauthenticated";
    await expect(InternalLeadDetailsPage(PARAMS)).rejects.toThrow(/NEXT_REDIRECT/);
  });
});
