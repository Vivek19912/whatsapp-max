-- ============================================================
-- Assignment notifications: secure "View Lead Details" links
-- ============================================================
-- Extends the per-recipient outbox (migration 138 + 213) with
-- everything a tokenized lead-details page needs, stored on the
-- notification row itself (no new table):
--
--   lead_details_structured JSONB
--     Frozen [{question, answer}] snapshot captured at enqueue
--     time, for rendering the details page. Null unless the
--     table's include-complete-details setting was on. The page
--     reads ONLY this snapshot — never live form metadata.
--
--   detail_token_hash TEXT
--     SHA-256 of the opaque bearer token sent in the WhatsApp
--     URL button. Plaintext is never stored. Null until a
--     link-mode send generates a token; rotated (replaced) on
--     each new send attempt.
--
--   detail_link_expires_at TIMESTAMPTZ
--     Token expiry (30 days from generation).
--
--   detail_link_revoked_at TIMESTAMPTZ
--     Set when a token must stop working (e.g. the notification
--     reached a terminal failure state). Null = not revoked.
--
-- Existing rows stay all-null = no link issued; inline {{3}}
-- notifications and two-variable behaviour are unaffected.
-- Idempotent — safe to run multiple times. No data is deleted
-- or rewritten.
-- ============================================================

ALTER TABLE public.lead_assignment_notifications
  ADD COLUMN IF NOT EXISTS lead_details_structured JSONB;

ALTER TABLE public.lead_assignment_notifications
  ADD COLUMN IF NOT EXISTS detail_token_hash TEXT;

ALTER TABLE public.lead_assignment_notifications
  ADD COLUMN IF NOT EXISTS detail_link_expires_at TIMESTAMPTZ;

ALTER TABLE public.lead_assignment_notifications
  ADD COLUMN IF NOT EXISTS detail_link_revoked_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS uq_lead_assignment_notifications_detail_token_hash
  ON public.lead_assignment_notifications (detail_token_hash)
  WHERE detail_token_hash IS NOT NULL;
