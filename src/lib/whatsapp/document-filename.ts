/**
 * Document filename helpers — the single home for recipient-visible
 * file-name logic for DOCUMENT-header WhatsApp templates.
 *
 * The filename is template-level metadata: it is configured once in
 * the New/Edit Message Template dialog, persisted on the
 * `message_templates.header_filename` column (migration 191), and
 * resolved automatically at send time. It is NEVER part of Meta's
 * template-creation payload (Meta has no such component property)
 * and it is NEVER asked for again on sending screens.
 *
 * Pure + unit-tested; imported by both the send builder and the
 * template validators (which can't import from the builder without
 * a require cycle).
 */

/** Characters never allowed in a recipient-visible filename. */
export const FILENAME_FORBIDDEN_RE = /[\\/:*?"<>|\x00-\x1f]/g;

/** Fallback extension when a filename has none and none can be inferred. */
export const FALLBACK_DOCUMENT_EXT = '.pdf';

/**
 * Leading `<digits>-` strip: staged storage objects are named
 * `<timestamp>-<safeBase>.<ext>` (see `buildMediaPath`), so the
 * public URL basename carries a generated prefix that must never be
 * shown to recipients when the original name is what we want.
 * Only the FIRST leading run is stripped, so `2024-report.pdf`
 * (a legitimate name) still strips correctly to itself when it
 * arrives prefixed, and a bare `123.pdf` is untouched.
 */
export function stripStoragePrefix(base: string): string {
  return base.replace(/^\d+-/, '');
}

/**
 * Default document filename derived from a media URL's path
 * (e.g. `https://cdn/x/1796237187116-Company_Profile.pdf` →
 * `Company_Profile.pdf` — the generated storage prefix is stripped).
 * Returns null when no usable file name can be derived.
 */
export function defaultDocumentFilename(
  mediaUrl: string | null | undefined,
): string | null {
  if (typeof mediaUrl !== 'string') return null;
  const trimmed = mediaUrl.trim();
  if (!trimmed) return null;
  let path = trimmed;
  try {
    path = new URL(trimmed).pathname;
  } catch {
    // Not an absolute URL — treat the whole value as a path.
  }
  // Decode %XX escapes so `%2F`-style basenames read naturally; a
  // malformed escape falls back to the raw segment.
  let base = path.split('/').pop()?.trim() ?? '';
  try {
    base = decodeURIComponent(base);
  } catch {
    // keep raw
  }
  base = stripStoragePrefix(base);
  return base || null;
}

/**
 * Sanitize a user-supplied document filename: strip directories and
 * traversal (`../`, drive letters), drop characters Meta and
 * filesystems reject, collapse whitespace, cap length. Preserves
 * the existing extension; if the result has none, the fallback
 * name's extension is appended. Returns null when nothing usable
 * remains.
 */
export function sanitizeDocumentFilename(
  raw: string | null | undefined,
  fallbackName?: string | null,
): string | null {
  if (typeof raw !== 'string') return null;
  // Strip any directory components / traversal attempts — only the
  // final segment survives, so `../../x.pdf` becomes `x.pdf`.
  const segments = raw.split(/[\\/]/);
  let name = segments[segments.length - 1] ?? '';
  name = name.replace(FILENAME_FORBIDDEN_RE, '').trim().replace(/\s+/g, ' ');
  // Remove leading dots (hidden-file / parent-dir tricks).
  name = name.replace(/^\.+/, '');
  if (!name) return null;
  if (name.length > 255) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot) : '';
    name = (ext ? name.slice(0, 255 - ext.length) : name.slice(0, 255)) + ext;
  }
  if (!/\.[A-Za-z0-9]{1,10}$/.test(name)) {
    const fallbackExt = (() => {
      if (typeof fallbackName !== 'string') return '';
      const base = fallbackName.split('/').pop() ?? '';
      const dot = base.lastIndexOf('.');
      return dot > 0 ? base.slice(dot) : '';
    })();
    name += fallbackExt || FALLBACK_DOCUMENT_EXT;
  }
  return name;
}

/**
 * Resolve the filename for a document header send.
 *
 * Precedence:
 *   1. An explicit per-send override (API/back-compat only — no UI
 *      collects this anymore). Empty/invalid throws.
 *   2. The template's saved `header_filename` (configure-once).
 *      A stale/unsanitizable saved value falls through instead of
 *      throwing, so old rows never break sending.
 *   3. The media URL's basename (storage prefix stripped).
 *
 * Returns null only when nothing yields a name (id-based send with
 * no saved name) — then the `filename` key is omitted and Meta's
 * default applies.
 */
export function resolveDocumentFilename(
  mediaUrl: string | null | undefined,
  explicitFilename?: string | null,
  savedFilename?: string | null,
): string | null {
  const fallback = defaultDocumentFilename(mediaUrl);
  if (explicitFilename !== undefined && explicitFilename !== null) {
    if (explicitFilename.trim() === '') {
      throw new Error(
        'Document filename must not be empty — provide a file name like "Company_Profile.pdf".',
      );
    }
    const clean = sanitizeDocumentFilename(explicitFilename, fallback);
    if (!clean) {
      throw new Error(
        'Document filename is invalid — provide a file name like "Company_Profile.pdf".',
      );
    }
    return clean;
  }
  if (typeof savedFilename === 'string' && savedFilename.trim() !== '') {
    const clean = sanitizeDocumentFilename(savedFilename, fallback);
    if (clean) return clean;
    // A saved value that sanitizes to nothing is stale data, not a
    // caller bug — fall through to the URL default.
  }
  return fallback;
}
