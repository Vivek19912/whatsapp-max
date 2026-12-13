// withTimeout — bounded waits so a stalled request surfaces an error
// instead of hanging the dashboard on skeletons forever.

import { describe, expect, it } from "vitest";

import { withTimeout } from "@/lib/meta-ads-analytics/client";

describe("withTimeout", () => {
  it("resolves with the wrapped value when fast enough", async () => {
    await expect(withTimeout(Promise.resolve(42), 1000, "T")).resolves.toBe(42);
  });

  it("rejects after the budget instead of hanging", async () => {
    const hanging = new Promise<never>(() => {});
    await expect(withTimeout(hanging, 20, "Sync status")).rejects.toThrow("Sync status timed out.");
  });

  it("propagates the inner rejection", async () => {
    await expect(withTimeout(Promise.reject(new Error("boom")), 1000, "T")).rejects.toThrow("boom");
  });
});
