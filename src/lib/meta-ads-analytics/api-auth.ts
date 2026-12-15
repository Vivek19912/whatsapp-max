// Shared helpers for Meta Ads Analytics routes (server-only).
import { NextResponse } from "next/server";

import { ForbiddenError, getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { META_ADS_MAX_RANGE_DAYS } from "./limits";

export interface AnalyticsContext {
  supabase: Awaited<ReturnType<typeof getCurrentAccount>>["supabase"];
  accountId: string;
}

export async function requireOwnerContext(): Promise<AnalyticsContext> {
  const ctx = await getCurrentAccount();
  if (!ctx || ctx.role !== "owner") {
    throw new ForbiddenError("Owner access required.");
  }
  return { supabase: ctx.supabase, accountId: ctx.accountId };
}

export function validatedAdAccountId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  const m = t.match(/^(?:act_)?(\d{5,25})$/);
  return m ? `act_${m[1]}` : null;
}

export function validatedRange(from: unknown, to: unknown): { from: string; to: string } | null {
  if (typeof from !== "string" || typeof to !== "string") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return null;
  if (from > to) return null;
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  // Ceiling matches the SQL guards (migration 211): the Maximum preset
  // spans up to 37 months of Meta retention (~1126 days).
  if (!Number.isFinite(days) || days < 0 || days > META_ADS_MAX_RANGE_DAYS) return null;
  return { from, to };
}

export function errorResponse(err: unknown): NextResponse {
  return toErrorResponse(err);
}
