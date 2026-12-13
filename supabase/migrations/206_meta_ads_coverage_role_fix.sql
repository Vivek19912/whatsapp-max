-- ============================================================
-- 206_meta_ads_coverage_role_fix.sql — service-role detection fix.
--
-- Additive correction to 205 (which is NEVER modified by this file).
-- 205's get_meta_ads_coverage branched on `session_user = 'service_role'`,
-- but under PostgREST session_user is always the login role
-- ('authenticator'), and inside a SECURITY DEFINER function
-- current_user is the function owner — so neither variable ever
-- identifies the worker, and every service-role coverage call returned
-- zero rows. With no coverage ever reported, the worker's historical
-- backfill chaining never fired (every successful sync fell back to the
-- hourly cadence instead of queuing the missing span).
--
-- This migration replaces ONLY the role-detection branch: the request is
-- treated as the worker when the verified JWT carries role service_role
-- (request.jwt.claims, with request.jwt.claim.role as fallback). Browser
-- users can never present that role (they do not hold the service key;
-- PostgREST verifies JWT signatures server-side). A direct-DB session
-- authenticated as the service_role login role keeps working.
--
-- Everything else (tenant binding through the connection row, coverage
-- math, grants) is byte-identical to 205. Idempotent: CREATE OR REPLACE
-- plus explicit REVOKE/GRANT (safe to re-run).
-- ============================================================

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
  v_claims text;
  v_jwt_role text := '';
BEGIN
  IF p_ad_account_id IS NULL OR btrim(p_ad_account_id) = '' THEN RETURN; END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN RETURN; END IF;
  IF (p_to - p_from) > 400 THEN RETURN; END IF;
  -- Service-role detection MUST use the verified JWT claims: PostgREST
  -- serves every request with session_user set to the login role and
  -- SECURITY DEFINER resets current_user to the function owner, so
  -- neither variable can identify the worker. Only the JWT role can.
  -- request.jwt.claims is '' (not NULL) when unset: NULLIF guards the
  -- ::json cast, and pg_input_is_valid guards garbage. Browsers can never
  -- present role service_role (no service key; PostgREST verifies JWTs).
  v_claims := NULLIF(current_setting('request.jwt.claims', true), '');
  IF v_claims IS NOT NULL AND pg_input_is_valid(v_claims, 'json') THEN
    v_jwt_role := COALESCE((v_claims::json ->> 'role'), '');
  END IF;
  IF v_jwt_role = 'service_role'
     OR COALESCE(current_setting('request.jwt.claim.role', true), '') = 'service_role'
     OR session_user = 'service_role' THEN
    -- Worker path (never the browser): the tenant is bound through the
    -- connection row itself, so a worker can only ever read the tenant
    -- it was explicitly invoked for. Fail closed on mismatch.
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
