/**
 * Meta WhatsApp Cloud API helpers.
 *
 * Every function takes a single options object (named parameters) instead
 * of positional arguments. This was a deliberate choice after the same
 * swapped-args bug was found four times in a row with the positional form
 * (e.g. `(accessToken, phoneNumberId)` vs `(phoneNumberId, accessToken)`).
 * With named params, a typo surfaces immediately as a TypeScript error
 * instead of a runtime rejection from Meta.
 */

const META_API_VERSION = 'v21.0';
const META_API_BASE = `https://graph.facebook.com/${META_API_VERSION}`;

import { normalizeSupabaseStorageUrl } from '@/lib/supabase/storage-host';

export interface MetaSendResult {
  messageId: string;
  /**
   * Meta's `contacts` echo (`[{ input, wa_id }]`) when the API
   * returns it — the normalized WhatsApp id Meta actually
   * addressed. Absent on older responses; callers needing it
   * (reminder delivery diagnostics) must tolerate undefined.
   */
  contacts?: Array<{ input: string; waId: string }>;
}

export interface MetaPhoneInfo {
  id: string;
  display_phone_number: string;
  verified_name?: string;
  quality_rating?: string;
}

interface MetaErrorResponse {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
    type?: string;
    error_user_msg?: string;
    error_data?: { details?: string };
  };
}

async function throwMetaError(
  response: Response,
  fallback: string
): Promise<never> {
  let message = fallback;
  try {
    const data = (await response.json()) as MetaErrorResponse;
    if (data.error?.message) {
      const error = data.error;
      const identifiers = [
        error.code !== undefined ? `code ${error.code}` : '',
        error.error_subcode !== undefined
          ? `subcode ${error.error_subcode}`
          : '',
      ].filter(Boolean);
      const detail = error.error_user_msg || error.error_data?.details;
      message = [
        error.message,
        identifiers.length ? `(${identifiers.join(', ')})` : '',
        detail ? `— ${detail}` : '',
      ]
        .filter(Boolean)
        .join(' ');
    }
  } catch {
    // response body wasn't JSON — keep the fallback
  }
  throw new Error(message);
}

// ============================================================
// Phone number / account
// ============================================================

export interface VerifyPhoneNumberArgs {
  phoneNumberId: string;
  accessToken: string;
}

/**
 * Verify a Meta phone number ID by fetching its public metadata
 * (display_phone_number, verified_name, quality_rating).
 */
