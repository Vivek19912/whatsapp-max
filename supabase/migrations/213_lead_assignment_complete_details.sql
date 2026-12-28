-- ============================================================
-- Per-table assignment: "Include Complete Lead Details"
-- ============================================================
-- Adds a table-level opt-in (default OFF, so every existing
-- configuration keeps its current behaviour untouched) plus an
-- enqueue-time snapshot column on the notification outbox.
--
-- lead_assignment_table_configs.include_complete_lead_details
--   When true, WhatsApp assignee alerts for this Meta Lead Ads
--   table append the lead's answered form questions/answers via
--   the template's {{3}} variable. Existing rows default false.
--
-- lead_assignment_notifications.lead_details
--   Frozen formatted-details snapshot captured at enqueue time
--   (null unless the feature was on for that assignment), so the
--   cron drain never re-derives labels/options from form metadata
--   that may have been re-synced after the lead arrived.
--   Existing rows stay null = legacy two-variable behaviour.
--
-- Idempotent — safe to run multiple times. No data is deleted
-- or rewritten.
-- ============================================================

ALTER TABLE public.lead_assignment_table_configs
  ADD COLUMN IF NOT EXISTS include_complete_lead_details BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE public.lead_assignment_notifications
  ADD COLUMN IF NOT EXISTS lead_details TEXT;
