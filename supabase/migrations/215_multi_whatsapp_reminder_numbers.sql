-- ============================================================
-- 215_multi_whatsapp_reminder_numbers.sql — multiple reminder
-- WhatsApp numbers per user + multi-recipient reminder rows.
--
-- A. profiles.whatsapp_numbers JSONB
--   The user's saved Reminder WhatsApp Numbers (canonical
--   digits-only E.164 strings, max 10 enforced app-side).
--   Backfilled from the legacy single column; `whatsapp_number`
--   is KEPT and mirrors the first entry on every Settings save
--   (NULL when the list is empty) so all existing readers keep
--   working unchanged.
--
-- B. whatsapp_followups.recipient_phones JSONB
--   Creation-time recipient snapshot for a reminder. NULL means
--   "legacy single recipient" — resolve via the existing
--   `recipient_phone` column exactly as before (including the
--   stale-snapshot refresh for non-custom rows). List rows are
--   authoritative snapshots: later Settings changes never alter
--   them. `recipient_phone` mirrors the first recipient for
--   search/serializer compatibility.
--
-- C. whatsapp_followups.recipient_deliveries JSONB
--   Per-recipient delivery outcomes for list rows:
--   [{phone, status: pending|sent|failed, attempts,
--     whatsapp_message_id, failure_reason, sent_at}].
--   Persisted after every recipient attempt so a crashed worker
--   reclaim never re-sends to an already-successful number.
--   NULL on legacy rows (single-recipient outcome lives in the
--   parent columns as before).
--
-- D. Status 'partial'
--   Added to whatsapp_followup_status: some recipients were
--   delivered and some terminally failed. Existing statuses are
--   unchanged. (The new value is not USED anywhere in this
--   migration, which keeps ADD VALUE valid inside the runner's
--   transaction on modern Postgres.)
--
-- Idempotent — safe to run multiple times. No existing values
-- are deleted or rewritten beyond the whatsapp_numbers backfill.
-- ============================================================

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS whatsapp_numbers JSONB NOT NULL DEFAULT '[]'::jsonb;

UPDATE public.profiles
SET whatsapp_numbers = jsonb_build_array(whatsapp_number)
WHERE whatsapp_number IS NOT NULL
  AND btrim(whatsapp_number) <> ''
  AND (whatsapp_numbers IS NULL OR whatsapp_numbers = '[]'::jsonb);

ALTER TABLE public.whatsapp_followups
  ADD COLUMN IF NOT EXISTS recipient_phones JSONB;

ALTER TABLE public.whatsapp_followups
  ADD COLUMN IF NOT EXISTS recipient_deliveries JSONB;

ALTER TYPE public.whatsapp_followup_status ADD VALUE IF NOT EXISTS 'partial';