export async function verifyPhoneNumber(
  args: VerifyPhoneNumberArgs
): Promise<MetaPhoneInfo> {
  const { phoneNumberId, accessToken } = args;
  const url = `${META_API_BASE}/${phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  return response.json();
}

// ============================================================
// Cloud API registration (subscription for inbound webhooks)
// ============================================================
//
// Saving a phone_number_id + access_token to whatsapp_config is NOT
// enough to receive inbound events from Meta. Two extra calls are
// required:
//
//   POST /{phone_number_id}/register
//     Subscribes the number for THIS app's webhook. Requires a
//     6-digit 2FA PIN the user previously set in Meta WhatsApp
//     Manager → Two-step verification. Without /register, inbound
//     events are routed to whichever app last claimed the number
//     (often the one that did Embedded Signup) — so a second user
//     adding a second number under the same WABA silently loses
//     every inbound message.
//
//   POST /{waba_id}/subscribed_apps
//     Subscribes the WABA itself to this app. Required exactly
//     once per WABA, but idempotent so calling on every save is
//     safe and cheap.
//
// Both calls are no-ops when already done — Meta returns success +
// the helpers below treat that as success.

export interface RegisterPhoneNumberArgs {
  phoneNumberId: string;
  accessToken: string;
  /**
   * 6-digit PIN the user set in Meta WhatsApp Manager →
   * Two-step verification. If 2FA is not enabled on the number,
   * Meta rejects /register with a clear error and the user is
   * pointed at the right setting in the UI.
   */
  pin: string;
}

export interface RegisterPhoneNumberResult {
  success: boolean;
  /**
   * True when Meta indicated the number was already registered to
   * THIS app — same outcome as a fresh registration from the
   * caller's POV, surfaced separately for logging clarity.
   */
  alreadyRegistered: boolean;
}

/**
 * Register a phone number for inbound webhook events.
 *
 * Errors that should be surfaced verbatim to the user:
 *   * Missing / wrong PIN  → "Two-step verification PIN required..."
 *   * No 2FA enabled       → "Two-factor authentication is not on..."
 *   * Number on other app  → "Number is registered to another app..."
 */
export async function registerPhoneNumber(
  args: RegisterPhoneNumberArgs
): Promise<RegisterPhoneNumberResult> {
  const { phoneNumberId, accessToken, pin } = args;
  const url = `${META_API_BASE}/${phoneNumberId}/register`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
  });

  if (response.ok) {
    return { success: true, alreadyRegistered: false };
  }

  // Meta returns an error envelope with a code. Code 133005 + the
  // text "already registered" appears when the number is already
  // subscribed to this app — that's success from the caller's
  // perspective, surface it as such.
  let data: {
    error?: { message?: string; code?: number; error_subcode?: number };
  } = {};
  try {
    data = await response.json();
  } catch {
    /* keep empty */
  }
  const message = data.error?.message ?? `Meta API error: ${response.status}`;
  if (/already.*registered/i.test(message)) {
    return { success: true, alreadyRegistered: true };
  }
  throw new Error(message);
}

export interface SubscribeWabaToAppArgs {
  wabaId: string;
  accessToken: string;
}

/**
 * Subscribe the WABA to this Meta app's webhook. Idempotent — Meta
 * returns success even when the subscription already exists.
 */
export async function subscribeWabaToApp(
  args: SubscribeWabaToAppArgs
): Promise<void> {
  const { wabaId, accessToken } = args;
  const url = `${META_API_BASE}/${wabaId}/subscribed_apps`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
}

export interface GetSubscribedAppsArgs {
  wabaId: string;
  accessToken: string;
}

export interface SubscribedApp {
  whatsapp_business_api_data?: {
    id?: string;
    name?: string;
    link?: string;
  };
}

/**
 * Diagnostic — fetch the list of apps currently subscribed to this
 * WABA. The UI uses this to confirm OUR app is in the list when
 * the user clicks Verify Registration.
 */
export async function getSubscribedApps(
  args: GetSubscribedAppsArgs
): Promise<SubscribedApp[]> {
  const { wabaId, accessToken } = args;
  const url = `${META_API_BASE}/${wabaId}/subscribed_apps`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = (await response.json()) as { data?: SubscribedApp[] };
  return data.data ?? [];
}

// ============================================================
// Sending
// ============================================================

export interface SendTextMessageArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  text: string;
  /** Meta's message_id of the message being replied to. Adds a `context` field
   *  so WhatsApp renders the new message as a reply with a quote preview. */
  contextMessageId?: string;
}

/**
 * Send a free-form WhatsApp text message.
 * Only works inside the 24-hour customer service window.
 */
export async function sendTextMessage(
  args: SendTextMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, text, contextMessageId } = args;
  const url = `${META_API_BASE}/${phoneNumberId}/messages`;
  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'text',
    text: { body: text },
  };
  if (contextMessageId) {
    body.context = { message_id: contextMessageId };
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  const result: MetaSendResult = { messageId: data.messages[0].id };
  // Preserve Meta's normalization echo when present (reminder
  // delivery diagnostics compare it against the requested `to`).
  // Omitted entirely when absent so exact-shape assertions keep
  // passing and no caller is forced to handle it.
  const contacts = Array.isArray(data.contacts)
    ? (data.contacts as Array<{ input?: unknown; wa_id?: unknown }>)
        .filter(
          (c): c is { input: string; wa_id: string } =>
            typeof c?.input === 'string' && typeof c?.wa_id === 'string'
        )
        .map((c) => ({ input: c.input, waId: c.wa_id }))
    : [];
  if (contacts.length > 0) result.contacts = contacts;
  return result;
}

export type MediaKind = 'image' | 'video' | 'document' | 'audio' | 'sticker';

export interface SendMediaMessageArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  kind: MediaKind;
  /** Public URL Meta fetches at send time. */
  link: string;
  /** Optional caption — Meta caps at 1024 chars. Documents + images + videos accept it; audio does NOT. */
  caption?: string;
  /** Document-only. Shown in the recipient's chat as the file name. Ignored for image/video/audio. */
  filename?: string;
  contextMessageId?: string;
}

/**
 * Send an image, video, document, or audio (voice note) via a public URL.
 *
 * Used by the Flows engine's `send_media` node and the inbox composer's
 * agent-initiated media sends. Mirrors `sendTextMessage` — single fetch,
 * throws on non-2xx, returns Meta's message id.
 *
 * Audio is special-cased: Meta rejects `caption` and `filename` on audio
 * messages, so we send `{ link }` only. WhatsApp auto-renders an
 * OGG/Opus file as a playable voice note (waveform) rather than a file
 * attachment.
 */
export async function sendMediaMessage(
  args: SendMediaMessageArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    kind,
    link,
    caption,
    filename,
    contextMessageId,
  } = args;
  if (!link) throw new Error('sendMediaMessage requires a link.');
  // Phase 6A: stored old-host flow/automation/quick-reply media is fetched
  // by Meta on the new host. Only the hostname changes.
  const normalizedLink = normalizeSupabaseStorageUrl(link);
  const url = `${META_API_BASE}/${phoneNumberId}/messages`;

  // Audio and sticker accept neither caption nor filename per Meta's spec.
  // image/video/document accept a caption; only document accepts a filename.
  const media: Record<string, unknown> = { link: normalizedLink };
  if (caption && kind !== 'audio' && kind !== 'sticker')
    media.caption = caption;
  if (kind === 'document' && filename) media.filename = filename;

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: kind,
    [kind]: media,
  };
  if (contextMessageId) body.context = { message_id: contextMessageId };

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

import type { MessageTemplate } from '@/types';
import {
  buildSendComponents,
  type SendTimeParams,
} from './template-send-builder';

export interface SendTemplateMessageArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  templateName: string;
  language?: string;
  /**
   * Legacy body-only params. Kept for backward compat with callers
   * that haven't migrated to the structured `template` + `messageParams`
   * pair below. New callers should pass `template` so media headers
   * and URL buttons land on the send.
   */
  params?: string[];
  /**
   * The template row from message_templates. When provided, the helper
   * builds the full components array (header + body + buttons) via
   * buildSendComponents — that's the only way image/video/document
   * headers and URL-with-variable buttons actually reach the recipient.
   */
  template?: MessageTemplate;
  /**
   * Structured per-send values. Body variables go in `body`; header
   * text variables in `headerText`; media overrides in
   * `headerMediaUrl` / `headerMediaId`; the recipient-visible
   * document file name in `headerFilename`; URL/COPY_CODE button
   * values in `buttonParams` keyed by index.
   */
  messageParams?: SendTimeParams;
  /** Meta's message_id of the message being replied to. */
  contextMessageId?: string;
}

/**
 * Send a pre-approved WhatsApp message template. Required outside
 * the 24-hour window and for any first-touch messaging.
 *
 * Caller paths:
 *   - Legacy: pass `params: string[]` (body only). Same behaviour as
 *     before this helper learned about media + buttons.
 *   - Structured: pass `template` (and optionally `messageParams`).
 *     The full components array is built from the row so media
 *     headers + URL buttons land correctly.
 */
export async function sendTemplateMessage(
  args: SendTemplateMessageArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    templateName,
    language = 'en_US',
    params,
    template,
    messageParams,
    contextMessageId,
  } = args;
  const url = `${META_API_BASE}/${phoneNumberId}/messages`;

  const templatePayload: Record<string, unknown> = {
    name: templateName,
    language: { code: language },
  };

  if (template) {
    const components = buildSendComponents(template, {
      // Legacy callers pass body values in `params`; fold them into
      // `messageParams.body` so the new path covers them too.
      body: messageParams?.body ?? params,
      headerText: messageParams?.headerText,
      headerMediaUrl: messageParams?.headerMediaUrl,
      headerMediaId: messageParams?.headerMediaId,
      headerFilename: messageParams?.headerFilename,
      buttonParams: messageParams?.buttonParams,
    });
    if (components.length > 0) {
      templatePayload.components = components;
    }
  } else if (params && params.length > 0) {
    // Legacy body-only path — no template row available.
    templatePayload.components = [
      {
        type: 'body',
        parameters: params.map((p) => ({ type: 'text', text: String(p) })),
      },
    ];
  }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: templatePayload,
  };
  if (contextMessageId) {
    body.context = { message_id: contextMessageId };
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

// ============================================================
// Resumable Upload (media handles for template headers)
// ============================================================
//
// Creating a message template with a media HEADER (image/video/
// document) requires an `example.header_handle` — Meta does NOT accept
// a plain public URL at creation time. The handle comes from the
// two-step Resumable Upload API, which is keyed on the Meta APP id (not
// the phone number / WABA):
//
//   1. POST /{app_id}/uploads?file_name&file_length&file_type&access_token
//        → { id: "upload:<session>" }
//   2. POST /{id}  (Authorization: OAuth <token>, file_offset: 0, raw bytes)
//        → { h: "<handle>" }
//
// See https://developers.facebook.com/docs/graph-api/guides/upload

export interface UploadResumableMediaArgs {
  /** Meta App id (env META_APP_ID) — resumable upload is app-scoped. */
  appId: string;
  accessToken: string;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
}

/**
 * Upload a file via the Resumable Upload API and return the media
 * handle to use as `example.header_handle` when creating/editing a
 * template with a media header.
 */
export async function uploadResumableMedia(
  args: UploadResumableMediaArgs
): Promise<{ handle: string }> {
  const { appId, accessToken, fileName, mimeType, bytes } = args;

  // Step 1 — open an upload session.
  const startParams = new URLSearchParams({
    file_name: fileName,
    file_length: String(bytes.byteLength),
    file_type: mimeType,
    access_token: accessToken,
  });
  const startRes = await fetch(
    `${META_API_BASE}/${appId}/uploads?${startParams.toString()}`,
    { method: 'POST' }
  );
  if (!startRes.ok) {
    await throwMetaError(
      startRes,
      `Resumable upload start failed: ${startRes.status}`
    );
  }
  const startData = (await startRes.json()) as { id?: string };
  if (!startData.id) {
    throw new Error('Resumable upload did not return a session id.');
  }

  // Step 2 — upload the bytes. Note the `OAuth` auth scheme (not Bearer)
  // and the file_offset header, both required by this endpoint.
  const uploadRes = await fetch(`${META_API_BASE}/${startData.id}`, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${accessToken}`,
      file_offset: '0',
    },
    // Uint8Array is a valid BodyInit at runtime; cast around the
    // lib.dom ArrayBufferLike-vs-ArrayBuffer generic mismatch.
    body: bytes as unknown as BodyInit,
  });
  if (!uploadRes.ok) {
    await throwMetaError(
      uploadRes,
      `Resumable upload failed: ${uploadRes.status}`
    );
  }
  const uploadData = (await uploadRes.json()) as { h?: string };
  if (!uploadData.h) {
    throw new Error('Resumable upload did not return a file handle.');
  }
  return { handle: uploadData.h };
}

