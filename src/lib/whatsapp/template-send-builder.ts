/**
 * Build the Meta `components` array used by POST /{phone_number_id}/messages
 * when sending an APPROVED template.
 *
 * Distinct from `template-components.ts` — that module builds the
 * `components` for TEMPLATE CREATION (where you describe headers,
 * footers, buttons, examples). This module builds the per-send
 * `components` (where you fill in variable values and supply the
 * actual media link or button URL suffix for THIS specific delivery).
 *
 * Auto-fills as much as possible from the template row so callers
 * only need to supply values for the variable-bearing fields:
 *
 *   - Static IMAGE/VIDEO/DOCUMENT headers ride along automatically
 *     using the template's `header_media_url` (or `header_handle`).
 *     Meta requires the media component on every send even though
 *     the URL hasn't changed since approval.
 *   - TEXT headers with `{{1}}` need `headerText` from the caller.
 *   - Body variables come in as `body: string[]`, indexed by {{N}}.
 *   - URL buttons with `{{1}}` need `buttonUrlParams[i]` keyed by
 *     button index. URL buttons without variables, plus QUICK_REPLY
 *     and PHONE_NUMBER buttons, don't need send-time parameters.
 *   - COPY_CODE buttons need the actual code to display. We fall
 *     back to the template's `example` value if the caller doesn't
 *     override — that matches the most common use case (a static
 *     promo code) without forcing UI work.
 *
 * Validation throws here (not at the Meta API boundary) so a missing
 * sample surfaces as "Header text variable {{1}} requires a value",
 * not a 400 from Meta that doesn't say which field broke.
 */

import type { MessageTemplate, TemplateButton } from '@/types';
import { extractVariableIndices } from './template-validators';
import { normalizeSupabaseStorageUrl } from '@/lib/supabase/storage-host';

export interface SendTimeParams {
  /** Values for body {{1}}, {{2}}, … indexed by variable position. */
  body?: string[];
  /** Value for TEXT-header {{1}}, when the header has a variable. */
  headerText?: string;
  /** Override the template's static media URL for this send. */
  headerMediaUrl?: string;
  /** Alternative: send the media by Meta media id (from prior upload). */
  headerMediaId?: string;
  /**
   * Custom filename for DOCUMENT headers — shown to the recipient
   * as the file name (e.g. "Company_Profile.pdf"). When omitted the
   * builder defaults to the media URL's file name. Only used for
   * `document` headers; ignored for image/video/text.
   */
  headerFilename?: string;
  /**
   * Per-button overrides keyed by the button's index in the
   * template's `buttons` array. Used for URL buttons with a {{1}}
   * suffix and for COPY_CODE buttons whose example you want to
   * override at send time.
   */
  buttonParams?: Record<number, string>;
}

export type MetaSendComponent =
  | { type: 'header'; parameters: MetaSendParameter[] }
  | { type: 'body'; parameters: MetaSendParameter[] }
  | {
      type: 'button';
      sub_type: 'url' | 'quick_reply' | 'copy_code';
      index: string;
      parameters: MetaSendParameter[];
    };

type MetaSendParameter =
  | { type: 'text'; text: string }
  | { type: 'image'; image: { link?: string; id?: string } }
  | { type: 'video'; video: { link?: string; id?: string } }
  | { type: 'document'; document: { link?: string; id?: string; filename?: string } }
  | { type: 'coupon_code'; coupon_code: string }
  | { type: 'payload'; payload: string };

