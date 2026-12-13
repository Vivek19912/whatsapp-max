-- ============================================================
-- 205_meta_ads_coverage.sql — date-level coverage ledger + automatic
-- backfill support. Additive: 203/204 files are NEVER modified here.
--
-- Problem: coverage was implied by a single last-covered window plus
-- exact period-cache rows, so any newly selected wider range showed
-- partial sums as if they were complete period totals.
--
-- This migration adds:
--   meta_ads_date_coverage — one row per (tenant, ad account, synced
--     date), written by the worker for every successfully synced range,
--     INCLUDING ranges with zero activity. A successfully synchronized
--     empty period is therefore recognized as complete, never as missing.
--   note_meta_ads_coverage — claim-fenced writer (same fencing contract
--     as publish_meta_ads_cache): validates running-claim ownership and
--     the live connection generation on locked rows inside the same
--     transaction that records the dates. Stale/disconnected workers can
--     never mark coverage.
--   get_meta_ads_coverage — owner-only exact coverage + missing span for
--     any [from, to] (used by the on-demand ensure endpoint and by the
--     worker's backfill chaining). Grants: authenticated + service_role.
--   get_meta_ads_sync_status — same signature, `covered` now computed
--     from the ledger (CREATE OR REPLACE, body only). When the ledger
--     has no rows yet for the account (pre-205 history), it falls back
--     to the legacy exact period-cache row check, so previously synced
--     scopes keep reporting as covered until new syncs write ledger rows.
--   meta_ads_sync_state.backfill_target — oldest date the automatic
--     backfill must reach (set by the worker when missing; no reconnect
--     required for existing connections).
--
-- Idempotent: IF NOT EXISTS / OR REPLACE. No existing function signature
-- is changed (sync-status keeps its signature; only its body is replaced).
-- Safe to re-run.
-- ============================================================

-- ---------- 1) Coverage ledger ----------
CREATE TABLE IF NOT EXISTS public.meta_ads_date_coverage (
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ad_account_id TEXT NOT NULL,
  date_start DATE NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, ad_account_id, date_start)
);
CREATE INDEX IF NOT EXISTS idx_meta_ads_coverage_lookup
  ON public.meta_ads_date_coverage (account_id, ad_account_id, date_start);
COMMENT ON TABLE public.meta_ads_date_coverage IS
  'Per-day sync proof. A row means the date was completely synchronized (zero-activity dates included). Missing row = unknown, never zero.';

ALTER TABLE public.meta_ads_date_coverage ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS meta_ads_coverage_owner_select ON public.meta_ads_date_coverage;
CREATE POLICY meta_ads_coverage_owner_select ON public.meta_ads_date_coverage FOR SELECT
  USING (is_account_member(account_id, 'owner'));
-- Ledger writes are worker-only (service-role, claim-fenced function below).
REVOKE ALL ON TABLE public.meta_ads_date_coverage FROM PUBLIC;
REVOKE ALL ON TABLE public.meta_ads_date_coverage FROM anon;
REVOKE ALL ON TABLE public.meta_ads_date_coverage FROM authenticated;
GRANT ALL ON TABLE public.meta_ads_date_coverage TO service_role;

-- ---------- 2) Backfill target ----------
ALTER TABLE public.meta_ads_sync_state ADD COLUMN IF NOT EXISTS backfill_target DATE;

