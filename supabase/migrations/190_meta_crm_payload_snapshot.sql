-- ============================================================
-- 190_meta_crm_payload_snapshot.sql — immutable confirmed-payload
-- snapshots for exact-payload preview → submit.
--
-- Every user-initiated Meta CRM delivery now shows the COMPLETE
-- backend-generated request body before confirm (prepare →
-- preview → confirm → submit). The confirmed body (+ its SHA-256
-- over the exact wire bytes) is persisted here so the async
-- outbox drain transmits THAT snapshot byte-identically — a
-- later contact edit, rematch, or re-preview can never alter an
-- already-confirmed delivery.
--
-- Additive ONLY: two nullable columns per ledger, no backfill
-- (NULL = legacy row, rebuilt at drain time exactly as before),
-- no data rewrite, no deletes, no updates, no new tables.
-- Existing rows and drains keep working untouched; rows written
-- before this migration drain via the legacy rebuild path.
--
-- Contents are safe to store: the snapshot holds the Meta event
-- name, occurrence time, exact Meta Lead ID digits, SHA-256
-- match hashes, and CRM branding — never raw emails/phones,
-- never access tokens or credentials.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

ALTER TABLE public.meta_crm_events
  ADD COLUMN IF NOT EXISTS payload_snapshot JSONB;
ALTER TABLE public.meta_crm_events
  ADD COLUMN IF NOT EXISTS payload_hash TEXT;

COMMENT ON COLUMN public.meta_crm_events.payload_snapshot IS
  'Immutable confirmed Meta request body ({ data: [...] }) for this delivery, stored at confirm time. The drain transmits this snapshot byte-identically instead of rebuilding; NULL on pre-190 rows means the legacy rebuild path.';
COMMENT ON COLUMN public.meta_crm_events.payload_hash IS
  'SHA-256 over the exact serialized wire bytes of payload_snapshot, for preview-vs-actual equality checks. NULL when no snapshot is stored.';

ALTER TABLE public.meta_crm_replays
  ADD COLUMN IF NOT EXISTS payload_snapshot JSONB;
ALTER TABLE public.meta_crm_replays
  ADD COLUMN IF NOT EXISTS payload_hash TEXT;

COMMENT ON COLUMN public.meta_crm_replays.payload_snapshot IS
  'Immutable confirmed Meta request body ({ data: [...] }) for this replay, stored at confirm time. The drain transmits this snapshot byte-identically instead of rebuilding; NULL on pre-190 rows means the legacy rebuild path.';
COMMENT ON COLUMN public.meta_crm_replays.payload_hash IS
  'SHA-256 over the exact serialized wire bytes of payload_snapshot, for preview-vs-actual equality checks. NULL when no snapshot is stored.';
