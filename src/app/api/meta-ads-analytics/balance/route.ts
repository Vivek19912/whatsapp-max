// GET /api/meta-ads-analytics/balance?ad_account=act_<id> — available
// prepaid funds for one connected ad account. Owner-only, tenant-scoped
// via the caller's own connection row (404 covers foreign, missing and
// revoked connections alike). Never cached, never stored.
//
// Prepaid: verified STORED_BALANCE (funding type 20) display figure —
// verified only when the string reads as an available-funds statement
// (see parseStoredBalanceFunds); bare numbers, including bare zeros,
// are unavailable, never verified. The type-20 source is authoritative
// regardless of the is_prepay_account flag: accounts can hold stored
// funds without being flagged prepaid, so the flag must never gate
// fund display. is_prepay_account is used only to label the no-funds
// postpaid case.
// Postpaid: N/A ("Postpaid billing") — Meta's `balance` is the bill due,
// never available funds, and is deliberately not exposed here.
// Anything else (no type-20 source, unparseable figure, Meta error):
// N/A ("Balance unavailable"). Tokens and funding details never leave
// the server; only the numeric result and its currency do.
import { NextResponse } from "next/server";

import {
  errorResponse,
  requireOwnerContext,
  validatedAdAccountId,
} from "@/lib/meta-ads-analytics/api-auth";
import { parseStoredBalanceFunds } from "@/lib/meta-ads-analytics/balance";
import { metaAdsAnalyticsConfig } from "@/lib/meta-ads-analytics/config";
import { adsGraphRequest } from "@/lib/meta-ads-analytics/graph-client";
import { getAdsConnectionToken } from "@/lib/meta-ads-analytics/store";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" } as const;

export async function GET(request: Request) {
  try {
    const ctx = await requireOwnerContext();
    const adAccountId = validatedAdAccountId(new URL(request.url).searchParams.get("ad_account"));
    if (!adAccountId) return NextResponse.json({ error: "Select an advertising account." }, { status: 400 });
    const conn = await getAdsConnectionToken(ctx.supabase, ctx.accountId, adAccountId);
    if (!conn) return NextResponse.json({ error: "Advertising account not connected." }, { status: 404 });
    const config = metaAdsAnalyticsConfig();
    if (!config) return NextResponse.json({ error: "Meta Ads is not configured on this server." }, { status: 503 });

    let row: Record<string, unknown>;
    try {
      row = await adsGraphRequest<Record<string, unknown>>(`/${adAccountId}`, {
        params: { fields: "is_prepay_account,currency,funding_source_details{id,type,display_string}" },
        token: conn.token,
        config,
      });
    } catch (err) {
      // A balance read must never break the dashboard: report unavailable.
      console.error("[meta-ads-analytics/balance] Meta read failed:", err instanceof Error ? err.message : err);
      return NextResponse.json(
        { status: "unavailable", amount: null, currency: null, fetchedAt: new Date().toISOString() },
        { headers: noStore },
      );
    }

    const currency = typeof row.currency === "string" ? row.currency.toUpperCase() : null;
    const fetchedAt = new Date().toISOString();
    const fs = (row.funding_source_details ?? null) as { type?: unknown; display_string?: unknown } | null;
    // A STORED_BALANCE source (type 20) carries the prepaid funds figure
    // in its display string — regardless of the is_prepay_account flag.
    // (Proven live: an account with is_prepay_account=false and a Visa
    // primary source can still sit beside stored funds; conversely the
    // flag alone never proves a readable figure exists.)
    if (typeof fs === "object" && fs !== null && fs.type === 20 && typeof fs.display_string === "string") {
      const parsed = parseStoredBalanceFunds(fs.display_string, currency);
      if (parsed) {
        return NextResponse.json(
          { status: "verified", amount: parsed.amount, currency: parsed.currency, fetchedAt },
          { headers: noStore },
        );
      }
      return NextResponse.json({ status: "unavailable", amount: null, currency, fetchedAt }, { headers: noStore });
    }
    if (row.is_prepay_account === false) {
      return NextResponse.json({ status: "postpaid", amount: null, currency, fetchedAt }, { headers: noStore });
    }
    return NextResponse.json({ status: "unavailable", amount: null, currency, fetchedAt }, { headers: noStore });
  } catch (err) {
    return errorResponse(err);
  }
}