// ============================================================
// Template submission (Business Management API)
// ============================================================

import type { MetaTemplateSubmitPayload } from './template-components';

export interface SubmitMessageTemplateArgs {
  wabaId: string;
  accessToken: string;
  payload: MetaTemplateSubmitPayload;
}

export interface SubmitMessageTemplateResult {
  id: string;
  status: string;
  category?: string;
}

/**
 * Submit a message template to Meta for approval.
 *
 * Returns Meta's assigned template id + initial status (typically
 * PENDING). Caller persists `id` as `meta_template_id` so the
 * upcoming edit/delete flows can scope to this exact template (and
 * language variant) via `hsm_id`, rather than nuking every variant
 * with the same name.
 *
 * 429s from Meta (rate limit: 100 creates/hour/WABA) surface as a
 * regular `Error('Meta API error: 429')`. The route handler
 * distinguishes 429 and shows a more actionable toast.
 */
export async function submitMessageTemplate(
  args: SubmitMessageTemplateArgs
): Promise<SubmitMessageTemplateResult> {
  const { wabaId, accessToken, payload } = args;
  const url = `${META_API_BASE}/${wabaId}/message_templates`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  if (!data?.id) {
    throw new Error('Meta accepted the template but returned no id.');
  }
  return {
    id: String(data.id),
    status: typeof data.status === 'string' ? data.status : 'PENDING',
    category: typeof data.category === 'string' ? data.category : undefined,
  };
}

export interface EditMessageTemplateArgs {
  /** Meta's template id (stored locally as `meta_template_id`). */
  metaTemplateId: string;
  accessToken: string;
  /** Send the full components array — Meta replaces, not patches. */
  components: MetaTemplateSubmitPayload['components'];
  /** Optional — only certain category transitions are allowed by Meta. */
  category?: MetaTemplateSubmitPayload['category'];
}

export interface EditMessageTemplateResult {
  success: boolean;
}

/**
 * Edit an existing (APPROVED or REJECTED) message template.
 *
 * Meta caps edits at 10 per 30 days (and 1 per 24h for APPROVED
 * templates). Every edit re-triggers review, so the status flips
 * back to PENDING until Meta approves the new components.
 *
 * Note: PENDING / DISABLED / IN_APPEAL templates cannot be edited
 * — the route handler enforces that before calling here.
 */