-- ---------- 3) Claim-fenced coverage writer ----------
CREATE OR REPLACE FUNCTION note_meta_ads_coverage(
  p_account_id uuid,
  p_ad_account_id text,
  p_run_id text,
  p_from date,
  p_to date
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_status text;
  v_claimed_by text;
  v_claim_gen integer;
  v_conn_status text;
  v_conn_gen integer;
BEGIN
  IF p_account_id IS NULL OR p_ad_account_id IS NULL OR btrim(p_ad_account_id) = '' THEN
    RAISE EXCEPTION 'invalid scope' USING ERRCODE = 'P0001';
  END IF;
  IF p_run_id IS NULL OR btrim(p_run_id) = '' THEN
    RAISE EXCEPTION 'stale worker' USING ERRCODE = 'P0001';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to OR (p_to - p_from) > 400 THEN
    RAISE EXCEPTION 'invalid range' USING ERRCODE = 'P0001';
  END IF;

  SELECT s.status, s.claimed_by, s.claim_generation
    INTO v_status, v_claimed_by, v_claim_gen
  FROM public.meta_ads_sync_state s
  WHERE s.account_id = p_account_id AND s.ad_account_id = p_ad_account_id
  FOR UPDATE;
  IF NOT FOUND OR v_status <> 'running' OR v_claimed_by IS NULL OR v_claimed_by <> p_run_id THEN
    RAISE EXCEPTION 'stale worker' USING ERRCODE = 'P0001';
  END IF;

  SELECT c.status, c.generation
    INTO v_conn_status, v_conn_gen
  FROM public.meta_ads_account_connections c
  WHERE c.account_id = p_account_id AND c.ad_account_id = p_ad_account_id
  FOR UPDATE;
  IF NOT FOUND OR v_conn_status <> 'connected' OR v_conn_gen IS NULL
     OR v_claim_gen IS NULL OR v_conn_gen <> v_claim_gen THEN
    RAISE EXCEPTION 'connection changed' USING ERRCODE = 'P0001';
  END IF;

  -- Every date in the synced range counts as covered — including dates
  -- for which Meta reported zero activity (no cache rows were written).
  INSERT INTO public.meta_ads_date_coverage (account_id, ad_account_id, date_start, synced_at)
  SELECT p_account_id, p_ad_account_id, d::date, now()
  FROM generate_series(p_from, p_to, interval '1 day') AS d
  ON CONFLICT (account_id, ad_account_id, date_start) DO UPDATE SET synced_at = EXCLUDED.synced_at;
END;
$$;
REVOKE ALL ON FUNCTION note_meta_ads_coverage(uuid, text, text, date, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION note_meta_ads_coverage(uuid, text, text, date, date) FROM anon;
REVOKE ALL ON FUNCTION note_meta_ads_coverage(uuid, text, text, date, date) FROM authenticated;
GRANT EXECUTE ON FUNCTION note_meta_ads_coverage(uuid, text, text, date, date) TO service_role;

-- ---------- 4) Coverage reader (dashboard + worker chaining) ----------
CREATE OR REPLACE FUNCTION get_meta_ads_coverage(
  p_ad_account_id text,
  p_from date,
  p_to date,
  p_account_id uuid DEFAULT NULL
)
RETURNS TABLE (
  covered boolean, missing_from date, missing_to date, missing_days integer,
  last_synced_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
BEGIN
  IF p_ad_account_id IS NULL OR btrim(p_ad_account_id) = '' THEN RETURN; END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN RETURN; END IF;
  IF (p_to - p_from) > 400 THEN RETURN; END IF;
  IF session_user = 'service_role' THEN
    -- Worker path (never the browser): session_user is the authenticated
    -- JWT role, which the function owner switch does not change (unlike
    -- current_user). The tenant is bound through the connection row
    -- itself, so a worker can only ever read the tenant it was explicitly
    -- invoked for. Fail closed on mismatch.
    IF p_account_id IS NULL THEN RETURN; END IF;
    PERFORM 1 FROM public.meta_ads_account_connections c
    WHERE c.account_id = p_account_id AND c.ad_account_id = p_ad_account_id;
    IF NOT FOUND THEN RETURN; END IF;
    v_account := p_account_id;
  ELSE
    v_user := auth.uid();
    IF v_user IS NULL THEN RETURN; END IF;
    SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
    IF v_account IS NULL THEN RETURN; END IF;
    IF v_role IS NULL OR v_role <> 'owner' THEN RETURN; END IF;
    PERFORM 1 FROM public.meta_ads_account_connections c
    WHERE c.account_id = v_account AND c.ad_account_id = p_ad_account_id;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;

  RETURN QUERY
  WITH wanted AS (
    SELECT d::date AS day FROM generate_series(p_from, p_to, interval '1 day') AS d
  ),
  missing AS (
    SELECT w.day FROM wanted w
    WHERE NOT EXISTS (
      SELECT 1 FROM public.meta_ads_date_coverage c
      WHERE c.account_id = v_account
        AND c.ad_account_id = p_ad_account_id
        AND c.date_start = w.day
    )
  ),
  agg AS (
    SELECT COUNT(*)::integer AS n, MIN(m.day) AS mn, MAX(m.day) AS mx FROM missing m
  )
  SELECT
    (SELECT COALESCE(a.n, 0) = 0 FROM agg a),
    (SELECT a.mn FROM agg a),
    (SELECT a.mx FROM agg a),
    (SELECT COALESCE(a.n, 0) FROM agg a),
    (SELECT MAX(c.synced_at) FROM public.meta_ads_date_coverage c
      WHERE c.account_id = v_account AND c.ad_account_id = p_ad_account_id
        AND c.date_start >= p_from AND c.date_start <= p_to);
END;
$$;
REVOKE ALL ON FUNCTION get_meta_ads_coverage(text, date, date, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_meta_ads_coverage(text, date, date, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION get_meta_ads_coverage(text, date, date, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION get_meta_ads_coverage(text, date, date, uuid) TO service_role;

-- ---------- 5) Sync-status `covered` from the ledger (same signature) ----------
-- Body-only replacement: the ledger decides whenever it has any rows for
-- the account; otherwise the legacy exact period-cache row check applies,
-- so pre-205 synced scopes keep reporting as covered until new syncs
-- write ledger rows for them.
CREATE OR REPLACE FUNCTION get_meta_ads_sync_status(
  p_ad_account_id text,
  p_from date DEFAULT NULL,
  p_to date DEFAULT NULL,
  p_level text DEFAULT 'account',
  p_object_id text DEFAULT NULL
)
RETURNS TABLE (
  status text, last_success_at timestamptz, last_error text,
  next_run_at timestamptz, pending boolean,
  last_covered_from date, last_covered_to date, covered boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_level text;
  v_obj text;
  v_has_ledger boolean;
  v_ledger_covered boolean;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RETURN; END IF;
  IF v_role IS NULL OR v_role <> 'owner' THEN RETURN; END IF;
  IF p_ad_account_id IS NULL OR btrim(p_ad_account_id) = '' THEN RETURN; END IF;
  IF (p_from IS NOT NULL AND p_to IS NULL) OR (p_from IS NULL AND p_to IS NOT NULL) THEN RETURN; END IF;
  IF p_from IS NOT NULL AND p_to IS NOT NULL AND (p_from > p_to OR (p_to - p_from) > 400) THEN RETURN; END IF;
  PERFORM 1 FROM public.meta_ads_account_connections c
  WHERE c.account_id = v_account AND c.ad_account_id = p_ad_account_id;
  IF NOT FOUND THEN RETURN; END IF;
  v_level := CASE WHEN p_level IN ('account','campaign') THEN p_level ELSE 'account' END;
  v_obj := CASE WHEN p_object_id IS NULL OR btrim(p_object_id) = '' THEN NULL ELSE p_object_id END;

  SELECT EXISTS (
    SELECT 1 FROM public.meta_ads_date_coverage c
    WHERE c.account_id = v_account AND c.ad_account_id = p_ad_account_id LIMIT 1
  ) INTO v_has_ledger;

  IF p_from IS NOT NULL AND p_to IS NOT NULL AND v_has_ledger THEN
    SELECT NOT EXISTS (
      SELECT 1
      FROM generate_series(p_from, p_to, interval '1 day') AS d(day)
      WHERE NOT EXISTS (
        SELECT 1 FROM public.meta_ads_date_coverage c
        WHERE c.account_id = v_account
          AND c.ad_account_id = p_ad_account_id
          AND c.date_start = d.day::date
      )
    ) INTO v_ledger_covered;
  ELSE
    v_ledger_covered := NULL;
  END IF;

  RETURN QUERY
  SELECT
    COALESCE(s.status, 'pending'),
    s.last_success_at,
    s.last_error,
    s.next_run_at,
    COALESCE(s.status IN ('pending','failed') AND (s.claimed_at IS NULL) AND (s.next_run_at IS NULL OR s.next_run_at <= now()), false),
    s.last_covered_from,
    s.last_covered_to,
    CASE
      WHEN p_from IS NULL OR p_to IS NULL THEN NULL
      WHEN v_ledger_covered IS NOT NULL THEN v_ledger_covered
      ELSE EXISTS (
        SELECT 1 FROM public.meta_ads_period_cache p
        WHERE p.account_id = v_account
          AND p.ad_account_id = p_ad_account_id
          AND p.level = v_level
          AND p.object_id = CASE WHEN v_level = 'campaign' AND v_obj IS NOT NULL THEN v_obj ELSE p_ad_account_id END
          AND p.date_from = p_from AND p.date_to = p_to
          AND p.attribution = 'att7d_click_1d_view'
      )
    END
  FROM public.meta_ads_sync_state s
  WHERE s.account_id = v_account AND s.ad_account_id = p_ad_account_id;
END;
$$;
REVOKE ALL ON FUNCTION get_meta_ads_sync_status(text, date, date, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_meta_ads_sync_status(text, date, date, text, text) FROM anon;
GRANT EXECUTE ON FUNCTION get_meta_ads_sync_status(text, date, date, text, text) TO authenticated;
-- Back-compat revokes for the legacy single-arg form (harmless if absent).
DO $$ BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION get_meta_ads_sync_status(text) FROM PUBLIC';
EXCEPTION WHEN undefined_function THEN NULL;
END $$;
DO $$ BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION get_meta_ads_sync_status(text) FROM anon';
EXCEPTION WHEN undefined_function THEN NULL;
END $$;
