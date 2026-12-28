// ============================================================
// Lead-details link template buttons — PURE helpers (client-safe:
// no node:crypto, no I/O), shared by the Assignment Wizard
// (client) and the notification sender (server).
//
// A "link-mode" template carries a dynamic URL CTA button whose
// stored URL is exactly `<app origin>/lead-details/{{1}}`. The
// {{1}} suffix variable receives the opaque token at send time
// (Meta appends the parameter value). Validation is strict:
// https (or matching the configured origin), exact /lead-details/
// path, variable exactly once at the very end. Anything else —
// arbitrary external URLs, other paths, mid-URL variables —
// never qualifies, so a bearer token can never be aimed at an
// unexpected destination by a template edit.
// ============================================================

import { WEBSITE_DOMAIN } from "@/lib/site";

/** Path prefix of the public lead-details page. */
export const LEAD_DETAILS_PATH_PREFIX = "/lead-details/";

/**
 * Configured Leadfix app origin for server-side validation:
 * NEXT_PUBLIC_APP_URL when set, else the canonical site domain.
 * (Prod must set NEXT_PUBLIC_APP_URL to the serving origin,
 * e.g. https://leadfix.in, or link templates on that origin
 * will fail validation and fall back to inline mode.)
 */
export function configuredAppOrigin(): string {
  const envOrigin = (process.env.NEXT_PUBLIC_APP_URL ?? "").trim();
  const base = envOrigin !== "" ? envOrigin : WEBSITE_DOMAIN;
  return base.replace(/\/+$/, "");
}

export interface LeadDetailsButtonLike {
  type?: unknown;
  url?: unknown;
}

/**
 * True iff `rawUrl` is a dynamic lead-details URL: exactly one
 * {{1}} variable at the end, resolving to pathname
 * `/lead-details/<value>` on the configured app origin (when an
 * origin is supplied; empty origin = path-only validation for
 * client-side preview/test contexts, https still required
 * except localhost).
 */
export function isValidLeadDetailsButtonUrl(
  rawUrl: unknown,
  appOrigin: string,
): boolean {
  if (typeof rawUrl !== "string") return false;
  const urlText = rawUrl.trim();
  if (!urlText.endsWith("{{1}}")) return false;
  if (urlText.split("{{1}}").length !== 2) return false;
  let parsed: URL;
  try {
    parsed = new URL(urlText.replace("{{1}}", "token"));
  } catch {
    return false;
  }
  if (parsed.pathname !== "/lead-details/token") return false;
  const origin = (appOrigin ?? "").trim().replace(/\/+$/, "");
  if (origin !== "") {
    try {
      if (parsed.origin !== new URL(origin).origin) return false;
    } catch {
      return false;
    }
    return true;
  }
  // No configured origin: still refuse plaintext web origins
  // (localhost permitted for local development only).
  if (parsed.protocol === "https:") return true;
  return (
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  );
}

/**
 * Index (in the template's stored buttons array, counting ALL
 * button types — the same index Meta expects in the send
 * payload) of the first valid dynamic lead-details URL button,
 * or null when the template has none.
 */
export function findLeadDetailsButtonIndex(
  buttons: ReadonlyArray<LeadDetailsButtonLike> | null | undefined,
  appOrigin: string,
): number | null {
  if (!Array.isArray(buttons)) return null;
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i];
    if (!btn || typeof btn !== "object") continue;
    if (String(btn.type ?? "").toUpperCase() !== "URL") continue;
    if (isValidLeadDetailsButtonUrl(btn.url, appOrigin)) return i;
  }
  return null;
}
