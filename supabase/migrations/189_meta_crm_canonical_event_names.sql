-- ============================================================
-- 189_meta_crm_canonical_event_names.sql — accept canonical
-- Lead Quality event names alongside historical identifiers.
--
-- Canonical (new submissions, exact):
--   Lead, Interested, Qualified, Booked, Junk
-- Legacy (historical rows, read-only, never created anew):
--   InterestedLead, QualifiedLead, BookingConfirmed,
--   DisqualifiedLead
--
-- No data rewrite, no deletes, no updates — only CHECK widening
-- so new canonical sends and legacy history coexist. Original
-- rows and claims stay byte-identical.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

-- meta_crm_events ledger
ALTER TABLE public.meta_crm_events
  DROP CONSTRAINT IF EXISTS meta_crm_events_event_name_check;
ALTER TABLE public.meta_crm_events
  ADD CONSTRAINT meta_crm_events_event_name_check CHECK (event_name IN (
    'Lead',
    'Interested',
    'Qualified',
    'Booked',
    'Junk',
    'InterestedLead',
    'QualifiedLead',
    'BookingConfirmed',
    'DisqualifiedLead'
  ));

-- meta_crm_event_claims (must accept every name the ledger accepts)
ALTER TABLE public.meta_crm_event_claims
  DROP CONSTRAINT IF EXISTS meta_crm_event_claims_event_name_check;
-- Older environments may carry the CHECK without a stable name;
-- drop by best-effort and re-add canonically.
DO $$
BEGIN
  BEGIN
    ALTER TABLE public.meta_crm_event_claims
      DROP CONSTRAINT IF EXISTS meta_crm_event_claims_event_name_check;
  EXCEPTION WHEN OTHERS THEN NULL;
  END;
END $$;
ALTER TABLE public.meta_crm_event_claims
  ADD CONSTRAINT meta_crm_event_claims_event_name_check CHECK (event_name IN (
    'Lead',
    'Interested',
    'Qualified',
    'Booked',
    'Junk',
    'InterestedLead',
    'QualifiedLead',
    'BookingConfirmed',
    'DisqualifiedLead'
  ));

-- meta_crm_replays (destination-specific deliveries: canonical for
-- new rows, legacy preserved for history)
ALTER TABLE public.meta_crm_replays
  DROP CONSTRAINT IF EXISTS meta_crm_replays_event_name_check;
-- The 188 CHECK is inline (unnamed per-column); ensure canonical +
-- legacy are accepted by re-adding an explicit named CHECK.
-- If the column has no named CHECK, this simply adds one.
DO $$
BEGIN
  BEGIN
    ALTER TABLE public.meta_crm_replays
      ADD CONSTRAINT meta_crm_replays_event_name_check CHECK (event_name IN (
        'Lead',
        'Interested',
        'Qualified',
        'Booked',
        'Junk',
        'InterestedLead',
        'QualifiedLead',
        'BookingConfirmed',
        'DisqualifiedLead'
      ));
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
END $$;
