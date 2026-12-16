-- ============================================================
-- 212_meta_ads_recurring_sync.sql — recurring automatic sync + refresh tracking.
--
-- Root cause (Dec-15 incident): claim_meta_ads_sync could only claim
-- pending/failed/stale-running rows. A row with status='succeeded' could
-- NEVER be claimed again, so the hourly cadence (next_run_at), the
-- backfill chaining (sync_from/to stored with succeeded status), and any
-- self-healing of stale-today coverage were all dead text. Only manual
-- Refresh or uncovered-scope page visits ever synced again.
--
-- This migration (additive — 203/205/206/211 are NEVER modified here):
--   1. Adds refresh-request tracking columns to meta_ads_sync_state
--      (refresh_request_id/at/from/to) so a manual Refresh can be tracked
--      as a specific request and old coverage can never satisfy it.
--   2. Adds Pass 4 to claim_meta_ads_sync: due succeeded rows
--      (next_run_at <= now()) become claimable again, preserving the
--      exact fencing contract of Passes 1-3 (connected-only, due-only,
--      unclaimed-or-stale, FOR UPDATE SKIP LOCKED, generation pinning).
--      Existing stuck succeeded jobs become eligible immediately —
--      no disconnect/reconnect required.
--   3. Widens idx_meta_ads_sync_due to include succeeded rows so the
--      periodic claim stays index-assisted.
--   4. Extends get_meta_ads_sync_status with the refresh-request columns
--      (same args, additive OUT columns only) so the dashboard can wait
--      for a SPECIFIC request instead of any stale coverage. Range guard
--      uses the 1200-day ceiling from migration 211.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS / DROP INDEX IF EXISTS /
-- CREATE OR REPLACE. Safe to re-run.
-- ============================================================

-- ---------- 1) Refresh-request tracking ----------
ALTER TABLE public.meta_ads_sync_state ADD COLUMN IF NOT EXISTS refresh_request_id TEXT;
ALTER TABLE public.meta_ads_sync_state ADD COLUMN IF NOT EXISTS refresh_requested_at TIMESTAMPTZ;
ALTER TABLE public.meta_ads_sync_state ADD COLUMN IF NOT EXISTS refresh_from DATE;
ALTER TABLE public.meta_ads_sync_state ADD COLUMN IF NOT EXISTS refresh_to DATE;

-- ---------- 2) Due-row index covers recurring (succeeded) rows ----------
DROP INDEX IF EXISTS public.idx_meta_ads_sync_due;
CREATE INDEX IF NOT EXISTS idx_meta_ads_sync_due ON public.meta_ads_sync_state (next_run_at)
  WHERE status IN ('pending','failed','succeeded') AND claimed_at IS NULL;

COMMENT ON TABLE public.meta_ads_sync_state IS 'Sync watermark + claim row per (tenant, ad account). Claimed with UPDATE ... WHERE PK AND (claimed_at IS NULL OR stale) AND next_run_at <= now() AND status IN (pending,failed,succeeded-due). Succeeded rows become claimable again when their hourly next_run_at is due (recurring cadence + backfill chaining).';

