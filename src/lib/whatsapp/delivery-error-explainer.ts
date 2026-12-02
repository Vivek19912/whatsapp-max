/**
 * Human-readable explanations for Meta WhatsApp delivery errors.
 *
 * `messages.status = 'failed'` alone tells the user nothing about
 * *why* Meta refused delivery — the provider code/title lives in
 * `message_delivery_errors` (persisted by the webhook intake). This
 * module translates those codes into a short Inbox label plus a
 * longer detail string (rendered as a tooltip) and conservative
 * retry guidance.
 *
 * Pure + unit-tested. Never invents delivery guarantees: a 24-hour
 * wait is guidance, not a promise — Meta may keep refusing.
 */

export interface DeliveryErrorExplanation {
  /** Short Inbox label, e.g. "Blocked by Meta (131049)". */
  label: string;
  /** Longer detail for tooltips/logging. */
  detail: string;
  /** Conservative retry guidance shown with the explanation. */
  retryNote: string;
}

const RETRY_24H =
  'Wait at least 24 hours before retrying — immediate retries can extend the block. ' +
  'A reply from the recipient re-opens delivery. Other recipients are unaffected.';

/**
 * Translate a Meta delivery-error code into Inbox copy. Unknown
 * codes fall back to the provider title (or a generic label) so a
 * new Meta code never renders blank.
 */
export function explainDeliveryError(
  code: number | null | undefined,
  providerTitle?: string | null,
): DeliveryErrorExplanation {
  switch (code) {
    case 131049:
      return {
        label: 'Blocked by Meta (131049)',
        detail:
          'Meta chose not to deliver this message to maintain healthy ecosystem engagement. ' +
          'This is a per-recipient policy decision — rapid repeat marketing sends to the same ' +
          'person make it more likely, and it can also affect previously working templates.',
        retryNote: RETRY_24H,
      };
    case 131026:
      return {
        label: 'Undeliverable (131026)',
        detail:
          providerTitle?.trim() ||
          'The message could not be delivered to this recipient.',
        retryNote:
          'Check the number is a WhatsApp user, then retry once. If it persists, do not keep retrying.',
      };
    case 131047:
      return {
        label: 'Temporary failure (131047)',
        detail: 'Meta reported a temporary delivery failure (re-enqueue eligible).',
        retryNote: 'A single retry after some time is reasonable.',
      };
    case 131048:
      return {
        label: 'Blocked by Meta (131048)',
        detail: 'Meta blocked delivery of this message (spam/quality signal).',
        retryNote: RETRY_24H,
      };
    case 131051:
      return {
        label: 'Unsupported message type (131051)',
        detail: 'This phone number cannot receive this message type.',
        retryNote: 'Retrying will not help — use a different message type.',
      };
    case 131052:
      return {
        label: 'Media unavailable (131052)',
        detail: 'Meta could not fetch the message media.',
        retryNote: 'Verify the media URL is public, then retry once.',
      };
    case 132000:
      return {
        label: 'Template mismatch (132000)',
        detail: 'The message parameters did not match the approved template.',
        retryNote: 'Do not retry — fix the template or its variables first.',
      };
    default: {
      const title = providerTitle?.trim();
      return {
        label:
          typeof code === 'number'
            ? `Not delivered (Meta ${code})`
            : 'Not delivered by Meta',
        detail: title || 'Meta reported a delivery failure with no further detail.',
        retryNote:
          'Wait before retrying. If the block persists, follow the provider response.',
      };
    }
  }
}
