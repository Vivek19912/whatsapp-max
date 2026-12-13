// Manual System User token verification — server logic with stubbed Meta.

import { describe, expect, it, vi } from "vitest";

import { MetaAdsGraphError } from "@/lib/meta-ads-analytics/graph-client";
import {
  ManualVerifyError,
  probeConnectedAccount,
  verifyManualToken,
} from "@/lib/meta-ads-analytics/manual-verify";

const config = { appId: "platform-app", appSecret: "platform-secret", graphVersion: "v26.0" };

function stubFetch(handler: (url: string) => { status: number; body: unknown }) {
  return vi.fn(async (url: string) => {
    const { status, body } = handler(url);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

const meOk = { id: "user-9", name: "Sys User" };
const discovery = {
  data: [
    { id: "act_10001", name: "Account One", account_status: 1, currency: "INR", timezone_name: "Asia/Kolkata" },
    { id: "act_20002", name: "Account Two", account_status: 1, currency: "USD", timezone_name: "America/New_York" },
  ],
};
const directMeta = { id: "act_30003", name: "Scoped Account", account_status: 1, currency: "USD", timezone_name: "UTC" };

function graphOk(url: string): { status: number; body: unknown } {
  if (url.includes("/me/adaccounts")) return { status: 200, body: discovery };
  if (url.includes("/me?") || url.endsWith("/me")) return { status: 200, body: meOk };
  if (url.includes("/act_30003?") || url.includes("/act_30003/insights")) {
    return url.includes("/insights")
      ? { status: 200, body: { data: [{ spend: "10", impressions: "100" }] } }
      : { status: 200, body: directMeta };
  }
  if (url.includes("/act_10001/insights") || url.includes("/act_20002/insights")) {
    return { status: 200, body: { data: [{ spend: "5", impressions: "50" }] } };
  }
  if (url.includes("/act_10001") || url.includes("/act_20002")) {
    const id = url.includes("act_10001") ? "act_10001" : "act_20002";
    const row = discovery.data.find((d) => d.id === id) ?? discovery.data[0];
    return { status: 200, body: row };
  }
  return { status: 200, body: { data: [] } };
}

describe("verifyManualToken", () => {
  it("verifies a valid token and discovers multiple accounts", async () => {
    const fetchImpl = stubFetch(graphOk);
    const out = await verifyManualToken({ token: "sys-token", config, fetchImpl });
    expect(out.metaUserId).toBe("user-9");
    expect(out.accounts).toHaveLength(2);
    expect(out.accounts[0]).toMatchObject({ id: "act_10001", currency: "INR", timezone: "Asia/Kolkata" });
    expect(out.directAccount).toBeNull();
    expect(out.insightsOk).toBe(false);
  });

  it("verifies a supplied account directly and probes Insights", async () => {
    const fetchImpl = stubFetch(graphOk);
    const out = await verifyManualToken({ token: "sys-token", adAccountId: "10001", config, fetchImpl });
    expect(out.directAccount).toMatchObject({ id: "act_10001" });
    expect(out.insightsOk).toBe(true);
  });

  it("falls back to direct verification when discovery is empty (scoped token)", async () => {
    const fetchImpl = stubFetch((url) => {
      if (url.includes("/me/adaccounts")) return { status: 200, body: { data: [] } };
      return graphOk(url);
    });
    const out = await verifyManualToken({ token: "scoped-token", adAccountId: "act_30003", config, fetchImpl });
    expect(out.accounts).toHaveLength(0);
    expect(out.directAccount).toMatchObject({ id: "act_30003", name: "Scoped Account" });
    expect(out.insightsOk).toBe(true);
  });

  it("requires an account ID when discovery is empty", async () => {
    const fetchImpl = stubFetch((url) => {
      if (url.includes("/me/adaccounts")) return { status: 200, body: { data: [] } };
      return graphOk(url);
    });
    await expect(verifyManualToken({ token: "scoped-token", config, fetchImpl })).rejects.toMatchObject({
      name: "ManualVerifyError",
      status: 403,
    });
  });

  it("rejects invalid tokens without leaking details", async () => {
    const fetchImpl = stubFetch(() => ({
      status: 400,
      body: { error: { message: "Invalid OAuth access token.", code: 190 } },
    }));
    await expect(verifyManualToken({ token: "bad", config, fetchImpl })).rejects.toMatchObject({ status: 401 });
  });

  it("rejects expired tokens as invalid", async () => {
    const fetchImpl = stubFetch(() => ({
      status: 400,
      body: { error: { message: "Session has expired.", code: 190, error_subcode: 463 } },
    }));
    await expect(verifyManualToken({ token: "expired", config, fetchImpl })).rejects.toMatchObject({ status: 401 });
  });

  it("rejects tokens without advertising access", async () => {
    const fetchImpl = stubFetch((url) => {
      if (url.includes("/me/adaccounts")) {
        return { status: 403, body: { error: { message: "(#200) Requires ads_read permission.", code: 200 } } };
      }
      return graphOk(url);
    });
    // ads_read denial surfaces as a graph (permission) error, not auth.
    await expect(verifyManualToken({ token: "no-perms", config, fetchImpl })).rejects.toSatisfy(
      (e) => e instanceof ManualVerifyError || e instanceof MetaAdsGraphError,
    );
  });

  it("rejects direct accounts the token cannot read", async () => {
    const fetchImpl = stubFetch((url) => {
      if (url.includes("/act_99999")) {
        return { status: 400, body: { error: { message: "Unsupported get request.", code: 100 } } };
      }
      return graphOk(url);
    });
    await expect(
      verifyManualToken({ token: "sys-token", adAccountId: "99999", config, fetchImpl }),
    ).rejects.toSatisfy((e) => e instanceof Error);
  });

  it("rejects when the Insights probe fails authorization", async () => {
    const fetchImpl = stubFetch((url) => {
      if (url.includes("/insights")) {
        return { status: 403, body: { error: { message: "(#200) Requires ads_read.", code: 200 } } };
      }
      return graphOk(url);
    });
    await expect(
      verifyManualToken({ token: "sys-token", adAccountId: "10001", config, fetchImpl }),
    ).rejects.toSatisfy((e) => e instanceof Error);
  });
});

describe("probeConnectedAccount", () => {
  it("returns live account metadata after a successful probe", async () => {
    const fetchImpl = stubFetch(graphOk);
    const out = await probeConnectedAccount({ adAccountId: "act_10001", token: "sys-token", config, fetchImpl });
    expect(out).toMatchObject({ id: "act_10001", name: "Account One" });
  });

  it("maps revoked tokens to 401", async () => {
    const fetchImpl = stubFetch(() => ({
      status: 400,
      body: { error: { message: "Invalid OAuth access token.", code: 190 } },
    }));
    await expect(
      probeConnectedAccount({ adAccountId: "act_10001", token: "dead", config, fetchImpl }),
    ).rejects.toMatchObject({ status: 401 });
  });
});