export async function editMessageTemplate(
  args: EditMessageTemplateArgs
): Promise<EditMessageTemplateResult> {
  const { metaTemplateId, accessToken, components, category } = args;
  const body: Record<string, unknown> = { components };
  if (category) body.category = category;
  const response = await fetch(`${META_API_BASE}/${metaTemplateId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json().catch(() => ({}));
  return { success: data?.success !== false };
}

export interface DeleteMessageTemplateArgs {
  wabaId: string;
  accessToken: string;
  name: string;
  /**
   * Without `hsm_id`, Meta deletes EVERY language variant of the
   * template with this `name`. Pass the row's `meta_template_id`
   * to scope to a single variant.
   */
  metaTemplateId?: string;
}

/**
 * Delete a message template on Meta. Pass `metaTemplateId` to scope
 * to a single language variant — otherwise Meta nukes every variant
 * sharing the same `name`.
 */
export async function deleteMessageTemplate(
  args: DeleteMessageTemplateArgs
): Promise<void> {
  const { wabaId, accessToken, name, metaTemplateId } = args;
  const params = new URLSearchParams({ name });
  if (metaTemplateId) params.set('hsm_id', metaTemplateId);
  const url = `${META_API_BASE}/${wabaId}/message_templates?${params.toString()}`;
  const response = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  // Treat a 404 as a no-op — the template is already gone on Meta's
  // side, and we still want the local row removed.
  if (response.status === 404) return;
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
}

// ============================================================
// Reactions
// ============================================================

export interface SendReactionMessageArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  /** Meta's message_id of the message being reacted to. */
  targetMessageId: string;
  /** Single emoji, or empty string to remove an existing reaction. */
  emoji: string;
}

/**
 * Send a reaction (or removal) to a previously-exchanged message.
 * Empty `emoji` removes the reaction per Meta's spec.
 */
export async function sendReactionMessage(
  args: SendReactionMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, targetMessageId, emoji } = args;
  const url = `${META_API_BASE}/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'reaction',
      reaction: { message_id: targetMessageId, emoji },
    }),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

// ============================================================
// Interactive (button replies + list messages)
// ============================================================
//
// Meta's two flavours of interactive message — used by the Flows
// engine to drive scripted chatbot menus. Caller passes plain
// JS values; helpers shape the Meta payload and enforce Meta's
// limits BEFORE the network call so the failure mode is a
// developer-facing error rather than a customer-facing one.

/**
 * Meta limits for interactive messages, hard-coded so violations
 * fail at build/save time rather than as a 400 from the Meta API
 * mid-conversation. See:
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-reply-buttons-messages
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-list-messages
 */
export const INTERACTIVE_LIMITS = {
  maxButtons: 3,
  buttonTitleMaxLength: 20,
  maxListSections: 10,
  maxListRowsTotal: 10,
  listRowTitleMaxLength: 24,
  listRowDescriptionMaxLength: 72,
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
} as const;

export interface InteractiveButton {
  /** Stable id sent back in the webhook when tapped (≤ 256 chars). */
  id: string;
  /** Visible label (≤ 20 chars per Meta). */
  title: string;
}

export interface SendInteractiveButtonsArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  /** The body text — what the customer reads above the buttons. */
  bodyText: string;
  /** Optional plain-text header (≤ 60 chars). */
  headerText?: string;
  /**
   * Optional image header (public URL Meta fetches). Takes precedence over
   * `headerText` — WhatsApp allows only one header per interactive message.
   */
  headerImageUrl?: string;
  /** Optional grey footer line under the buttons (≤ 60 chars). */
  footerText?: string;
  /** 1–3 buttons. Validated against Meta's limits before sending. */
  buttons: InteractiveButton[];
  /** Meta's message_id of the message being replied to (quote preview). */
  contextMessageId?: string;
}

// WhatsApp drops image headers on interactive messages when they're
// passed by external `link` (unlike plain image messages, which Meta
// fetches fine). The reliable path is to hand Meta the actual bytes and
// reference the returned media id. We download the image server-side and
// upload it to POST /{phone-number-id}/media.
//
// Uploaded media ids are reusable for ~30 days, so we cache them in
// memory keyed by source URL to avoid re-uploading the same header on
// every flow run. The cache is cleared on process restart — a miss just
// re-uploads, which is safe.
const headerMediaIdCache = new Map<string, { id: string; expiresAt: number }>();
const HEADER_MEDIA_TTL_MS = 20 * 24 * 60 * 60 * 1000; // 20 days (< Meta's ~30)

