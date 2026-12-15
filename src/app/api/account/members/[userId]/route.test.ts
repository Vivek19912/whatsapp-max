import { beforeEach, describe, expect, it, vi } from "vitest";

const TARGET = "aa2229bf-200b-4930-baee-e99b85baf939";
const PLACEHOLDER = `removed-${TARGET}@deleted.invalid`;

const h = vi.hoisted(() => ({
  role: "admin" as string | null,
  accountId: "acct-1",
  userId: "owner-1",
  rpcImpl: null as null | (() => Promise<{ data: unknown; error: unknown }>),
  rpcCalls: [] as unknown[],
  authUser: null as null | { id: string; email: string },
  getUserCalls: [] as string[],
  updateCalls: [] as Array<{ uid: string; attrs: Record<string, unknown> }>,
  updateImpl: null as null | (() => Promise<{ data: unknown; error: unknown }>),
  profileUpdates: [] as Array<{ patch: unknown; userId: string }>,
  profileUpdateError: null as null | { message: string },
  relocated: null as null | { account_id: string },
  relocatedError: null as null | { message: string },
}));

function statusError(status: number, message: string) {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

vi.mock("@/lib/auth/account", () => ({
  requireRole: async (min: string) => {
    if (!h.role) throw statusError(401, "Unauthorized");
    const rank: Record<string, number> = { viewer: 1, agent: 2, admin: 3, owner: 4 };
    if ((rank[h.role] ?? 0) < (rank[min] ?? 99)) throw statusError(403, "Forbidden");
    return { supabase: fakeCaller(), accountId: h.accountId, userId: h.userId, role: h.role };
  },
  toErrorResponse: (err: unknown) => {
    const status =
      err instanceof Error && "status" in err
        ? Number((err as { status: unknown }).status) || 500
        : 500;
    return Response.json(
      { error: err instanceof Error ? err.message : "Internal server error" },
      { status },
    );
  },
}));

function fakeCaller() {
  return {
    rpc: async (fn: string, args: unknown) => {
      h.rpcCalls.push({ fn, args });
      if (h.rpcImpl) return h.rpcImpl();
      return { data: "new-personal-acct", error: null };
    },
  };
}

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => Response.json({ error: "Rate limited" }, { status: 429 }),
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
}));

vi.mock("@/lib/flows/admin-client", () => ({
  supabaseAdmin: () => ({
    auth: {
      admin: {
        getUserById: async (uid: string) => {
          h.getUserCalls.push(uid);
          if (!h.authUser) return { data: { user: null }, error: { message: "not found" } };
          return { data: { user: { ...h.authUser } }, error: null };
        },
        updateUserById: async (uid: string, attrs: Record<string, unknown>) => {
          h.updateCalls.push({ uid, attrs });
          if (h.updateImpl) return h.updateImpl();
          return { data: { user: { id: uid } }, error: null };
        },
      },
    },
    from: (table: string) => {
      if (table !== "profiles") throw new Error(`unexpected table ${table}`);
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              if (h.relocatedError) return { data: null, error: h.relocatedError };
              return { data: h.relocated, error: null };
            },
          }),
        }),
        update: (patch: unknown) => ({
          eq: async (_col: string, val: string) => {
            h.profileUpdates.push({ patch, userId: val });
            if (h.profileUpdateError) return { data: null, error: h.profileUpdateError };
            return { data: null, error: null };
          },
        }),
      };
    },
  }),
}));

const { DELETE } = await import("./route");

function del(userId: string) {
  return DELETE(new Request("https://app.test/x", { method: "DELETE" }), {
    params: Promise.resolve({ userId }),
  });
}

beforeEach(() => {
  h.role = "admin";
  h.accountId = "acct-1";
  h.userId = "owner-1";
  h.rpcImpl = null;
  h.rpcCalls = [];
  h.authUser = { id: TARGET, email: "sales1@travelixy.com" };
  h.getUserCalls = [];
  h.updateCalls = [];
  h.updateImpl = null;
  h.profileUpdates = [];
  h.profileUpdateError = null;
  h.relocated = { account_id: "new-personal-acct" };
  h.relocatedError = null;
});