/** Characters never allowed in a recipient-visible filename. */
const FILENAME_FORBIDDEN_RE = /[\\/:*?"<>|\x00-\x1f]/g;

/** Fallback extension when a filename has none and none can be inferred. */
const FALLBACK_DOCUMENT_EXT = '.pdf';

/**
 * Default document filename derived from a media URL's path
 * (e.g. `https://cdn/x/Company_Profile.pdf` → `Company_Profile.pdf`).
 * Returns null when no usable file name can be derived — the caller
 * decides the fallback (UI shows an editable default; the builder
 * omits `filename` only when nothing is known).
 */
export function defaultDocumentFilename(mediaUrl: string | null | undefined): string | null {
  if (typeof mediaUrl !== 'string') return null;
  const trimmed = mediaUrl.trim();
  if (!trimmed) return null;
  let path = trimmed;
  try {
    path = new URL(trimmed).pathname;
  } catch {
    // Not an absolute URL — treat the whole value as a path.
  }
  const base = path.split('/').pop()?.trim() ?? '';
  return base || null;
}

/**
 * Sanitize a user-supplied document filename: strip directories and
 * traversal (`../`, drive letters), drop characters Meta and
 * filesystems reject, collapse whitespace, cap length. Preserves
 * the existing extension; if the result has none, the fallback
 * name's extension is appended. Returns null when nothing usable
 * remains (caller must reject an explicitly provided empty name).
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
 * Resolve the filename for a document header send. An explicitly
 * provided name wins (invalid ones throw — the UI blocks empty
 * input, so reaching here means tampering or a bug). Otherwise the
 * media URL's file name is used. Returns null only when neither
 * yields a name (id-based send with no explicit name) — in that
 * case the `filename` key is omitted and Meta's default applies.
 */
export function resolveDocumentFilename(
  mediaUrl: string | null | undefined,
  headerFilename?: string | null,
): string | null {
  const fallback = defaultDocumentFilename(mediaUrl);
  if (headerFilename !== undefined && headerFilename !== null) {
    if (headerFilename.trim() === '') {
      throw new Error(
        'Document filename must not be empty — provide a file name like "Company_Profile.pdf".'
      );
    }
    const clean = sanitizeDocumentFilename(headerFilename, fallback);
    if (!clean) {
      throw new Error(
        'Document filename is invalid — provide a file name like "Company_Profile.pdf".'
      );
    }
    return clean;
  }
  return fallback;
}

function buildHeaderComponent(
  template: MessageTemplate,
  params: SendTimeParams
): MetaSendComponent | null {
  const headerType = template.header_type;
  if (!headerType) return null;

  if (headerType === 'text') {
    // TEXT header with {{1}} → need a value. Static text headers
    // (no variables) just ride along inside the template itself; no
    // header component required on send.
    const varCount = extractVariableIndices(
      template.header_content ?? ''
    ).length;
    if (varCount === 0) return null;
    const value = params.headerText;
    if (!value || !value.trim()) {
      throw new Error(
        'Header text variable {{1}} requires a value — pass headerText.'
      );
    }
    return {
      type: 'header',
      parameters: [{ type: 'text', text: value }],
    };
  }

  // image / video / document — Meta requires the media component on
  // every send. Prefer the caller's explicit override; fall back to the
  // template's stored public URL.
  //
  // NOTE: `template.header_handle` is intentionally NOT used here. It's a
  // Resumable-Upload handle that's only valid as the *creation-time*
  // sample (`example.header_handle`); it is NOT a reusable send-time
  // media id, and passing it as `{ id }` makes Meta reject the send. Only
  // an explicit `headerMediaId` (a real /media upload id) is honored.
  // Phase 6A: stored old-host header URLs are sent to Meta on the new host.
  const rawLink = params.headerMediaUrl ?? template.header_media_url;
  const link = rawLink ? normalizeSupabaseStorageUrl(rawLink) : rawLink;
  const id = params.headerMediaId;
  if (!link && !id) {
    throw new Error(
      `${headerType} header requires a media link or id at send time — set header_media_url on the template or pass headerMediaUrl/headerMediaId.`
    );
  }
  const mediaPayload: { link?: string; id?: string; filename?: string } = id ? { id } : { link };
  if (headerType === 'document') {
    // The exact file name the recipient sees. Defaults to the
    // stored media's file name; an explicit (validated) name wins.
    const filename = resolveDocumentFilename(
      typeof link === 'string' ? link : null,
      params.headerFilename,
    );
    if (filename) mediaPayload.filename = filename;
  }
  return {
    type: 'header',
    parameters: [
      headerType === 'image'
        ? { type: 'image', image: mediaPayload }
        : headerType === 'video'
          ? { type: 'video', video: mediaPayload }
          : { type: 'document', document: mediaPayload },
    ],
  };
}

function buildBodyComponent(
  template: MessageTemplate,
  params: SendTimeParams
): MetaSendComponent | null {
  const varCount = extractVariableIndices(template.body_text).length;
  const body = params.body ?? [];
  if (varCount === 0 && body.length === 0) return null;
  if (body.length < varCount) {
    throw new Error(
      `Body has ${varCount} variable(s) but only ${body.length} value(s) were supplied.`
    );
  }
  // Trim to the variable count — extra values are dropped silently so
  // a legacy caller that passes too many doesn't error out.
  const values = body.slice(0, varCount);
  return {
    type: 'body',
    parameters: values.map((text) => ({ type: 'text', text: String(text) })),
  };
}

function buttonNeedsSendParam(
  button: TemplateButton,
  override: string | undefined
): boolean {
  switch (button.type) {
    case 'URL':
      return extractVariableIndices(button.url).length > 0;
    case 'COPY_CODE':
      // We always emit a button param for COPY_CODE so the customer
      // gets a real code (either the caller's override or the
      // template's example as a default).
      return true;
    case 'QUICK_REPLY':
    case 'PHONE_NUMBER':
      return override !== undefined;
  }
}

function buildButtonComponent(
  button: TemplateButton,
  index: number,
  override: string | undefined
): MetaSendComponent | null {
  if (!buttonNeedsSendParam(button, override)) return null;

  switch (button.type) {
    case 'URL': {
      // Each URL button is its own component with sub_type=url and
      // the button's index in the template's buttons array.
      if (!override || !override.trim()) {
        throw new Error(
          `URL button #${index + 1} uses {{1}} — requires a buttonParams[${index}] value.`
        );
      }
      return {
        type: 'button',
        sub_type: 'url',
        index: String(index),
        parameters: [{ type: 'text', text: override }],
      };
    }
    case 'COPY_CODE': {
      const code = override?.trim() || button.example;
      return {
        type: 'button',
        sub_type: 'copy_code',
        index: String(index),
        parameters: [{ type: 'coupon_code', coupon_code: code }],
      };
    }
    case 'QUICK_REPLY': {
      // Only included when the caller explicitly overrides the
      // payload (rare — usually QR buttons use their default text).
      return {
        type: 'button',
        sub_type: 'quick_reply',
        index: String(index),
        parameters: [{ type: 'payload', payload: override! }],
      };
    }
    case 'PHONE_NUMBER':
      // PHONE_NUMBER buttons never accept send-time params per Meta —
      // return null even if an override snuck through.
      return null;
  }
}

/**
 * Build the full `components` array for the send-message payload.
 * Returns an empty array when the template is fully static (no
 * variables, no media header), which is a valid Meta request.
 */
export function buildSendComponents(
  template: MessageTemplate,
  params: SendTimeParams = {}
): MetaSendComponent[] {
  const out: MetaSendComponent[] = [];
  const header = buildHeaderComponent(template, params);
  if (header) out.push(header);
  const body = buildBodyComponent(template, params);
  if (body) out.push(body);
  if (template.buttons?.length) {
    template.buttons.forEach((btn, i) => {
      const override = params.buttonParams?.[i];
      const component = buildButtonComponent(btn, i, override);
      if (component) out.push(component);
    });
  }
  return out;
}
