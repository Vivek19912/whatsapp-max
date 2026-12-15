// Meta Ads Analytics — dashboard cards (presentational only).
//
// Compact KPI cards (no icons, equal heights) and daily bar charts
// with capped bar widths. All data shaping happens in the page via
// expandDailySeries; these components only render what they get —
// null values render as gaps (unverified), zeros render as zeros.
"use client";

import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { Card, CardContent } from "@/components/ui/card";
import type { ChartPoint } from "@/lib/meta-ads-analytics/client";

export function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : null;
}

export function fmtInt(v: unknown): string {
  const n = num(v);
  return n === null ? "N/A" : Math.trunc(n).toLocaleString("en-IN");
}

export function fmtMoney(v: unknown, currency: string | null): string {
  const n = num(v);
  if (n === null) return "N/A";
  try {
    return new Intl.NumberFormat(currency?.toUpperCase() === "INR" ? "en-IN" : "en-US", {
      style: "currency",
      currency: (currency || "USD").toUpperCase(),
      maximumFractionDigits: 2,
    }).format(n);
  } catch {
    return `${currency ?? ""} ${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`.trim();
  }
}

/** Compact axis money: ₹500, ₹1k, ₹2k (USD falls back to $). */
export function fmtAxisMoney(v: number | string, currency: string | null): string {
  const n = typeof v === "string" ? Number(v) : v;
  if (!Number.isFinite(n)) return "";
  const sym = currency?.toUpperCase() === "INR" ? "₹" : currency ? `${currency} ` : "";
  const a = Math.abs(n);
  if (a >= 1000) {
    const k = n / 1000;
    return `${sym}${Number.isInteger(k) ? String(k) : k.toFixed(1)}k`;
  }
  return `${sym}${Math.trunc(n)}`;
}

export function PrimaryStat({ title, value, subtitle }: { title: string; value: string; subtitle: string }) {
  return (
    <div className="flex h-full flex-col justify-between gap-1 rounded-xl border border-border bg-card p-4">
      <p className="text-[13px] font-medium text-muted-foreground">{title}</p>
      <p className="text-[28px] leading-none font-bold tracking-tight tabular-nums text-foreground">{value}</p>
      <p className="text-xs text-muted-foreground">{subtitle}</p>
    </div>
  );
}

const TOOLTIP_STYLE = {
  borderRadius: 10,
  border: "1px solid var(--border)",
  background: "var(--popover)",
  color: "var(--foreground)",
  fontSize: 12,
  boxShadow: "0 8px 24px rgba(15, 23, 42, 0.12)",
  padding: "8px 10px",
} as const;

export function DailyBarCard({
  title,
  data,
  dataKey,
  currency,
}: {
  title: string;
  data: ChartPoint[];
  dataKey: "spend" | "leads";
  currency: string | null;
}) {
  // ~12 date labels no matter the span (1 day → every label, Maximum → thinned).
  const interval = Math.max(0, Math.ceil(data.length / 12) - 1);
  return (
    <Card className="h-full">
      <CardContent className="flex h-full flex-col p-4">
        <h2 className="text-sm font-semibold">{title}</h2>
        <div className="mt-1 h-[240px] w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="28%">
              <CartesianGrid vertical={false} strokeDasharray="3 3" className="stroke-border" />
              <XAxis
                dataKey="date"
                tick={{ fontSize: 11 }}
                tickLine={false}
                axisLine={{ stroke: "var(--border)" }}
                interval={interval}
                minTickGap={16}
              />
              {dataKey === "spend" ? (
                <YAxis
                  tick={{ fontSize: 11 }}
                  tickLine={false}
                  axisLine={false}
                  width={44}
                  tickFormatter={(v: number | string) => fmtAxisMoney(v, currency)}
                />
              ) : (
                <YAxis
                  tick={{ fontSize: 11 }}
                  tickLine={false}
                  axisLine={false}
                  width={32}
                  allowDecimals={false}
                  tickFormatter={(v: number | string) => fmtInt(v)}
                />
              )}
              <Tooltip
                contentStyle={{ ...TOOLTIP_STYLE }}
                labelStyle={{ fontWeight: 600, marginBottom: 2 }}
                cursor={{ fill: "var(--muted)", opacity: 0.35 }}
                formatter={(v) => (dataKey === "spend" ? fmtMoney(Number(v), currency) : fmtInt(Number(v)))}
              />
              <Bar
                dataKey="value"
                name={title}
                fill="var(--color-primary, #2563eb)"
                radius={[4, 4, 0, 0]}
                maxBarSize={30}
              />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  );
}
