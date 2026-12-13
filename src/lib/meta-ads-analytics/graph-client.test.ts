import { describe, expect, it, vi } from "vitest";

import {
  META_ADS_ACTION_ATTRIBUTION_WINDOWS,
  META_ADS_ACTION_REPORT_TIME,
  META_ADS_ATTRIBUTION_KEY,
  metaAdsReportingParams,
} from "@/lib/meta-ads-analytics/config";
import { adsGraphRequest, MetaAdsGraphError } from "@/lib/meta-ads-analytics/graph-client";

const config = { appId: "123", appSecret: "secret", graphVersion: "v26.0" };

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("adsGraphRequest", () => {
  it("returns parsed rows on success", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { data: [{ spend: "10.5" }] }));
    const out = await adsGraphRequest<{ data: Array<{ spend: string }> }>("/act_1/insights", {
      params: { fields: "spend" },
      token: "tok",
      config,
      fetchImpl,
    });
    expect(out.data).toEqual([{ spend: "10.5" }]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries rate limits with backoff and then succeeds", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(429, { error: { message: "Rate limited", code: 4 } }))
      .mockResolvedValueOnce(jsonResponse(200, { data: [] }));
    const onUsage = vi.fn();
    const out = await adsGraphRequest<{ data: unknown[] }>("/act_1/insights", {
      params: {},
      token: "tok",
      config,
      fetchImpl,
      backoffBaseMs: 1,
      onUsage,
    });
    expect(out.data).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(onUsage).toHaveBeenCalled();
  });

  it("does not retry auth errors and surfaces needs_reauth signal", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(400, { error: { message: "Invalid OAuth access token", type: "OAuthException", code: 190 } }),
    );
    const err = await adsGraphRequest("/me", { token: "bad", config, fetchImpl }).catch((e) => e);
    expect(err).toBeInstanceOf(MetaAdsGraphError);
    expect((err as MetaAdsGraphError).code).toBe("auth_error");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("surfaces permission errors without retrying", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(403, { error: { message: "(#200) Requires ads_management permission", type: "OAuthException", code: 200 } }),
    );
    const err = await adsGraphRequest("/act_1", { token: "tok", config, fetchImpl, maxAttempts: 3 }).catch((e) => e);
    expect(err).toBeInstanceOf(MetaAdsGraphError);
    expect((err as MetaAdsGraphError).code).toBe("graph_error");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("never puts the token in thrown messages", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(500, { error: { message: "Oops", code: 1 } }));
    const err = await adsGraphRequest("/x", { token: "SECRET-TOKEN-ABC", config, fetchImpl, maxAttempts: 1 }).catch((e) => e);
    expect(String((err as Error).message)).not.toContain("SECRET-TOKEN-ABC");
  });
});

describe("reporting configuration pinning", () => {
  it("canonical key matches the explicit request parameters", () => {
    expect(META_ADS_ATTRIBUTION_KEY).toBe("att7d_click_1d_view");
    expect([...META_ADS_ACTION_ATTRIBUTION_WINDOWS]).toEqual(["7d_click", "1d_view"]);
    expect(META_ADS_ACTION_REPORT_TIME).toBe("conversion");
    expect(metaAdsReportingParams()).toMatchObject({
      action_attribution_windows: "7d_click,1d_view",
      action_report_time: "conversion",
      use_unified_attribution_setting: "false",
    });
  });
});
