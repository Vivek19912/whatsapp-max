-- ============================================================
-- 208_plus_reports.sql — Workspace Plus My Reports aggregation.
--
-- Server-side aggregates over OUTGOING call_events (all CallVault
-- channels). One row per carrier call outcome reported by CallVault
-- with idempotency via UNIQUE(account_id, client_event_id) — retries
-- never double-count; genuine repeats carry distinct ids and count
-- separately. Timestamps use occurred_at (actual CallLog call time,
-- so delayed uploads attribute correctly); created_at is upload
-- time only.
--
-- SCOPE (read carefully): call_events has no workspace/source
-- column, so these counts cover ALL outgoing calls recorded by
-- CallVault for the agent, NOT exclusively Workspace Plus calls.
-- The UI subtitle states this. Do not present these numbers as
-- Plus-only activity.
--
-- OUTCOME HONESTY: for direction='out', only 'answered' means
-- carrier-reported connected and only 'unknown' means unconfirmed.
-- 'missed'/'rejected' are inherently incoming (server contract:
-- outgoing missed/rejected do not occur — verified 0 rows in
-- production) and are never counted here, never fabricated into a
-- "not connected" metric, and never folded into the rate
-- denominator differently. Unknown outcomes are listed separately;
-- connection rate = connected / attempted, null when attempted=0.
--
-- Objects:
-- * plus_reports_check_access — shared DB-level authorization:
--   caller from auth.uid()/profiles (never params), viewers
--   rejected, Plus access enforced (owner/admin default true,
--   agent per plus_workspace_feature_access default false),
--   agents may query ONLY their own id (team scope forbidden),
--   cross-account callers rejected, unknown-agent scope returns
--   empty (no oracle).
-- * get_plus_reports_summary — per-agent attempted/connected/
--   unknown/first_at/last_at in one indexed scan over the
--   existing call_events_account_user_idx (no new index needed).
-- * get_plus_reports_buckets — per-bucket attempted/connected/
--   unknown for hourly (single-day) or daily (multi-day) charts.
--
-- SECURITY INVOKER + GRANT TO authenticated only. Idempotent.
-- ============================================================

-- Shared DB-level authorization for both reporting RPCs.
-- Raises 42501 on: anonymous, cross-account, viewer/other roles,
-- Plus-disabled callers, agents requesting team (NULL) or another
-- agent's id. Returns silently (caller validates target membership;
-- unknown-agent scope yields empty sets, never an error oracle).
CREATE OR REPLACE FUNCTION public.plus_reports_check_access(
  p_account_id UUID,
  p_agent_id UUID DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_caller UUID;
  v_caller_account UUID;
  v_role TEXT;
  v_plus BOOLEAN;
BEGIN
  v_caller := auth.uid();
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;
  SELECT p.account_id, p.account_role::TEXT INTO v_caller_account, v_role
  FROM profiles AS p WHERE p.user_id = v_caller;
  IF v_caller_account IS NULL OR v_caller_account <> p_account_id THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'agent') THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;
  IF v_role IN ('owner', 'admin') THEN
    SELECT COALESCE(
      (SELECT f.plus_enabled FROM plus_workspace_feature_access AS f
        WHERE f.account_id = v_caller_account AND f.user_id = v_caller),
      true) INTO v_plus;
  ELSE
    SELECT COALESCE(
      (SELECT f.plus_enabled FROM plus_workspace_feature_access AS f
        WHERE f.account_id = v_caller_account AND f.user_id = v_caller),
      false) INTO v_plus;
  END IF;
  IF NOT COALESCE(v_plus, false) THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;
  IF v_role = 'agent' THEN
    IF p_agent_id IS NULL THEN
      RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
    END IF;
    IF p_agent_id <> v_caller THEN
      RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
    END IF;
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.plus_reports_check_access(UUID, UUID) TO authenticated;

