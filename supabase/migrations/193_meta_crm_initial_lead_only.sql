-- 193_meta_crm_initial_lead_only.sql
--
-- Meta CRM Feedback: the initial CRM event is always sent as
-- `initial_lead`. New submissions carry no other initial name.
--
-- * Backfills every workspace to the single supported value so
--   newly configured and existing workspaces behave identically.
-- * Flips the column default so rows created from here on inherit
--   it without an explicit write.
-- * The ledger is untouched: historical rows keep their canonical
--   "Lead" event names (deduplication keys them canonically), and
--   nothing is re-sent by this migration.
--
-- Idempotent — safe to run multiple times.

ALTER TABLE public.meta_crm_config
  ADD COLUMN IF NOT EXISTS initial_event_name TEXT NOT NULL DEFAULT 'Lead';

UPDATE public.meta_crm_config
  SET initial_event_name = 'initial_lead', updated_at = now()
  WHERE initial_event_name IS DISTINCT FROM 'initial_lead';

ALTER TABLE public.meta_crm_config
  ALTER COLUMN initial_event_name SET DEFAULT 'initial_lead';

COMMENT ON COLUMN public.meta_crm_config.initial_event_name IS
  'Outbound Meta event_name for initial Lead CRM events. Always "initial_lead"; historical rows keep canonical "Lead" in the ledger. See migration 192.';
