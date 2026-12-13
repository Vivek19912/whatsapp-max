// Manual System User token routes — verification, connect, update,
// re-verify, tenant isolation, owner gating. OAuth stays disabled.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  accountId: "acct-1",
  userId: "user-1",
  authed: true,
  connections: new Map<string, Record<string, unknown>>(),
  syncUpserts: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/auth/account", () => ({
  requireRole: async () => {
    if (!h.authed) throw Object.assign(new Error("Forbidden"), { status: 403 });
    return { accountId: h.accountId, userId: h.userId, supabase: {} };
  },
  toErrorResponse: (err: unknown) =>
    Response.json(
      { error: err instanceof Error ? err.message : "Error" },
      { status: (err as { status?: number })?.status ?? 500 },
    ),
}));

function eqChain(run: (filters: Array<[string, unknown]>) => Promise<unknown>, filters: Array<[string, unknown]> = []): Chain {
  return {
    eq: (col: string, val: unknown) => eqChain(run, [...filters, [col, val]]),
    maybeSingle: () => run(filters),
    then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => run(filters).then(resolve, reject),
  };
}

type Chain = {
  eq: (col: string, val: unknown) => Chain;
  maybeSingle: () => Promise<unknown>;
  then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => void;
};

vi.mock("@/lib/flows/admin-client", () => ({
  supabaseAdmin: () => ({
    from: (table: string) => ({
      select: () =>
        eqChain(async (filters) => {
          if (table === "meta_ads_account_connections") {
            const get = (c: string) => filters.find(([k]) => k === c)?.[1];
            const row = h.connections.get(`${get("account_id")}|${get("ad_account_id")}`) ?? null;
            return { data: row, error: null };
          }
          return { data: null, error: null };
        }),
      upsert: async (payload: Record<string, unknown>) => {
        if (table === "meta_ads_account_connections") {
          const key = `${payload.account_id}|${payload.ad_account_id}`;
          h.connections.set(key, { ...(h.connections.get(key) ?? {}), ...payload });
        } else {
          h.syncUpserts.push(payload);
        }
        return { data: null, error: null };
      },
      update: (payload: Record<string, unknown>) =>
        eqChain(async (filters) => {
          if (table === "meta_ads_account_connections") {
            for (const [k, row] of h.connections) {
              if (filters.every(([c, v]) => row[c] === v)) h.connections.set(k, { ...row, ...payload });
            }
          }
          return { data: null, error: null };
        }),
    }),
  }),
}));

const { POST: manualVerify } = await import("./manual-verify/route");
const { POST: manualConnect } = await import("./manual-connect/route");
const { POST: updateToken } = await import("./update-token/route");
const { POST: verifyConnection } = await import("./verify-connection/route");
const { POST: disconnect } = await import("./disconnect/route");