-- Per-agent aggregates for a half-open [p_from, p_to) window over
-- OUTGOING call_events. Attempted = COUNT(*); connected = answered;
-- unknown = outcome 'unknown' (listed separately, never forced into
-- not-connected). first_at/last_at = MIN/MAX(occurred_at).
-- NULL user_id rows are never attributed and are excluded.
CREATE OR REPLACE FUNCTION public.get_plus_reports_summary(
  p_account_id UUID,
  p_from TIMESTAMPTZ,
  p_to TIMESTAMPTZ,
  p_agent_id UUID DEFAULT NULL
) RETURNS TABLE (
  agent_user_id UUID,
  attempted BIGINT,
  connected BIGINT,
  unknown_count BIGINT,
  first_at TIMESTAMPTZ,
  last_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  PERFORM public.plus_reports_check_access(p_account_id, p_agent_id);
  IF p_from IS NULL OR p_to IS NULL OR NOT (p_from < p_to) THEN
    RAISE EXCEPTION 'Invalid range' USING ERRCODE = '22000';
  END IF;
  IF (EXTRACT(EPOCH FROM (p_to - p_from)) / 86400) > 366 THEN
    RAISE EXCEPTION 'Range too large' USING ERRCODE = '22000';
  END IF;

  RETURN QUERY
  SELECT
    e.user_id AS agent_user_id,
    COUNT(*)::BIGINT AS attempted,
    COUNT(*) FILTER (WHERE e.outcome = 'answered')::BIGINT AS connected,
    COUNT(*) FILTER (WHERE e.outcome = 'unknown')::BIGINT AS unknown_count,
    MIN(e.occurred_at) AS first_at,
    MAX(e.occurred_at) AS last_at
  FROM call_events AS e
  WHERE e.account_id = p_account_id
    AND e.direction = 'out'
    AND e.occurred_at >= p_from
    AND e.occurred_at < p_to
    AND e.user_id IS NOT NULL
    AND (p_agent_id IS NULL OR e.user_id = p_agent_id)
    AND EXISTS (
      SELECT 1 FROM profiles AS p
      WHERE p.account_id = p_account_id AND p.user_id = e.user_id
    )
  GROUP BY e.user_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_plus_reports_summary(UUID, TIMESTAMPTZ, TIMESTAMPTZ, UUID) TO authenticated;

-- Per-bucket series for charts. p_granularity: 'hour' (single-day,
-- 24 buckets 0-23 in p_tz) or 'day' (one row per calendar date in
-- p_tz). Attribution uses occurred_at converted to p_tz; bounds stay
-- absolute (tz affects buckets only). Unknown tz falls back to UTC.
CREATE OR REPLACE FUNCTION public.get_plus_reports_buckets(
  p_account_id UUID,
  p_from TIMESTAMPTZ,
  p_to TIMESTAMPTZ,
  p_agent_id UUID DEFAULT NULL,
  p_granularity TEXT DEFAULT 'day',
  p_tz TEXT DEFAULT 'Asia/Kolkata'
) RETURNS TABLE (
  bucket TEXT,
  attempted BIGINT,
  connected BIGINT,
  unknown_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_tz TEXT := 'UTC';
BEGIN
  PERFORM public.plus_reports_check_access(p_account_id, p_agent_id);
  IF p_from IS NULL OR p_to IS NULL OR NOT (p_from < p_to) THEN
    RAISE EXCEPTION 'Invalid range' USING ERRCODE = '22000';
  END IF;
  IF (EXTRACT(EPOCH FROM (p_to - p_from)) / 86400) > 366 THEN
    RAISE EXCEPTION 'Range too large' USING ERRCODE = '22000';
  END IF;
  BEGIN
    PERFORM now() AT TIME ZONE p_tz;
    v_tz := p_tz;
  EXCEPTION WHEN OTHERS THEN
    v_tz := 'UTC';
  END;

  IF p_granularity = 'hour' THEN
    RETURN QUERY
    WITH hours AS (
      SELECT generate_series(0, 23) AS h
    )
    SELECT
      LPAD(hours.h::TEXT, 2, '0') AS bucket,
      COUNT(e.id)::BIGINT AS attempted,
      COUNT(*) FILTER (WHERE e.outcome = 'answered')::BIGINT AS connected,
      COUNT(*) FILTER (WHERE e.outcome = 'unknown')::BIGINT AS unknown_count
    FROM hours
    LEFT JOIN call_events AS e
      ON e.account_id = p_account_id
      AND e.direction = 'out'
      AND e.occurred_at >= p_from
      AND e.occurred_at < p_to
      AND e.user_id IS NOT NULL
      AND (p_agent_id IS NULL OR e.user_id = p_agent_id)
      AND EXISTS (
        SELECT 1 FROM profiles AS p
        WHERE p.account_id = p_account_id AND p.user_id = e.user_id
      )
      AND (EXTRACT(HOUR FROM (e.occurred_at AT TIME ZONE v_tz)))::INT = hours.h
    GROUP BY hours.h
    ORDER BY hours.h;
  ELSE
    RETURN QUERY
    SELECT
      TO_CHAR((e.occurred_at AT TIME ZONE v_tz), 'YYYY-MM-DD') AS bucket,
      COUNT(*)::BIGINT AS attempted,
      COUNT(*) FILTER (WHERE e.outcome = 'answered')::BIGINT AS connected,
      COUNT(*) FILTER (WHERE e.outcome = 'unknown')::BIGINT AS unknown_count
    FROM call_events AS e
    WHERE e.account_id = p_account_id
      AND e.direction = 'out'
      AND e.occurred_at >= p_from
      AND e.occurred_at < p_to
      AND e.user_id IS NOT NULL
      AND (p_agent_id IS NULL OR e.user_id = p_agent_id)
      AND EXISTS (
        SELECT 1 FROM profiles AS p
        WHERE p.account_id = p_account_id AND p.user_id = e.user_id
      )
    GROUP BY 1
    ORDER BY 1;
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_plus_reports_buckets(UUID, TIMESTAMPTZ, TIMESTAMPTZ, UUID, TEXT, TEXT) TO authenticated;
