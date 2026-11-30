// Phase 6A — application-level Supabase hostname normalization.
//
// The old Supabase hostname `supabase.whatsappmax.in` still appears in saved
// database values (messages.media_url, message_templates.header_media_url,
// flow_nodes config JSONB, quick_replies text). Those rows must NOT be
// rewritten. Instead the CRM normalizes the hostname in memory at the exact
// moment a stored URL is consumed (rendered, fetched, or sent to Meta).
//
// Only the hostname changes. Path, query, fragment, scheme, port, and
// credentials are preserved. Relative URLs, empty/null/invalid values, and
// every other domain are returned byte-for-byte unchanged.

export const OLD_SUPABASE_HOST = 'supabase.whatsappmax.in';
export const NEW_SUPABASE_HOST = 'supabase.leadfix.in';

// Matches only the exact old hostname behind an http(s) scheme. The lookahead
// guarantees `supabase.whatsappmax.in.evil.com` or
// `supabase.whatsappmax.info` never match: after the hostname there must be
// a path slash, port colon, query, fragment, whitespace, quote, angle
// bracket, or end of string.
const OLD_HOST_IN_TEXT_RE =
  /(https?:\/\/)supabase\.whatsappmax\.in(?=[/:?#\s"'<>]|$)/gi;

/**
 * Normalize one stored URL value.
 *
 * - Non-strings (null, undefined, numbers, objects) are returned as-is.
 * - Empty / whitespace-only strings are returned as-is.
 * - Relative URLs and invalid URLs are returned as-is.
 * - Absolute URLs on any other hostname are returned as-is (same string).
 * - Absolute URLs whose hostname is exactly `supabase.whatsappmax.in`
 *   (case-insensitive) are returned with only the hostname replaced by
 *   `supabase.leadfix.in`. Scheme, port, path, query, and fragment are
 *   preserved.
 */
export function normalizeSupabaseStorageUrl<T>(value: T): T {
  if (typeof value !== 'string') return value;
  const input = value as unknown as string;
  if (input.trim() === '') return value;
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return value;
  }
  if (parsed.hostname.toLowerCase() !== OLD_SUPABASE_HOST) return value;
  parsed.hostname = NEW_SUPABASE_HOST;
  return parsed.toString() as unknown as T;
}

/**
 * Normalize every old-host Supabase URL embedded in a larger free-text
 * string (quick-reply message text, captions, flow text fields).
 * Only the hostname substring is replaced; surrounding prose, punctuation,
 * and the URL's own path/query/fragment are untouched. Strings without the
 * old hostname are returned unchanged.
 */
export function normalizeSupabaseStorageUrlInText(text: string): string {
  if (typeof text !== 'string') return text;
  if (text === '') return text;
  if (!text.toLowerCase().includes(OLD_SUPABASE_HOST)) return text;
  return text.replace(OLD_HOST_IN_TEXT_RE, `$1${NEW_SUPABASE_HOST}`);
}

/**
 * Deep-normalize stored JSONB/config values (flow_nodes config, automation
 * step_config, template buttons, message payloads).
 *
 * - Strings are normalized with {@link normalizeSupabaseStorageUrlInText}
 *   so both bare URL fields and prose containing URLs are covered.
 * - Arrays and plain objects are traversed and rebuilt; the input is never
 *   mutated so callers cannot accidentally persist the normalized copy.
 * - All other primitives (numbers, booleans, null) are returned as-is.
 */
export function normalizeSupabaseStorageUrlsInValue<T>(value: T): T {
  if (typeof value === 'string') {
    return normalizeSupabaseStorageUrlInText(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = (value as unknown[]).map((item) => {
      const next = normalizeSupabaseStorageUrlsInValue(item);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? out : value) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const record = value as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record)) {
      const next = normalizeSupabaseStorageUrlsInValue(record[key]);
      out[key] = next;
      if (next !== record[key]) changed = true;
    }
    return (changed ? out : value) as unknown as T;
  }
  return value;
}