async function resolveHeaderImageMediaId(
  phoneNumberId: string,
  accessToken: string,
  url: string
): Promise<string | null> {
  const cached = headerMediaIdCache.get(url);
  if (cached && cached.expiresAt > Date.now()) return cached.id;
  try {
    const imgRes = await fetch(url);
    if (!imgRes.ok) return null;
    const contentType = imgRes.headers.get('content-type') || 'image/png';
    const bytes = await imgRes.arrayBuffer();
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', contentType);
    form.append('file', new Blob([bytes], { type: contentType }), 'header');
    const upRes = await fetch(`${META_API_BASE}/${phoneNumberId}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
      body: form,
    });
    if (!upRes.ok) return null;
    const data = (await upRes.json()) as { id?: string };
    if (!data.id) return null;
    headerMediaIdCache.set(url, {
      id: data.id,
      expiresAt: Date.now() + HEADER_MEDIA_TTL_MS,
    });
    return data.id;
  } catch {
    return null;
  }
}

/**
 * Send an interactive message with up to 3 inline reply buttons. The
 * customer taps one and Meta delivers a webhook with
 * `messages[0].interactive.button_reply.id` set to the matching button.id.
 *
 * Validation throws BEFORE the network call so misconfigured flows
 * fail at save time, not during a live conversation.
 */
export async function sendInteractiveButtons(
  args: SendInteractiveButtonsArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    bodyText,
    headerText,
    headerImageUrl,
    footerText,
    buttons,
    contextMessageId,
  } = args;
  validateInteractiveBody(bodyText);
  validateInteractiveHeaderFooter(headerText, footerText);
  if (buttons.length < 1 || buttons.length > INTERACTIVE_LIMITS.maxButtons) {
    throw new Error(
      `Interactive button message requires 1-${INTERACTIVE_LIMITS.maxButtons} buttons (got ${buttons.length}).`
    );
  }
  for (const btn of buttons) {
    if (!btn.id) throw new Error('Interactive button missing id.');
    if (!btn.title)
      throw new Error(`Interactive button "${btn.id}" missing title.`);
    if (btn.title.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
      throw new Error(
        `Interactive button title "${btn.title}" exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`
      );
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'button',
    body: { text: bodyText },
    action: {
      buttons: buttons.map((b) => ({
        type: 'reply',
        reply: { id: b.id, title: b.title },
      })),
    },
  };
  // WhatsApp allows only one header. An image header wins over text.
  // Upload the image to Meta and reference it by id — interactive image
  // headers passed by external link are silently dropped by Meta. Falls
  // back to link if the upload fails (never worse than before).
  // Phase 6A: stored old-host flow header images resolve on the new host.
  if (headerImageUrl) {
    const normalizedHeaderUrl = normalizeSupabaseStorageUrl(headerImageUrl);
    const mediaId = await resolveHeaderImageMediaId(
      phoneNumberId,
      accessToken,
      normalizedHeaderUrl
    );
    interactive.header = mediaId
      ? { type: 'image', image: { id: mediaId } }
      : { type: 'image', image: { link: normalizedHeaderUrl } };
  } else if (headerText) {
    interactive.header = { type: 'text', text: headerText };
  }
  if (footerText) interactive.footer = { text: footerText };

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  };
  if (contextMessageId) body.context = { message_id: contextMessageId };

  const url = `${META_API_BASE}/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

export interface SendCtaUrlArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  /** Body text shown above the button. */
  bodyText: string;
  /** Visible button label (≤ 20 chars). */
  buttonText: string;
  /** The https URL the button opens. */
  buttonUrl: string;
  /** Optional image header (uploaded to Meta, referenced by id). */
  headerImageUrl?: string;
  /** Optional grey footer line (≤ 60 chars). */
  footerText?: string;
  contextMessageId?: string;
}

/**
 * Send an interactive "CTA URL" message: body + a single button that
 * opens `buttonUrl` when tapped. Unlike reply buttons, tapping this does
 * NOT produce a webhook reply — it just opens the link — so the flow
 * engine treats this as a fire-and-advance node.
 */
export async function sendCtaUrl(
  args: SendCtaUrlArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    bodyText,
    buttonText,
    buttonUrl,
    headerImageUrl,
    footerText,
    contextMessageId,
  } = args;
  validateInteractiveBody(bodyText);
  if (!buttonText?.trim()) throw new Error('CTA button needs display text.');
  if (buttonText.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
    throw new Error(
      `CTA button text "${buttonText}" exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`
    );
  }
  if (!/^https?:\/\/\S+$/i.test(buttonUrl?.trim() ?? '')) {
    throw new Error('CTA button needs a valid http(s) URL.');
  }

  const interactive: Record<string, unknown> = {
    type: 'cta_url',
    body: { text: bodyText },
    action: {
      name: 'cta_url',
      parameters: { display_text: buttonText, url: buttonUrl },
    },
  };
  // cta_url REQUIRES the header image as a LINK — Meta rejects a media id
  // here with "(#131008) header image must contain link". This is the
  // opposite of reply-button messages, which need an uploaded media id.
  // Phase 6A: stored old-host flow header images are sent on the new host.
  if (headerImageUrl) {
    interactive.header = {
      type: 'image',
      image: { link: normalizeSupabaseStorageUrl(headerImageUrl) },
    };
  }
  if (footerText) interactive.footer = { text: footerText };

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  };
  if (contextMessageId) body.context = { message_id: contextMessageId };

  const url = `${META_API_BASE}/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

export interface InteractiveListRow {
  /** Stable id sent back in the webhook when tapped (≤ 200 chars). */
  id: string;
  /** Visible row title (≤ 24 chars per Meta). */
  title: string;
  /** Optional secondary line shown under the title (≤ 72 chars). */
  description?: string;
}

export interface InteractiveListSection {
  /** Optional section header shown above its rows. */
  title?: string;
  rows: InteractiveListRow[];
}

export interface SendInteractiveListArgs {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  bodyText: string;
  /** Label of the tap-to-expand button on the message bubble. */
  buttonLabel: string;
  headerText?: string;
  footerText?: string;
  /**
   * 1–10 rows TOTAL across all sections. Meta caps the *total*, not
   * per-section. Validation enforces this before send.
   */
  sections: InteractiveListSection[];
  contextMessageId?: string;
}

/**
 * Send an interactive message with a tap-to-expand list of selectable
 * rows. Use when there are more options than the 3-button limit allows.
 * Webhook arrives with `messages[0].interactive.list_reply.id` set to
 * the matching row.id.
 */
export async function sendInteractiveList(
  args: SendInteractiveListArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    bodyText,
    buttonLabel,
    headerText,
    footerText,
    sections,
    contextMessageId,
  } = args;
  validateInteractiveBody(bodyText);
  validateInteractiveHeaderFooter(headerText, footerText);
  if (!buttonLabel) throw new Error('Interactive list requires a buttonLabel.');
  if (buttonLabel.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
    throw new Error(
      `Interactive list buttonLabel "${buttonLabel}" exceeds ${INTERACTIVE_LIMITS.buttonTitleMaxLength} chars.`
    );
  }
  if (
    sections.length < 1 ||
    sections.length > INTERACTIVE_LIMITS.maxListSections
  ) {
    throw new Error(
      `Interactive list requires 1-${INTERACTIVE_LIMITS.maxListSections} sections (got ${sections.length}).`
    );
  }
  const totalRows = sections.reduce((sum, s) => sum + s.rows.length, 0);
  if (totalRows < 1 || totalRows > INTERACTIVE_LIMITS.maxListRowsTotal) {
    throw new Error(
      `Interactive list requires 1-${INTERACTIVE_LIMITS.maxListRowsTotal} rows total across all sections (got ${totalRows}).`
    );
  }
  const seenIds = new Set<string>();
  for (const section of sections) {
    for (const row of section.rows) {
      if (!row.id) throw new Error('Interactive list row missing id.');
      if (seenIds.has(row.id)) {
        throw new Error(`Interactive list has duplicate row id "${row.id}".`);
      }
      seenIds.add(row.id);
      if (!row.title)
        throw new Error(`Interactive list row "${row.id}" missing title.`);
      if (row.title.length > INTERACTIVE_LIMITS.listRowTitleMaxLength) {
        throw new Error(
          `Interactive list row title "${row.title}" exceeds ${INTERACTIVE_LIMITS.listRowTitleMaxLength} chars.`
        );
      }
      if (
        row.description &&
        row.description.length > INTERACTIVE_LIMITS.listRowDescriptionMaxLength
      ) {
        throw new Error(
          `Interactive list row description for "${row.id}" exceeds ${INTERACTIVE_LIMITS.listRowDescriptionMaxLength} chars.`
        );
      }
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'list',
    body: { text: bodyText },
    action: {
      button: buttonLabel,
      sections: sections.map((s) => ({
        ...(s.title ? { title: s.title } : {}),
        rows: s.rows.map((r) => ({
          id: r.id,
          title: r.title,
          ...(r.description ? { description: r.description } : {}),
        })),
      })),
    },
  };
  if (headerText) interactive.header = { type: 'text', text: headerText };
  if (footerText) interactive.footer = { text: footerText };

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive,
  };
  if (contextMessageId) body.context = { message_id: contextMessageId };

  const url = `${META_API_BASE}/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const data = await response.json();
  return { messageId: data.messages[0].id };
}

