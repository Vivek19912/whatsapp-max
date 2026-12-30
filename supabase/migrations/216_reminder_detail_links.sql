-- ============================================================
-- 216_reminder_detail_links.sql — per-recipient secure lead-details
-- links for WhatsApp follow-up reminders.
--
-- A workspace-linked reminder sent through a template with a
-- dynamic "View Lead Details" URL button carries a bearer token
-- in the button suffix. Unlike new-lead assignment notifications
-- (token columns on lead_assignment_notifications, migration 213),
-- reminders fan out to one or more recipients and retry
-- independently, so the token belongs to the (reminder, recipient)
-- pair — exactly one live link per recipient per reminder:
--
--   - token_hash:    SHA-256 of the plaintext token (lookup key,
--                    same pattern as invitations / detail links).
--                    The plaintext is NEVER stored in this form.
--   - token_encrypted: AES-256-GCM ciphertext of the plaintext
--                    token (ENCRYPTION_KEY, server-side only).
--                    Held solely so a RETRY of the same recipient
--                    re-sends the SAME link: minting a fresh token
--                    on retry would invalidate a link Meta may
--                    already have delivered. A live (unexpired,
--                    unrevoked) row is therefore reused verbatim;
--                    rotation happens only after expiry/revocation.
--
-- Access model mirrors the service-role-only lock/queue tables:
-- RLS is enabled with NO policies (default-deny for anon and
-- authenticated). Only server code holding the service-role key
-- (the reminder scheduler and the public lead-details page
-- resolver) ever reads or writes these rows.
--
-- Idempotent — safe to run multiple times. Nullable-free defaults
-- keep pre-existing rows (none) unaffected; the table is new.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.reminder_detail_links (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Tenant key: every query scopes by account; account deletion
  -- cascades its links away with its reminders.
  account_id      UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  followup_id     UUID NOT NULL REFERENCES public.whatsapp_followups(id) ON DELETE CASCADE,
  -- Canonical digits-only E.164 recipient for this delivery
  -- (the exact `to` the scheduler sends to).
  recipient_phone TEXT NOT NULL,
  token_hash      TEXT NOT NULL,
  token_encrypted TEXT NOT NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  revoked_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- One link row per recipient per reminder (reused/rotated, never
  -- multiplied), so a delivered link survives sending retries.
  CONSTRAINT reminder_detail_links_followup_recipient_key
    UNIQUE (followup_id, recipient_phone)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_reminder_detail_links_token_hash
  ON public.reminder_detail_links (token_hash);

CREATE INDEX IF NOT EXISTS idx_reminder_detail_links_followup
  ON public.reminder_detail_links (followup_id);

ALTER TABLE public.reminder_detail_links ENABLE ROW LEVEL SECURITY;
-- Intentionally NO policies: service-role only (default-deny),
-- mirroring meta_lead_oauth_states and the other lock tables.

DROP TRIGGER IF EXISTS set_updated_at ON public.reminder_detail_links;
CREATE TRIGGER set_updated_at
  BEFORE UPDATE ON public.reminder_detail_links
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

COMMENT ON TABLE public.reminder_detail_links IS
  'Per-recipient bearer links for dynamic View Lead Details buttons on WhatsApp reminders. token_hash lookup; token_encrypted (AES-256-GCM) exists only so retries re-send the identical unexpired link. Service-role only, no RLS policies.';
