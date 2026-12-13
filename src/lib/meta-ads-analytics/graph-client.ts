// ============================================================
// Meta Ads Analytics — Insights Graph client (read-only GETs).
//
// Bounded retries on rate-limit/5xx (codes 4/17/32/613 + HTTP 429),
// bounded pagination, usage-header capture. Never logs tokens.
// Auth failures (102/190/463) are surfaced, never retried.
// ============================================================

import crypto from "node:crypto";

import type { MetaAdsAnalyticsConfig } from "./config";

export interface AdsGraphErrorShape {
  code: "auth_error" | "rate_limited" | "graph_error";
  message: string;
  httpStatus?: number;
  graphCode?: number;
  graphSubcode?: number;
}

export class MetaAdsGraphError extends Error {
  readonly code: AdsGraphErrorShape["code"];
  readonly httpStatus?: number;
  readonly graphCode?: number;
  readonly graphSubcode?: number;

  constructor(shape: AdsGraphErrorShape) {
    super(shape.message);
    this.name = "MetaAdsGraphError";
    this.code = shape.code;
    this.httpStatus = shape.httpStatus;
    this.graphCode = shape.graphCode;
    this.graphSubcode = shape.graphSubcode;
  }
}

const AUTH_GRAPH_CODES = new Set([102, 190, 463]);
const RATE_LIMIT_GRAPH_CODES = new Set([4, 17, 32, 613]);
const MAX_BACKOFF_MS = 8_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function redactParams(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    out[k] = k === "access_token" ? "[redacted]" : v;
  }
  return out;
}

export interface AdsRequestOptions {
  method?: "GET";
  params?: Record<string, string | number | boolean | undefined | null>;
  token?: string;
  config: MetaAdsAnalyticsConfig;
  maxAttempts?: number;
  backoffBaseMs?: number;
  fetchImpl?: typeof fetch;
  onUsage?: (usage: Record<string, unknown> | null) => void;
}

interface GraphEnvelope {
  error?: { message?: string; type?: string; code?: number; error_subcode?: number };
  data?: unknown;
  paging?: { next?: string; cursors?: { after?: string } };
  [k: string]: unknown;
}

export async function adsGraphRequest<T = Record<string, unknown>>(
  path: string,
  options: AdsRequestOptions,
): Promise<T> {
  const {
    params = {},
    token,
    config,
    maxAttempts = 3,
    backoffBaseMs = 500,
    fetchImpl = fetch,
    onUsage,
  } = options;

  const url = new URL(`https://graph.facebook.com/${config.graphVersion}${path}`);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(key, String(value));
  }
  if (token) url.searchParams.set("access_token", token);

  let lastError: MetaAdsGraphError | null = null;
  for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url.toString(), { method: "GET" });
    } catch (err) {
      lastError = new MetaAdsGraphError({ code: "graph_error", message: "Could not reach the Meta Graph API." });
      if (attempt < maxAttempts) {
        await sleep(Math.min(backoffBaseMs * 2 ** (attempt - 1), MAX_BACKOFF_MS));
        continue;
      }
      void err;
      break;
    }

    const text = await res.text();
    let body: GraphEnvelope | null = null;
    try {
      body = text ? (JSON.parse(text) as GraphEnvelope) : null;
    } catch {
      body = null;
    }

    // Surface usage headers when present (rate-limit awareness).
    try {
      const usage =
        res.headers.get("x-business-use-case-usage") ??
        res.headers.get("x-ad-account-usage") ??
        res.headers.get("x-app-usage");
      onUsage?.(usage ? ({ raw: usage.slice(0, 500) } as Record<string, unknown>) : null);
    } catch {
      onUsage?.(null);
    }

    if (res.ok) return (body ?? {}) as T;

    const code = body?.error?.code;
    const subcode = body?.error?.error_subcode;
    const message = body?.error?.message ?? `Meta Graph request failed (HTTP ${res.status}).`;
    void redactParams;

    if (code !== undefined && AUTH_GRAPH_CODES.has(code)) {
      throw new MetaAdsGraphError({
        code: "auth_error",
        message: message.slice(0, 300),
        httpStatus: res.status,
        graphCode: code,
        graphSubcode: subcode,
      });
    }
    const rateLimited =
      res.status === 429 ||
      (code !== undefined && RATE_LIMIT_GRAPH_CODES.has(code));
    if (rateLimited && attempt < maxAttempts) {
      lastError = new MetaAdsGraphError({
        code: "rate_limited",
        message: message.slice(0, 300),
        httpStatus: res.status,
        graphCode: code,
        graphSubcode: subcode,
      });
      await sleep(Math.min(backoffBaseMs * 2 ** (attempt - 1), MAX_BACKOFF_MS));
      continue;
    }
    if (res.status >= 500 && attempt < maxAttempts) {
      lastError = new MetaAdsGraphError({
        code: "graph_error",
        message: message.slice(0, 300),
        httpStatus: res.status,
        graphCode: code,
        graphSubcode: subcode,
      });
      await sleep(Math.min(backoffBaseMs * 2 ** (attempt - 1), MAX_BACKOFF_MS));
      continue;
    }
    throw new MetaAdsGraphError({
      code: rateLimited ? "rate_limited" : "graph_error",
      message: message.slice(0, 300),
      httpStatus: res.status,
      graphCode: code,
      graphSubcode: subcode,
    });
  }
  throw (
    lastError ??
    new MetaAdsGraphError({ code: "graph_error", message: "Meta Graph request failed." })
  );
}

/** appsecret_proof helper (only sent when the caller supplies the matching secret). */
export function appSecretProof(appSecret: string, accessToken: string): string {
  return crypto.createHmac("sha256", appSecret).update(accessToken).digest("hex");
}

export interface InsightsPage {
  rows: Array<Record<string, unknown>>;
  paging?: { next?: string };
}

/** Fetch one Insights page (caller drives `after` cursors for bounded pagination). */
export async function fetchInsightsPage(
  objectId: string,
  params: Record<string, string | number | boolean | undefined | null>,
  options: Omit<AdsRequestOptions, "params">,
): Promise<InsightsPage> {
  const body = await adsGraphRequest<{ data?: Array<Record<string, unknown>>; paging?: { next?: string } }>(
    `/${objectId}/insights`,
    { ...options, params },
  );
  return { rows: Array.isArray(body.data) ? body.data : [], paging: body.paging };
}
