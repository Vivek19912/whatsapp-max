// GET /api/meta-ads-analytics/cron
//
// Scheduled sync worker (EC2 crontab; Vercel cron is ignored on the
// long-lived host). Secret-gated like every other cron route.
// Bounded: at most 2 accounts per invocation, 60-day lookback clamp.
import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/flows/admin-client";
import { metaAdsAnalyticsConfig } from "@/lib/meta-ads-analytics/config";
import { runDueSyncs } from "@/lib/meta-ads-analytics/sync";

export const dynamic = "force-dynamic";

function authorized(request: Request): boolean {
  const expected = [process.env.CRON_SECRET, process.env.AUTOMATION_CRON_SECRET].filter(Boolean) as string[];
  if (expected.length === 0) return false;
  const header = request.headers.get("x-cron-secret") ?? "";
  const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const supplied = header || bearer;
  if (!supplied) return false;
  const a = Buffer.from(supplied, "utf8");
  return expected.some((exp) => {
    const b = Buffer.from(exp, "utf8");
    return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
  });
}

export async function GET(request: Request) {
  try {
    if (!authorized(request)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const config = metaAdsAnalyticsConfig();
    if (!config) {
      return NextResponse.json({ error: "Meta Ads Analytics is not configured on this server." }, { status: 503 });
    }
    const admin = supabaseAdmin();
    // Limit + interval come from env (defaults: 2 accounts/run, 60-min cadence).
    const results = await runDueSyncs({ db: admin, config, claimedBy: "cron" });
    return NextResponse.json({ ok: true, processed: results.length, results });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Sync failed";
    return NextResponse.json({ error: message.slice(0, 200) }, { status: 500 });
  }
}