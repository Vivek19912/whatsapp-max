import { describe, expect, it } from "vitest";

import { evaluateRefresh, META_ADS_REFRESH_COOLDOWN_MS } from "@/lib/meta-ads-analytics/refresh-policy";
import { syncIntervalMinutes, syncWorkerLimit } from "@/lib/meta-ads-analytics/sync";

describe("manual refresh policy", () => {
  const NOW = Date.parse("2026-12-13T12:00:00Z");
  it("blocks while a fresh claim is running", () => {
    const r = evaluateRefresh(
      { status: "running", claimed_at: new Date(NOW - 60_000).toISOString(), last_success_at: null },
      NOW,
    );
    expect(r.action).toBe("running");
  });
  it("treats a stale claim as not running (worker may have died)", () => {
    const r = evaluateRefresh(
      { status: "running", claimed_at: new Date(NOW - 20 * 60_000).toISOString(), last_success_at: null },
      NOW,
    );
    expect(r.action).toBe("proceed");
  });
  it("enforces a cooldown after success", () => {
    const r = evaluateRefresh(
      { status: "succeeded", claimed_at: null, last_success_at: new Date(NOW - 60_000).toISOString() },
      NOW,
    );
    expect(r.action).toBe("cooldown");
    if (r.action === "cooldown") expect(r.retryInSec).toBeGreaterThan(0);
  });
  it("allows refresh after the cooldown window", () => {
    const r = evaluateRefresh(
      { status: "succeeded", claimed_at: null, last_success_at: new Date(NOW - META_ADS_REFRESH_COOLDOWN_MS - 1000).toISOString() },
      NOW,
    );
    expect(r.action).toBe("proceed");
  });
  it("allows refresh when nothing ever succeeded", () => {
    expect(evaluateRefresh(null, NOW)).toEqual({ action: "proceed" });
    expect(evaluateRefresh({ status: "failed", claimed_at: null, last_success_at: null }, NOW).action).toBe("proceed");
  });
});

describe("worker configuration bounds", () => {
  it("caps accounts per run and validates intervals", () => {
    expect(syncWorkerLimit({} as NodeJS.ProcessEnv)).toBe(2);
    expect(syncWorkerLimit({ META_ADS_SYNC_MAX_ACCOUNTS: "50" } as unknown as NodeJS.ProcessEnv)).toBe(5);
    expect(syncIntervalMinutes({} as NodeJS.ProcessEnv)).toBe(60);
    expect(syncIntervalMinutes({ META_ADS_SYNC_INTERVAL_MINUTES: "5" } as unknown as NodeJS.ProcessEnv)).toBe(15);
    expect(syncIntervalMinutes({ META_ADS_SYNC_INTERVAL_MINUTES: "5000" } as unknown as NodeJS.ProcessEnv)).toBe(24 * 60);
  });
});
