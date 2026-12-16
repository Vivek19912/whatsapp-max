// Meta Ads Analytics — dashboard cards (presentational only).
//
// Compact KPI cards (no icons, equal heights) and stacked daily bar
// charts with capped bar widths. All data shaping happens in the page;
// these components only render what they get — null values render as
// gaps (unverified), zeros render as zero-height segments.
"use client";

import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { Card, CardContent } from "@/components/ui/card";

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

export function PrimaryStat({ title, value, stale }: { title: string; value: string; stale?: boolean }) {
  return (
    <div className="flex h-full flex-col justify-center gap-2 rounded-xl border border-border bg-card p-5">
      <p className="text-sm font-medium text-muted-foreground">{title}</p>
      <p className="text-[32px] leading-none font-semibold tracking-[-0.75px] tabular-nums text-foreground">
        {value}
        {stale ? (
          <span className="ml-2 align-middle text-xs font-medium tracking-normal text-muted-foreground">stale</span>
        ) : null}
      </p>
    </div>
  );
}

export interface StackSegment {
  key: string;
  label: string;
  color: string;
}

export interface StackedRow {
  date: string;
  total: number | null;
  values: Record<string, number | null>;
  other: number | null;
}

/**
 * Stacked daily bar chart: one vertical bar per day, split into
 * per-campaign segments with an optional "Other" remainder on top.
 * Nulls render as gaps (unverified dates); confirmed zeros render as
 * zero-height segments. With no segments at all it degrades to the
 * plain single-series bar (account total only).
 */
export function DailyBarCard({
  title,
  data,
  segments,
  other,
  currency,
  isLeads,
}: {
  title: string;
  data: StackedRow[];
  segments: StackSegment[];
  other: { label: string; color: string } | null;
  currency: string | null;
  isLeads: boolean;
}) {
  // ~12 date labels no matter the span (1 day → every label, Maximum → thinned).
  const interval = Math.max(0, Math.ceil(data.length / 12) - 1);
  const fmtTotal = (v: number | null) =>
    v === null ? "N/A" : isLeads ? fmtInt(v) : fmtMoney(v, currency);
  const fmtSeg = (v: number | null) =>
    v === null ? "N/A" : isLeads ? fmtInt(v) : fmtMoney(v, currency);
  // Stack order: campaigns bottom-up, "Other" on top. Only the topmost
  // bar element carries rounded corners.
  const bars: Array<{ key: string; label: string; color: string; get: (r: StackedRow) => number | null }> = [
    ...segments.map((s) => ({ key: s.key, label: s.label, color: s.color, get: (r: StackedRow) => r.values[s.key] ?? null })),
    ...(other ? [{ key: "__other__", label: other.label, color: other.color, get: (r: StackedRow) => r.other }] : []),
  ];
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
              {isLeads ? (
                <YAxis
                  tick={{ fontSize: 11 }}
                  tickLine={false}
                  axisLine={false}
                  width={32}
                  allowDecimals={false}
                  tickFormatter={(v: number | string) => fmtInt(v)}
                />
              ) : (
                <YAxis
                  tick={{ fontSize: 11 }}
                  tickLine={false}
                  axisLine={false}
                  width={44}
                  tickFormatter={(v: number | string) => fmtAxisMoney(v, currency)}
                />
              )}
              <Tooltip
                content={({ active, payload, label }: { active?: boolean; payload?: readonly unknown[]; label?: unknown }) => {
                  if (!active || !payload || payload.length === 0) return null;
                  const row = data.find((d) => d.date === label);
                  if (!row) return null;
                  return (
                    <div className="rounded-[10px] border border-border bg-popover px-2.5 py-2 text-xs shadow-[0_8px_24px_rgba(15,23,42,0.12)]">
                      <p className="font-semibold text-foreground">{String(label ?? "")}</p>
                      {row.total === null ? (
                        <p className="mt-0.5 text-muted-foreground">No verified data yet</p>
                      ) : (
                        <p className="mt-0.5 text-muted-foreground">
                          {fmtTotal(row.total)} total
                        </p>
                      )}
                      {bars.map((b) => {
                        const v = b.get(row);
                        if (v === null || v <= 0) return null;
                        return (
                          <p key={b.key} className="mt-0.5 flex items-center gap-1.5 text-foreground">
                            <span className="inline-block h-2 w-2 shrink-0 rounded-sm" style={{ backgroundColor: b.color }} />
                            <span className="max-w-48 truncate">{b.label}</span>
                            <span className="ml-auto pl-2 tabular-nums">{fmtSeg(v)}</span>
                          </p>
                        );
                      })}
                    </div>
                  );
                }}
                cursor={{ fill: "var(--muted)", opacity: 0.35 }}
              />
              {bars.length === 0 ? (
                <Bar dataKey="total" name={title} fill="var(--color-primary, #2563eb)" radius={[4, 4, 0, 0]} maxBarSize={30} />
              ) : (
                bars.map((b, i) => (
                  <Bar
                    key={b.key}
                    dataKey={b.get}
                    name={b.label}
                    stackId="v"
                    fill={b.color}
                    radius={i === bars.length - 1 ? [4, 4, 0, 0] : 0}
                    maxBarSize={30}
                  />
                ))
              )}
            </BarChart>
          </ResponsiveContainer>
        </div>
        {bars.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1" aria-label={`${title} legend`}>
            {bars.map((b) => (
              <span key={b.key} className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm" style={{ backgroundColor: b.color }} />
                <span className="max-w-56 truncate">{b.label}</span>
              </span>
            ))}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