-- ---------- 3) Claim: Pass 4 — due succeeded rows (recurring cadence) ----------
-- Passes 1-3 are byte-identical to 203 (pending / failed-backoff /
-- stale-running). Pass 4 revives the hourly cadence: a succeeded row whose
-- next_run_at has arrived is claimed as a new periodic run. The stored
-- sync_from/to (chained backfill span, if any) is returned as-is so
-- historical chaining continues; a NULL span means "default recent window"
-- and the worker computes the trailing dates in the account timezone.
CREATE OR REPLACE FUNCTION claim_meta_ads_sync(p_claimed_by text)
RETURNS TABLE (
  o_account_id uuid, o_ad_account_id text, o_run_id text,
  o_from date, o_to date, o_generation integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_run text;
  v_cutoff timestamptz;
  v_a uuid;
  v_b text;
  v_f date;
  v_t date;
  v_g integer;
BEGIN
  IF p_claimed_by IS NULL OR btrim(p_claimed_by) = '' THEN RETURN; END IF;
  v_run := btrim(p_claimed_by) || '-' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSMS')
    || '-' || substr(md5(random()::text), 1, 8);
  v_cutoff := now() - interval '10 minutes';

  -- Pass 1: due pending jobs.
  SELECT s.account_id, s.ad_account_id, s.sync_from, s.sync_to, c.generation
    INTO v_a, v_b, v_f, v_t, v_g
  FROM public.meta_ads_sync_state s
  JOIN public.meta_ads_account_connections c
    ON c.account_id = s.account_id AND c.ad_account_id = s.ad_account_id
  WHERE c.status = 'connected'
    AND s.status = 'pending' AND s.next_run_at <= now()
    AND (s.claimed_at IS NULL OR s.claimed_at < v_cutoff)
  ORDER BY s.next_run_at ASC
  LIMIT 1
  FOR UPDATE OF s SKIP LOCKED;
  IF FOUND THEN
    UPDATE public.meta_ads_sync_state s SET
      status = 'running', claimed_at = now(), claimed_by = v_run,
      claim_generation = v_g, updated_at = now()
    WHERE s.account_id = v_a AND s.ad_account_id = v_b;
    o_account_id := v_a; o_ad_account_id := v_b; o_run_id := v_run;
    o_from := v_f; o_to := v_t; o_generation := v_g;
    RETURN NEXT;
    RETURN;
  END IF;

  -- Pass 2: due failed jobs (bounded backoff reached).
  SELECT s.account_id, s.ad_account_id, s.sync_from, s.sync_to, c.generation
    INTO v_a, v_b, v_f, v_t, v_g
  FROM public.meta_ads_sync_state s
  JOIN public.meta_ads_account_connections c
    ON c.account_id = s.account_id AND c.ad_account_id = s.ad_account_id
  WHERE c.status = 'connected'
    AND s.status = 'failed' AND s.next_run_at <= now()
    AND (s.claimed_at IS NULL OR s.claimed_at < v_cutoff)
  ORDER BY s.next_run_at ASC
  LIMIT 1
  FOR UPDATE OF s SKIP LOCKED;
  IF FOUND THEN
    UPDATE public.meta_ads_sync_state s SET
      status = 'running', claimed_at = now(), claimed_by = v_run,
      claim_generation = v_g, updated_at = now()
    WHERE s.account_id = v_a AND s.ad_account_id = v_b;
    o_account_id := v_a; o_ad_account_id := v_b; o_run_id := v_run;
    o_from := v_f; o_to := v_t; o_generation := v_g;
    RETURN NEXT;
    RETURN;
  END IF;

  -- Pass 3: stale running claims (crashed worker): claimed but expired.
  SELECT s.account_id, s.ad_account_id, s.sync_from, s.sync_to, c.generation
    INTO v_a, v_b, v_f, v_t, v_g
  FROM public.meta_ads_sync_state s
  JOIN public.meta_ads_account_connections c
    ON c.account_id = s.account_id AND c.ad_account_id = s.ad_account_id
  WHERE c.status = 'connected'
    AND s.status = 'running' AND s.claimed_at IS NOT NULL AND s.claimed_at < v_cutoff
  ORDER BY s.next_run_at ASC
  LIMIT 1
  FOR UPDATE OF s SKIP LOCKED;
  IF FOUND THEN
    UPDATE public.meta_ads_sync_state s SET
      status = 'running', claimed_at = now(), claimed_by = v_run,
      claim_generation = v_g, attempts = s.attempts + 1, updated_at = now()
    WHERE s.account_id = v_a AND s.ad_account_id = v_b;
    o_account_id := v_a; o_ad_account_id := v_b; o_run_id := v_run;
    o_from := v_f; o_to := v_t; o_generation := v_g;
    RETURN NEXT;
    RETURN;
  END IF;

  -- Pass 4: due succeeded rows (recurring hourly cadence + backfill
  -- chaining). A succeeded row whose next_run_at has arrived is claimed as
  -- a new run. Concurrency, fencing, and tenant isolation are identical to
  -- Passes 1-2: only connected tenants, only due rows, only unclaimed or
  -- stale claims, single-row SKIP LOCKED. Failed/backoff rows are NOT
  -- affected (Pass 2 still owns them).
  SELECT s.account_id, s.ad_account_id, s.sync_from, s.sync_to, c.generation
    INTO v_a, v_b, v_f, v_t, v_g
  FROM public.meta_ads_sync_state s
  JOIN public.meta_ads_account_connections c
    ON c.account_id = s.account_id AND c.ad_account_id = s.ad_account_id
  WHERE c.status = 'connected'
    AND s.status = 'succeeded' AND s.next_run_at <= now()
    AND (s.claimed_at IS NULL OR s.claimed_at < v_cutoff)
  ORDER BY s.next_run_at ASC
  LIMIT 1
  FOR UPDATE OF s SKIP LOCKED;
  IF FOUND THEN
    UPDATE public.meta_ads_sync_state s SET
      status = 'running', claimed_at = now(), claimed_by = v_run,
      claim_generation = v_g, updated_at = now()
    WHERE s.account_id = v_a AND s.ad_account_id = v_b;
    o_account_id := v_a; o_ad_account_id := v_b; o_run_id := v_run;
    o_from := v_f; o_to := v_t; o_generation := v_g;
    RETURN NEXT;
    RETURN;
  END IF;
  RETURN;
END;
$$;
REVOKE ALL ON FUNCTION claim_meta_ads_sync(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION claim_meta_ads_sync(text) FROM anon;
REVOKE ALL ON FUNCTION claim_meta_ads_sync(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION claim_meta_ads_sync(text) TO service_role;

-- ---------- 4) Sync-status + refresh-request columns ----------
-- Same args and same covered logic as 205 (ledger-first, period-cache
-- fallback), plus the four refresh-request columns so the UI can wait for
-- a SPECIFIC manual refresh instead of any stale coverage. 1200-day
-- ceiling per migration 211. DROP + CREATE (not OR REPLACE): the OUT
-- table gains columns, which PostgreSQL rejects as a return-type change.
DROP FUNCTION IF EXISTS get_meta_ads_sync_status(text, date, date, text, text);
CREATE FUNCTION get_meta_ads_sync_status(
  p_ad_account_id text,
  p_from date DEFAULT NULL,
  p_to date DEFAULT NULL,
  p_level text DEFAULT 'account',
  p_object_id text DEFAULT NULL
)
RETURNS TABLE (
  status text, last_success_at timestamptz, last_error text,
  next_run_at timestamptz, pending boolean,
  last_covered_from date, last_covered_to date, covered boolean,
  refresh_request_id text, refresh_requested_at timestamptz,
  refresh_from date, refresh_to date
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
  IF p_from IS NOT NULL AND p_to IS NOT NULL AND (p_from > p_to OR (p_to - p_from) > 1200) THEN RETURN; END IF;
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
    END,
    s.refresh_request_id,
    s.refresh_requested_at,
    s.refresh_from,
    s.refresh_to
  FROM public.meta_ads_sync_state s
  WHERE s.account_id = v_account AND s.ad_account_id = p_ad_account_id;
END;
$$;
REVOKE ALL ON FUNCTION get_meta_ads_sync_status(text, date, date, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_meta_ads_sync_status(text, date, date, text, text) FROM anon;
GRANT EXECUTE ON FUNCTION get_meta_ads_sync_status(text, date, date, text, text) TO authenticated;
DO $$ BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION get_meta_ads_sync_status(text) FROM PUBLIC';
EXCEPTION WHEN undefined_function THEN NULL;
END $$;
DO $$ BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION get_meta_ads_sync_status(text) FROM anon';
EXCEPTION WHEN undefined_function THEN NULL;
END $$;
