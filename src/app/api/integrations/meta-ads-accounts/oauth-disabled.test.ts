// Disabled analytics OAuth endpoints — no new connections may start here.

import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ authed: true }));

vi.mock("@/lib/auth/account", () => ({
  requireRole: async () => {
    if (!h.authed) throw Object.assign(new Error("Forbidden"), { status: 403 });
    return { accountId: "acct-1", userId: "user-1", supabase: {} };
  },
  toErrorResponse: (err: unknown) =>
    Response.json(
      { error: err instanceof Error ? err.message : "Error" },
      { status: (err as { status?: number })?.status ?? 500 },
    ),
}));

vi.mock("@/lib/flows/admin-client", () => ({
  supabaseAdmin: () => {
    throw new Error("must not be called");
  },
}));

const { GET: oauthConnect } = await import("./oauth/connect/route");
const { POST: oauthSelect } = await import("./select/route");
const { GET: oauthSession } = await import("./oauth/session/route");
const { GET: oauthCallback } = await import("./oauth/callback/route");

describe("disabled analytics OAuth", () => {
  it("connect refuses with 410 and guidance", async () => {
    const res = await oauthConnect();
    expect(res.status).toBe(410);
    const json = (await res.json()) as { error: string };
    expect(json.error).toMatch(/System User/i);
  });

  it("select refuses with 410", async () => {
    const res = await oauthSelect();
    expect(res.status).toBe(410);
  });

  it("session always reports expired with no accounts", async () => {
    const res = await oauthSession();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accounts: [], expired: true });
  });

  it("callback redirects to settings with a disabled reason, creating nothing", async () => {
    const res = await oauthCallback(
      new Request("https://leadfix.in/api/integrations/meta-ads-accounts/oauth/callback?code=abc&state=xyz"),
    );
    expect([301, 302, 307, 308]).toContain(res.status);
    const location = res.headers.get("location") ?? "";
    expect(location).toContain("/settings");
    expect(location).toContain("meta_ads_oauth_error=disabled");
  });

  it("disabled endpoints still require owner auth", async () => {
    h.authed = false;
    const res = await oauthConnect();
    expect(res.status).toBe(403);
    h.authed = true;
  });
});
