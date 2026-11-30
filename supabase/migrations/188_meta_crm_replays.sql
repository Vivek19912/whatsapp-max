-- ============================================================
-- 188_meta_crm_replays.sql — per-dataset historical event replay.
--
-- A sent Meta CRM event is bound to the dataset it was delivered
-- to. When an account switches to a new dataset, the old rows
-- must NOT be reinterpreted as delivered to the new one, and the
-- live outbox must NOT silently resend history. Replays are
-- explicit, one-at-a-time, administrator-confirmed submissions of
-- a single historical event to its account's CURRENT dataset,
-- recorded in their own ledger so the original history (and its
-- claims) stays byte-identical.
--
-- Identity: one replay per (original_event_id, destination_dataset_id).
-- Different destinations are independent delivery identities;
-- repeats to the same destination collapse to the recorded replay.
--
-- The worker always sends to the PINNED destination_dataset_id on
-- the replay row — never the account's live configuration — with
-- the owning account's dedicated CRM token. No bulk replay, no
-- backfill, no automatic enqueue anywhere in this migration.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.meta_crm_replays (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  original_event_id     UUID NOT NULL REFERENCES public.meta_crm_events(id) ON DELETE CASCADE,
  account_id            UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  flow_id               UUID REFERENCES public.flows(id) ON DELETE SET NULL,
  flow_run_id           UUID REFERENCES public.flow_runs(id) ON DELETE SET NULL,
  submission_id         UUID REFERENCES public.meta_lead_submissions(id) ON DELETE SET NULL,
  meta_lead_id          TEXT NOT NULL,
  event_name            TEXT NOT NULL
                          CHECK (event_name IN (
                            'Lead',
                            'InterestedLead',
                            'QualifiedLead',
                            'BookingConfirmed',
                            'DisqualifiedLead',
                            'Junk'
                          )),
  from_quality          TEXT NOT NULL DEFAULT '',
  to_quality            TEXT NOT NULL DEFAULT '',
  event_time            TIMESTAMPTZ NOT NULL,
  original_dataset_id   TEXT NOT NULL,
  destination_dataset_id TEXT NOT NULL,
  status                meta_crm_event_status NOT NULL DEFAULT 'pending',
  attempts              INT NOT NULL DEFAULT 0,
  max_attempts          INT NOT NULL DEFAULT 8,
  last_error            TEXT,
  meta_response         JSONB,
  next_retry_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at               TIMESTAMPTZ,
  requested_by          UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT meta_crm_replays_original_destination_key
    UNIQUE (original_event_id, destination_dataset_id)
);

COMMENT ON TABLE public.meta_crm_replays IS
  'Audited per-event dataset replays. One row per (original sent event, destination dataset); the worker sends ONLY to destination_dataset_id with the owning account token. Original meta_crm_events rows and meta_crm_event_claims are never modified by replay flows.';

-- Drain lookup: due pending replays per account (mirrors the event drain index).
CREATE INDEX IF NOT EXISTS idx_meta_crm_replays_drain
  ON public.meta_crm_replays (account_id, status, next_retry_at)
  WHERE status = 'pending';

-- Lookup: existing replay for one original event + destination.
CREATE INDEX IF NOT EXISTS idx_meta_crm_replays_original_destination
  ON public.meta_crm_replays (original_event_id, destination_dataset_id);

CREATE INDEX IF NOT EXISTS idx_meta_crm_replays_account
  ON public.meta_crm_replays (account_id, created_at DESC);

DROP TRIGGER IF EXISTS set_updated_at ON public.meta_crm_replays;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.meta_crm_replays
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.meta_crm_replays ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS meta_crm_replays_select ON public.meta_crm_replays;
CREATE POLICY meta_crm_replays_select ON public.meta_crm_replays
  FOR SELECT USING (is_account_member(account_id));
DROP POLICY IF EXISTS meta_crm_replays_insert ON public.meta_crm_replays;
CREATE POLICY meta_crm_replays_insert ON public.meta_crm_replays
  FOR INSERT WITH CHECK (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS meta_crm_replays_update ON public.meta_crm_replays;
CREATE POLICY meta_crm_replays_update ON public.meta_crm_replays
  FOR UPDATE USING (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS meta_crm_replays_delete ON public.meta_crm_replays;
CREATE POLICY meta_crm_replays_delete ON public.meta_crm_replays
  FOR DELETE USING (is_account_member(account_id, 'admin'));