function validateInteractiveBody(bodyText: string): void {
  if (!bodyText) throw new Error('Interactive message requires bodyText.');
  if (bodyText.length > INTERACTIVE_LIMITS.bodyMaxLength) {
    throw new Error(
      `Interactive bodyText exceeds ${INTERACTIVE_LIMITS.bodyMaxLength} chars.`
    );
  }
}

function validateInteractiveHeaderFooter(
  headerText: string | undefined,
  footerText: string | undefined
): void {
  if (
    headerText &&
    headerText.length > INTERACTIVE_LIMITS.headerTextMaxLength
  ) {
    throw new Error(
      `Interactive headerText exceeds ${INTERACTIVE_LIMITS.headerTextMaxLength} chars.`
    );
  }
  if (footerText && footerText.length > INTERACTIVE_LIMITS.footerMaxLength) {
    throw new Error(
      `Interactive footerText exceeds ${INTERACTIVE_LIMITS.footerMaxLength} chars.`
    );
  }
}

// ============================================================
// Media
// ============================================================

export interface GetMediaUrlArgs {
  mediaId: string;
  accessToken: string;
}

/**
 * Resolve a media ID to Meta's (short-lived, authenticated) CDN URL
 * plus the MIME type. Step one of the media-proxy flow.
 */
export async function getMediaUrl(
  args: GetMediaUrlArgs
): Promise<{ url: string; mimeType: string }> {
  const { mediaId, accessToken } = args;
  const response = await fetch(`${META_API_BASE}/${mediaId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    await throwMetaError(response, `Media fetch failed: ${response.status}`);
  }
  const data = await response.json();
  if (!data.url) throw new Error('Media URL not found in Meta response');
  return {
    url: data.url,
    mimeType: data.mime_type || 'application/octet-stream',
  };
}

export interface DownloadMediaArgs {
  downloadUrl: string;
  accessToken: string;
}

/**
 * Fetch the binary bytes for a media URL obtained from getMediaUrl.
 * Loads the whole file into memory — prefer
 * {@link downloadMediaStream} when serving browsers.
 */
export async function downloadMedia(
  args: DownloadMediaArgs
): Promise<{ buffer: Buffer; contentType: string }> {
  const { downloadUrl, accessToken } = args;
  const response = await fetch(downloadUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    throw new Error(`Media download failed: ${response.status}`);
  }
  const contentType =
    response.headers.get('content-type') || 'application/octet-stream';
  const buffer = Buffer.from(await response.arrayBuffer());
  return { buffer, contentType };
}

export interface DownloadMediaStreamArgs extends DownloadMediaArgs {
  /**
   * Raw `Range` request header to forward to Meta (e.g.
   * `bytes=0-1048575`). Enables video/audio seeking and progressive
   * PDF rendering without downloading the whole file.
   */
  range?: string | null;
}

/**
 * Open a streaming fetch to a Meta media URL. Returns the upstream
 * response untouched so the caller can pipe `body` straight through
 * to the browser — bytes are never buffered in Node memory.
 * A forwarded Range yields Meta's 206 + Content-Range, which the
 * caller must relay for the browser to accept the partial content.
 */
export async function downloadMediaStream(
  args: DownloadMediaStreamArgs
): Promise<Response> {
  const { downloadUrl, accessToken, range } = args;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
  };
  if (range) headers['Range'] = range;
  const response = await fetch(downloadUrl, { headers });
  if (!response.ok && response.status !== 206) {
    throw new Error(`Media download failed: ${response.status}`);
  }
  return response;
}

// ============================================================
// WhatsApp Business Profile (Settings → Workspace → Business Profile)
// ============================================================
//
// Meta remains the source of truth: reads come from
// GET /{phone-number-id}/whatsapp_business_profile, writes go to
// POST on the same edge, and the photo uses the Resumable Upload
// API (app-scoped session → bytes → handle → set via
// profile_picture_handle on the profile edge). There is NO
// /{phone-number-id}/profile/photo edge (it returns OAuthException
// code 2500). Nothing is duplicated into our database.
//
// Field support (Graph API v21.0 business-profile edge):
//   - about, address, description, email, vertical, websites —
//     readable + writable.
//   - profile_picture_url — readable only; writes go through
//     profile_picture_handle (from the photo upload).
//   - display name — NOT writable on this edge. The verified name
//     is read from the phone-number object (verified_name); renames
//     need Meta review in WhatsApp Manager, so the UI shows the
//     name read-only with a Manager link. No fake approval states.

export interface BusinessProfile {
  about: string | null;
  address: string | null;
  description: string | null;
  email: string | null;
  /** Read-only render URL for the current photo (may be null). */
  profile_picture_url: string | null;
  /** Industry vertical code, e.g. "PROF_SERVICES". May be null. */
  vertical: string | null;
  /** Up to 2 website URLs. */
  websites: string[];
}

/**
 * Industry vertical codes accepted by the `vertical` field, per the
 * Meta business-profile reference. The API is the final validator —
 * an unknown CURRENT value from Meta is preserved and shown as-is
 * rather than forced into this list.
 */
export const BUSINESS_VERTICALS: { code: string; label: string }[] = [
  { code: 'AUTO', label: 'Automotive' },
  { code: 'APPAREL', label: 'Apparel & Clothing' },
  { code: 'BEAUTY', label: 'Beauty & Personal Care' },
  { code: 'EDU', label: 'Education' },
  { code: 'ENTERTAIN', label: 'Entertainment' },
  { code: 'EVENT_PLAN', label: 'Event Planning' },
  { code: 'FINANCE', label: 'Finance' },
  { code: 'GROCERY', label: 'Grocery & Convenience' },
  { code: 'GOVT', label: 'Government' },
  { code: 'HOTEL', label: 'Hotel & Lodging' },
  { code: 'HEALTH', label: 'Health & Medical' },
  { code: 'NONPROFIT', label: 'Nonprofit' },
  { code: 'PROF_SERVICES', label: 'Professional Services' },
  { code: 'RETAIL', label: 'Retail & Shopping' },
  { code: 'TRAVEL', label: 'Travel & Transportation' },
  { code: 'RESTAURANT', label: 'Restaurant & Food' },
  { code: 'NOT_A_BIZ', label: 'Not a business' },
  { code: 'OTHER', label: 'Other' },
  { code: 'UNDEFINED', label: 'Unspecified' },
];

export const BUSINESS_PROFILE_LIMITS = {
  about: 512,
  description: 512,
  address: 256,
  email: 255,
  websitesMax: 2,
  photoMaxBytes: 5 * 1024 * 1024,
} as const;

export const BUSINESS_PROFILE_PHOTO_MIMES = [
  'image/jpeg',
  'image/png',
] as const;

const BUSINESS_PROFILE_FIELDS =
  'about,address,description,email,profile_picture_url,vertical,websites';

interface RawBusinessProfile {
  about?: string | null;
  address?: string | null;
  description?: string | null;
  email?: string | null;
  profile_picture_url?: string | null;
  vertical?: string | null;
  websites?: string[] | null;
}

function normalizeBusinessProfile(raw: RawBusinessProfile): BusinessProfile {
  return {
    about: raw.about ?? null,
    address: raw.address ?? null,
    description: raw.description ?? null,
    email: raw.email ?? null,
    profile_picture_url: raw.profile_picture_url ?? null,
    vertical: raw.vertical ?? null,
    websites: Array.isArray(raw.websites)
      ? raw.websites.filter((w): w is string => typeof w === 'string')
      : [],
  };
}

export interface GetBusinessProfileArgs {
  phoneNumberId: string;
  accessToken: string;
}

/** Read the current business profile from Meta. */
export async function getBusinessProfile(
  args: GetBusinessProfileArgs
): Promise<BusinessProfile> {
  const { phoneNumberId, accessToken } = args;
  const url = `${META_API_BASE}/${phoneNumberId}/whatsapp_business_profile?fields=${BUSINESS_PROFILE_FIELDS}`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  // Meta wraps the profile as { data: [profile] }; unwrap
  // defensively so a bare profile object keeps working too.
  const json = (await response.json()) as RawBusinessProfile & {
    data?: unknown;
  };
  const listed = Array.isArray(json.data) ? json.data[0] : undefined;
  const root: RawBusinessProfile =
    listed && typeof listed === 'object'
      ? (listed as RawBusinessProfile)
      : json;
  return normalizeBusinessProfile(root);
}

export interface BusinessProfileUpdate {
  about?: string | null;
  address?: string | null;
  description?: string | null;
  email?: string | null;
  /** Handle from uploadProfilePhoto (NOT a URL). */
  profile_picture_handle?: string;
  vertical?: string | null;
  websites?: string[];
}

export interface UpdateBusinessProfileArgs {
  phoneNumberId: string;
  accessToken: string;
  fields: BusinessProfileUpdate;
}

/**
 * Write business-profile fields to Meta. Only the keys present in
 * `fields` are sent — callers diff first (see
 * buildBusinessProfileUpdate) so unchanged fields are never rewritten.
 */
export async function updateBusinessProfile(
  args: UpdateBusinessProfileArgs
): Promise<void> {
  const { phoneNumberId, accessToken, fields } = args;
  const response = await fetch(
    `${META_API_BASE}/${phoneNumberId}/whatsapp_business_profile`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...fields }),
    }
  );
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
}

export interface UploadProfilePhotoArgs {
  /** Meta App id (per-account meta_app_id, else env META_APP_ID) — resumable upload is app-scoped. */
  appId: string;
  accessToken: string;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
}

/**
 * Upload a profile photo to Meta via the Resumable Upload API and
 * return the image handle to pass as `profile_picture_handle` in
 * updateBusinessProfile. The bytes are never stored locally.
 *
 * Flow (WhatsApp Cloud API business-profile photo):
 *   1. POST /{app-id}/uploads → upload session id
 *   2. POST /{session-id} with `Authorization: OAuth` + `file_offset`
 *      → image handle `h`
 *   3. Caller sets it via profile_picture_handle (see route).
 */
export async function uploadProfilePhoto(
  args: UploadProfilePhotoArgs
): Promise<{ handle: string }> {
  const { appId, accessToken, fileName, mimeType, bytes } = args;
  return uploadResumableMedia({
    appId,
    accessToken,
    fileName,
    mimeType,
    bytes,
  });
}

// ============================================================
// Message QR codes (/{phone_number_id}/message_qrdls)
//
// Meta is the source of truth: the code, deep link, and QR image
// all come from Meta. WACRM stores only organizational metadata
// (display name + last-known Meta values) in whatsapp_qr_codes.
// ============================================================

/**
 * QR image formats Meta can render for a message QR code.
 * SVG is the default (crisp at any print size).
 */
export const QR_IMAGE_FORMATS = ['SVG', 'PNG'] as const;

export type QrImageFormat = (typeof QR_IMAGE_FORMATS)[number];

export function isQrImageFormat(value: unknown): value is QrImageFormat {
  return (
    typeof value === 'string' &&
    (QR_IMAGE_FORMATS as readonly string[]).includes(value.toUpperCase())
  );
}

export function normalizeQrImageFormat(value: unknown): QrImageFormat {
  return isQrImageFormat(value)
    ? (value.toUpperCase() as QrImageFormat)
    : 'SVG';
}

/**
 * Prefilled-message guard. Meta is the final validator (its error is
 * surfaced verbatim), but rejecting empty/oversized input before the
 * network call keeps the failure instant and obvious. The ceiling
 * mirrors WhatsApp's text-message limit — Meta may accept less, and
 * its response decides.
 */
export const QR_PREFILLED_MESSAGE_MAX_LENGTH = 4096;

export function validateQrPrefilledMessage(message: unknown): string {
  if (typeof message !== 'string' || !message.trim()) {
    throw new Error('Prefilled message is required.');
  }
  const trimmed = message.trim();
  if (trimmed.length > QR_PREFILLED_MESSAGE_MAX_LENGTH) {
    throw new Error(
      `Prefilled message must be ${QR_PREFILLED_MESSAGE_MAX_LENGTH} characters or fewer.`
    );
  }
  return trimmed;
}

/** One Meta message QR code, normalized from the message_qrdls shape. */
export interface MetaQrCode {
  code: string;
  prefilled_message: string | null;
  deep_link_url: string | null;
  qr_image_url: string | null;
}

interface RawMetaQrCode {
  code?: unknown;
  prefilled_message?: unknown;
  deep_link_url?: unknown;
  qr_image_url?: unknown;
}

function normalizeMetaQrCode(raw: RawMetaQrCode): MetaQrCode | null {
  if (!raw || typeof raw.code !== 'string' || !raw.code) return null;
  return {
    code: raw.code,
    prefilled_message:
      typeof raw.prefilled_message === 'string' ? raw.prefilled_message : null,
    deep_link_url:
      typeof raw.deep_link_url === 'string' ? raw.deep_link_url : null,
    qr_image_url:
      typeof raw.qr_image_url === 'string' ? raw.qr_image_url : null,
  };
}

export interface ListMetaQrCodesArgs {
  phoneNumberId: string;
  accessToken: string;
}

/** List the QR codes Meta holds for this phone number. */
export async function listMetaQrCodes(
  args: ListMetaQrCodesArgs
): Promise<MetaQrCode[]> {
  const { phoneNumberId, accessToken } = args;
  const response = await fetch(
    `${META_API_BASE}/${phoneNumberId}/message_qrdls`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const json = (await response.json()) as { data?: unknown };
  const items = Array.isArray(json.data) ? json.data : [];
  return items
    .map((item) =>
      normalizeMetaQrCode(
        item && typeof item === 'object' ? (item as RawMetaQrCode) : {}
      )
    )
    .filter((qr): qr is MetaQrCode => qr !== null);
}

export interface CreateMetaQrCodeArgs {
  phoneNumberId: string;
  accessToken: string;
  prefilledMessage: string;
  imageFormat?: QrImageFormat;
}

/**
 * Create a Meta QR code. Returns Meta's record (code, deep link,
 * QR image). The display name lives only in WACRM — Meta has no
 * name field.
 */
export async function createMetaQrCode(
  args: CreateMetaQrCodeArgs
): Promise<MetaQrCode> {
  const { phoneNumberId, accessToken, imageFormat } = args;
  const prefilled_message = validateQrPrefilledMessage(args.prefilledMessage);
  const response = await fetch(
    `${META_API_BASE}/${phoneNumberId}/message_qrdls`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        prefilled_message,
        generate_qr_image: imageFormat ?? 'SVG',
      }),
    }
  );
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const qr = normalizeMetaQrCode((await response.json()) as RawMetaQrCode);
  if (!qr) throw new Error('Meta did not return a QR code');
  return qr;
}

export interface UpdateMetaQrCodeArgs {
  phoneNumberId: string;
  accessToken: string;
  code: string;
  prefilledMessage: string;
  imageFormat?: QrImageFormat;
}

/**
 * Update a Meta QR code's prefilled message (Meta identifies the
 * code by `code`). Optionally re-render the QR image in a different
 * format — when Meta ignores the format hint the existing image
 * stands, so callers fall back to the list endpoint.
 */
export async function updateMetaQrCode(
  args: UpdateMetaQrCodeArgs
): Promise<MetaQrCode> {
  const { phoneNumberId, accessToken, code, imageFormat } = args;
  if (!code) throw new Error('Meta QR code is required.');
  const prefilled_message = validateQrPrefilledMessage(args.prefilledMessage);
  const response = await fetch(
    `${META_API_BASE}/${phoneNumberId}/message_qrdls`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        code,
        prefilled_message,
        ...(imageFormat ? { generate_qr_image: imageFormat } : {}),
      }),
    }
  );
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
  const qr = normalizeMetaQrCode((await response.json()) as RawMetaQrCode);
  if (!qr) throw new Error('Meta did not return a QR code');
  return qr;
}

export interface DeleteMetaQrCodeArgs {
  phoneNumberId: string;
  accessToken: string;
  code: string;
}

/** Delete a Meta QR code from the phone number. */
export async function deleteMetaQrCode(
  args: DeleteMetaQrCodeArgs
): Promise<void> {
  const { phoneNumberId, accessToken, code } = args;
  if (!code) throw new Error('Meta QR code is required.');
  const response = await fetch(
    `${META_API_BASE}/${phoneNumberId}/message_qrdls/${encodeURIComponent(code)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`);
  }
}

/**
 * True when a Meta error means "this QR code is already gone"
 * (already deleted in WhatsApp, or an unknown code). Callers use
 * this to reconcile local metadata instead of crashing.
 */
export function isMetaQrNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  return (
    message.includes('does not exist') ||
    message.includes('not found') ||
    message.includes('invalid qr') ||
    message.includes('(code 100') ||
    message.includes('(code 33')
  );
}