function graphFetch(handler: (url: string) => { status: number; body: unknown }) {
  return vi.fn(async (url: string | URL | Request) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    const { status, body } = handler(u);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
}

const meOk = { id: "meta-user-9", name: "Client SysUser" };
const discovery = {
  data: [
    { id: "act_10001", name: "Account One", account_status: 1, currency: "INR", timezone_name: "Asia/Kolkata" },
    { id: "act_20002", name: "Account Two", account_status: 1, currency: "USD", timezone_name: "America/New_York" },
  ],
};

function okHandler(url: string): { status: number; body: unknown } {
  if (url.includes("/me/adaccounts")) return { status: 200, body: discovery };
  if (/\/me(\?|$)/.test(url)) return { status: 200, body: meOk };
  if (url.includes("/insights")) return { status: 200, body: { data: [{ spend: "5", impressions: "50" }] } };
  if (url.includes("/act_10001")) return { status: 200, body: discovery.data[0] };
  if (url.includes("/act_20002")) return { status: 200, body: discovery.data[1] };
  return { status: 200, body: { data: [] } };
}

function post(body: unknown): Request {
  return new Request("https://leadfix.in/api/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  h.accountId = "acct-1";
  h.userId = "user-1";
  h.authed = true;
  h.connections.clear();
  h.syncUpserts = [];
  process.env.META_LEAD_ADS_APP_ID = "platform-app";
  process.env.META_LEAD_ADS_APP_SECRET = "platform-secret";
  process.env.META_GRAPH_VERSION = "v26.0";
  process.env.ENCRYPTION_KEY = "0".repeat(64);
  vi.unstubAllGlobals();
});

describe("manual-verify", () => {
  it("accepts a valid token and lists multiple accounts", async () => {
    vi.stubGlobal("fetch", graphFetch(okHandler));
    const res = await manualVerify(post({ access_token: "sys-token" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { accounts: Array<{ id: string }>; valid: boolean };
    expect(json.valid).toBe(true);
    expect(json.accounts.map((a) => a.id).sort()).toEqual(["act_10001", "act_20002"]);
  });

  it("verifies a supplied account directly with an Insights probe", async () => {
    vi.stubGlobal("fetch", graphFetch(okHandler));
    const res = await manualVerify(post({ access_token: "sys-token", ad_account_id: "10001" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { direct: { id: string }; insights_ok: boolean };
    expect(json.direct.id).toBe("act_10001");
    expect(json.insights_ok).toBe(true);
  });

  it("rejects invalid tokens (401) without echoing them", async () => {
    vi.stubGlobal("fetch", graphFetch(() => ({
      status: 400,
      body: { error: { message: "Invalid OAuth access token.", code: 190 } },
    })));
    const res = await manualVerify(post({ access_token: "bad-token" }));
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain("bad-token");
  });

  it("rejects expired tokens as invalid", async () => {
    vi.stubGlobal("fetch", graphFetch(() => ({
      status: 400,
      body: { error: { message: "Session has expired.", code: 190, error_subcode: 463 } },
    })));
    const res = await manualVerify(post({ access_token: "expired-token" }));
    expect(res.status).toBe(401);
  });

  it("rejects tokens without advertising access (403)", async () => {
    vi.stubGlobal("fetch", graphFetch((url) => {
      if (url.includes("/me/adaccounts")) {
        return { status: 403, body: { error: { message: "(#200) Requires ads_read permission.", code: 200 } } };
      }
      return okHandler(url);
    }));
    const res = await manualVerify(post({ access_token: "weak-token" }));
    expect(res.status).toBe(403);
  });

  it("asks for an account ID when discovery is empty", async () => {
    vi.stubGlobal("fetch", graphFetch((url) => {
      if (url.includes("/me/adaccounts")) return { status: 200, body: { data: [] } };
      return okHandler(url);
    }));
    const res = await manualVerify(post({ access_token: "scoped-token" }));
    expect(res.status).toBe(403);
  });

  it("rejects non-owners", async () => {
    h.authed = false;
    vi.stubGlobal("fetch", graphFetch(okHandler));
    const res = await manualVerify(post({ access_token: "sys-token" }));
    expect(res.status).toBe(403);
  });
});

describe("manual-connect", () => {
  it("connects verified accounts, encrypts the token, enqueues sync", async () => {
    vi.stubGlobal("fetch", graphFetch(okHandler));
    const res = await manualConnect(post({ access_token: "sys-token", ad_account_ids: ["10001", "act_20002"] }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { connected: Array<{ ad_account_id: string }> };
    expect(json.connected.map((c) => c.ad_account_id).sort()).toEqual(["act_10001", "act_20002"]);
    const stored = h.connections.get("acct-1|act_10001") as Record<string, unknown>;
    expect(stored.status).toBe("connected");
    expect(stored.access_token).not.toBe("sys-token");
    expect(String(stored.access_token).split(":")).toHaveLength(3);
    expect(h.syncUpserts).toHaveLength(2);
  });

  it("refuses IDs outside the token's verified set", async () => {
    vi.stubGlobal("fetch", graphFetch(okHandler));
    const res = await manualConnect(post({ access_token: "sys-token", ad_account_ids: ["99999"] }));
    expect(res.status).toBe(403);
    expect(h.connections.size).toBe(0);
  });

  it("skips inactive accounts without storing them", async () => {
    vi.stubGlobal("fetch", graphFetch((url) => {
      if (url.includes("/act_20002") && !url.includes("/insights")) {
        return { status: 200, body: { ...discovery.data[1], account_status: 2 } };
      }
      return okHandler(url);
    }));
    const res = await manualConnect(post({ access_token: "sys-token", ad_account_ids: ["20002"] }));
    expect(res.status).toBe(403);
    expect(h.connections.size).toBe(0);
  });
});

describe("update-token", () => {
  it("validates the new token before replacing the old one", async () => {
    const { encrypt: enc } = await import("@/lib/whatsapp/encryption");
    h.connections.set("acct-1|act_10001", {
      account_id: "acct-1", ad_account_id: "act_10001", status: "connected",
      access_token: enc("old-token"), generation: 1,
    });
    vi.stubGlobal("fetch", graphFetch(okHandler));
    const res = await updateToken(post({ ad_account_id: "10001", access_token: "new-token" }));
    expect(res.status).toBe(200);
    const { decrypt: dec } = await import("@/lib/whatsapp/encryption");
    const stored = h.connections.get("acct-1|act_10001") as Record<string, unknown>;
    expect(dec(stored.access_token as string)).toBe("new-token");
    expect(stored.generation).toBe(2);
  });

  it("leaves the old token when the new one fails verification", async () => {
    const { encrypt: enc, decrypt: dec } = await import("@/lib/whatsapp/encryption");
    h.connections.set("acct-1|act_10001", {
      account_id: "acct-1", ad_account_id: "act_10001", status: "connected",
      access_token: enc("old-token"), generation: 1,
    });
    vi.stubGlobal("fetch", graphFetch(() => ({
      status: 400,
      body: { error: { message: "Invalid OAuth access token.", code: 190 } },
    })));
    const res = await updateToken(post({ ad_account_id: "act_10001", access_token: "bad-token" }));
    expect(res.status).not.toBe(200);
    const stored = h.connections.get("acct-1|act_10001") as Record<string, unknown>;
    expect(dec(stored.access_token as string)).toBe("old-token");
  });

  it("is tenant-isolated (404 for another tenant's account)", async () => {
    const { encrypt: enc } = await import("@/lib/whatsapp/encryption");
    h.connections.set("acct-9|act_10001", {
      account_id: "acct-9", ad_account_id: "act_10001", status: "connected",
      access_token: enc("x"), generation: 1,
    });
    vi.stubGlobal("fetch", graphFetch(okHandler));
    const res = await updateToken(post({ ad_account_id: "act_10001", access_token: "new-token" }));
    expect(res.status).toBe(404);
  });
});

describe("verify-connection", () => {
  it("probes a stored connection and reports live metadata", async () => {
    const { encrypt: enc } = await import("@/lib/whatsapp/encryption");
    h.connections.set("acct-1|act_10001", {
      account_id: "acct-1", ad_account_id: "act_10001", status: "connected",
      access_token: enc("sys-token"), generation: 1,
    });
    vi.stubGlobal("fetch", graphFetch(okHandler));
    const res = await verifyConnection(post({ ad_account_id: "act_10001" }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { insights_ok: boolean; account: { account_name: string } };
    expect(json.insights_ok).toBe(true);
    expect(json.account.account_name).toBe("Account One");
  });

  it("flags revoked tokens and marks reauth", async () => {
    const { encrypt: enc } = await import("@/lib/whatsapp/encryption");
    h.connections.set("acct-1|act_10001", {
      account_id: "acct-1", ad_account_id: "act_10001", status: "connected",
      access_token: enc("dead"), generation: 1,
    });
    vi.stubGlobal("fetch", graphFetch(() => ({
      status: 400,
      body: { error: { message: "Invalid OAuth access token.", code: 190 } },
    })));
    const res = await verifyConnection(post({ ad_account_id: "act_10001" }));
    expect(res.status).toBe(401);
    const stored = h.connections.get("acct-1|act_10001") as Record<string, unknown>;
    expect(stored.status).toBe("needs_reauth");
  });
});

describe("disconnect and reconnect", () => {
  it("revokes without deleting history, then manual-connect restores", async () => {
    const { encrypt: enc, decrypt: dec } = await import("@/lib/whatsapp/encryption");
    h.connections.set("acct-1|act_10001", {
      account_id: "acct-1", ad_account_id: "act_10001", status: "connected",
      access_token: enc("sys-token"), generation: 1,
    });
    const dres = await disconnect(post({ ad_account_id: "act_10001" }));
    expect(dres.status).toBe(200);
    const revoked = h.connections.get("acct-1|act_10001") as Record<string, unknown>;
    expect(revoked.status).toBe("revoked");
    expect(revoked.access_token).toBeNull();
    vi.stubGlobal("fetch", graphFetch(okHandler));
    const cres = await manualConnect(post({ access_token: "sys-token-2", ad_account_ids: ["10001"] }));
    expect(cres.status).toBe(200);
    const restored = h.connections.get("acct-1|act_10001") as Record<string, unknown>;
    expect(restored.status).toBe("connected");
    expect(dec(restored.access_token as string)).toBe("sys-token-2");
  });
});