describe("DELETE /api/account/members/[userId] with email release", () => {
  it("removes, then renames + bans + mirrors the profile email", async () => {
    const res = await del(TARGET);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      emailReleased: boolean;
      newPersonalAccountId: string;
    };
    expect(json).toEqual({
      ok: true,
      newPersonalAccountId: "new-personal-acct",
      emailReleased: true,
    });
    // RPC first, keyed by the verified target id.
    expect(h.rpcCalls).toEqual([
      { fn: "remove_account_member", args: { p_user_id: TARGET } },
    ]);
    // Auth identity renamed to the deterministic placeholder + banned.
    expect(h.getUserCalls).toEqual([TARGET]);
    expect(h.updateCalls).toEqual([
      {
        uid: TARGET,
        attrs: {
          email: PLACEHOLDER,
          email_confirm: true,
          ban_duration: "876000h",
        },
      },
    ]);
    // Old profile email mirrored; old password never read or written.
    expect(h.profileUpdates).toEqual([
      { patch: { email: PLACEHOLDER }, userId: TARGET },
    ]);
    expect(JSON.stringify(h.updateCalls)).not.toContain("password");
  });

  it("RPC failure releases nothing", async () => {
    h.rpcImpl = async () => ({
      data: null,
      error: { code: "42501", message: "Target user is not a member" },
    });
    const res = await del(TARGET);
    expect(res.status).toBe(403);
    expect(h.getUserCalls).toEqual([]);
    expect(h.updateCalls).toEqual([]);
    expect(h.profileUpdates).toEqual([]);
  });

  it("Auth release failure reports EMAIL_RELEASE_FAILED with removal intact", async () => {
    h.updateImpl = async () => ({
      data: { user: null },
      error: { message: "auth down" },
    });
    const res = await del(TARGET);
    expect(res.status).toBe(500);
    const json = (await res.json()) as {
      code: string;
      newPersonalAccountId: string;
    };
    expect(json.code).toBe("EMAIL_RELEASE_FAILED");
    expect(json.newPersonalAccountId).toBe("new-personal-acct");
    // Profile mirror never runs when Supabase did not confirm.
    expect(h.profileUpdates).toEqual([]);
  });

  it("profile mirror failure also reports EMAIL_RELEASE_FAILED", async () => {
    h.profileUpdateError = { message: "db down" };
    const res = await del(TARGET);
    expect(res.status).toBe(500);
    const json = (await res.json()) as { code: string };
    expect(json.code).toBe("EMAIL_RELEASE_FAILED");
  });

  it("already-released identity only ensures the ban (idempotent repair)", async () => {
    h.authUser = { id: TARGET, email: PLACEHOLDER };
    const res = await del(TARGET);
    expect(res.status).toBe(200);
    expect(h.updateCalls).toEqual([
      { uid: TARGET, attrs: { ban_duration: "876000h" } },
    ]);
  });

  it("unrelated user (not a member of this account) is rejected before any identity change", async () => {
    h.rpcImpl = async () => ({
      data: null,
      error: { code: "42501", message: "Target user is not a member of your account" },
    });
    const res = await del(TARGET);
    expect(res.status).toBe(403);
    // Neither verification, Auth, nor profile writes run.
    expect(h.getUserCalls).toEqual([]);
    expect(h.updateCalls).toEqual([]);
    expect(h.profileUpdates).toEqual([]);
  });

  it("release skipped when target is not verifiably out of the caller account", async () => {
    h.relocated = { account_id: "acct-1" };
    const res = await del(TARGET);
    expect(res.status).toBe(500);
    const json = (await res.json()) as { code: string; newPersonalAccountId: string };
    expect(json.code).toBe("EMAIL_RELEASE_SKIPPED");
    expect(json.newPersonalAccountId).toBe("new-personal-acct");
    // Auth identity completely untouched.
    expect(h.getUserCalls).toEqual([]);
    expect(h.updateCalls).toEqual([]);
    expect(h.profileUpdates).toEqual([]);
  });

  it("release skipped when the relocated profile is missing", async () => {
    h.relocated = null;
    const res = await del(TARGET);
    expect(res.status).toBe(500);
    const json = (await res.json()) as { code: string };
    expect(json.code).toBe("EMAIL_RELEASE_SKIPPED");
    expect(h.updateCalls).toEqual([]);
  });

  it("non-admin cannot trigger any release", async () => {
    h.role = "agent";
    const res = await del(TARGET);
    expect(res.status).toBe(403);
    expect(h.rpcCalls).toEqual([]);
    expect(h.updateCalls).toEqual([]);
  });
});
