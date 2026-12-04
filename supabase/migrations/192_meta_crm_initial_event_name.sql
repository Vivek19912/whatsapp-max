-- 192_meta_crm_initial_event_name.sql
--
-- Meta CRM Feedback: configurable outbound name for the initial
-- CRM event.
--
-- `initial_event_name` selects the Meta event_name sent for an
-- initial Lead (the "" → Lead transition), without changing the
-- internal Lead Quality stage names: the ledger, dropdowns, and
-- deduplication keys keep using the canonical "Lead".
--
--   'Lead'         — legacy standard event (default; no behavior change)
--   'initial_lead' — custom event name for the initial CRM event
--
-- Defaults to 'Lead' so existing workspaces keep byte-identical
-- behavior until an admin explicitly opts a workspace in. Fully
-- reversible at any time via the CRM Integration settings.
-- Validation of the value happens application-side; the column
-- accepts text so a future rename never requires a CHECK change.

ALTER TABLE public.meta_crm_config
  ADD COLUMN IF NOT EXISTS initial_event_name TEXT NOT NULL DEFAULT 'Lead';

COMMENT ON COLUMN public.meta_crm_config.initial_event_name IS
  'Outbound Meta event_name for initial Lead CRM events ("Lead" or "initial_lead"). Internal stage names and ledger values stay canonical "Lead". Defaults to Lead.';
