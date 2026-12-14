-- ============================================================
-- 209_plus_reports_disposition_source.sql — My Reports measures
-- submitted Workspace Plus dispositions (Start Calling → Lead
-- Details → Dispose Lead → Yes Connected / Not Connected → Submit).
--
-- ADDITIVE correction to 208 (which is NEVER modified by this file).
-- 208 aggregated outgoing CallVault call_events; that source covers
-- ALL CRM calling activity with no workspace flag and can never
-- represent Plus-exclusive calling activity, so it is the wrong
-- source for My Reports. This migration REPLACES ONLY the reporting
-- query bodies: per-agent aggregates and chart buckets now read
-- plus_workspace_dispositions (one row per successfully submitted
-- disposition; UNIQUE(account_id, idempotency_key) dedupes same-key
-- retries; failed submissions insert nothing).
--
-- Counting rules (enforced by the existing submit path, 194/201):
-- each committed disposition row = exactly one recorded attempt;
-- outcome split is connected vs not_connected (CHECK constraint, so
-- attempted = connected + not_connected always); created_at is the
-- SUBMISSION timestamp and is the reporting timestamp (charts and
-- first/last use it — labelled First/Last Disposition, never
-- misrepresented as telephone call time). No CallVault tables,
-- recordings, durations, or carrier outcomes are read here.
--
-- Objects:
-- * plus_disp_account_agent_created_idx — per-agent time ranges
--   (existing indexes cover account+run and account+created only).
--   Justification: the summary/buckets filters are exactly
--   (account_id, agent_user_id, created_at range); without it every
--   report is a full-account scan.
-- * get_plus_reports_summary / get_plus_reports_buckets — SAME
--   signatures, SAME auth helper (plus_reports_check_access,
--   unchanged), new bodies over dispositions. Buckets return
--   (bucket, attempted, connected, not_connected).
--
-- SECURITY INVOKER + GRANT TO authenticated only. Idempotent
-- (CREATE OR REPLACE + IF NOT EXISTS). Safe to re-run.
-- ============================================================

-- 208 defined these two RPCs over call_events with an
-- (agent, attempted, connected, unknown_count, ...) shape. The
-- disposition source renames that column to not_connected, which
-- changes the row type — CREATE OR REPLACE cannot do that, so the
-- old definitions are dropped first (transactional; re-granted
-- below). plus_reports_check_access is unchanged and is NOT
-- dropped or redefined here.
DROP FUNCTION IF EXISTS public.get_plus_reports_summary(UUID, TIMESTAMPTZ, TIMESTAMPTZ, UUID);
DROP FUNCTION IF EXISTS public.get_plus_reports_buckets(UUID, TIMESTAMPTZ, TIMESTAMPTZ, UUID, TEXT, TEXT);

-- Per-agent submission-time ranges.
CREATE INDEX IF NOT EXISTS plus_disp_account_agent_created_idx
  ON plus_workspace_dispositions (account_id, agent_user_id, created_at DESC);

-- Per-agent aggregates for a half-open [p_from, p_to) window over
-- SUBMITTED dispositions. first_at/last_at = MIN/MAX(created_at =
-- submission time). NULL agent_user_id rows are never attributed
-- and are excluded; rows whose agent left the account are still
-- counted (agent_user_id never changes on reassignment) and are
-- verified to belong to the account via profiles.
CREATE OR REPLACE FUNCTION public.get_plus_reports_summary(
  p_account_id UUID,
  p_from TIMESTAMPTZ,
  p_to TIMESTAMPTZ,
  p_agent_id UUID DEFAULT NULL
) RETURNS TABLE (
  agent_user_id UUID,
  attempted BIGINT,
  connected BIGINT,
  not_connected BIGINT,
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
    d.agent_user_id AS agent_user_id,
    COUNT(*)::BIGINT AS attempted,
    COUNT(*) FILTER (WHERE d.outcome = 'connected')::BIGINT AS connected,
    COUNT(*) FILTER (WHERE d.outcome = 'not_connected')::BIGINT AS not_connected,
    MIN(d.created_at) AS first_at,
    MAX(d.created_at) AS last_at
  FROM plus_workspace_dispositions AS d
  WHERE d.account_id = p_account_id
    AND d.created_at >= p_from
    AND d.created_at < p_to
    AND d.agent_user_id IS NOT NULL
    AND (p_agent_id IS NULL OR d.agent_user_id = p_agent_id)
    AND EXISTS (
      SELECT 1 FROM profiles AS p
      WHERE p.account_id = p_account_id AND p.user_id = d.agent_user_id
    )
  GROUP BY d.agent_user_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_plus_reports_summary(UUID, TIMESTAMPTZ, TIMESTAMPTZ, UUID) TO authenticated;

-- Per-bucket series for charts. p_granularity: 'hour' (single-day,
-- 24 buckets 0-23 in p_tz) or 'day' (one row per calendar date in
-- p_tz). Attribution uses created_at (submission time) converted to
-- p_tz; bounds stay absolute (tz affects buckets only). Unknown tz
-- falls back to UTC.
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
  not_connected BIGINT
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
      COUNT(d.id)::BIGINT AS attempted,
      COUNT(*) FILTER (WHERE d.outcome = 'connected')::BIGINT AS connected,
      COUNT(*) FILTER (WHERE d.outcome = 'not_connected')::BIGINT AS not_connected
    FROM hours
    LEFT JOIN plus_workspace_dispositions AS d
      ON d.account_id = p_account_id
      AND d.created_at >= p_from
      AND d.created_at < p_to
      AND d.agent_user_id IS NOT NULL
      AND (p_agent_id IS NULL OR d.agent_user_id = p_agent_id)
      AND EXISTS (
        SELECT 1 FROM profiles AS p
        WHERE p.account_id = p_account_id AND p.user_id = d.agent_user_id
      )
      AND (EXTRACT(HOUR FROM (d.created_at AT TIME ZONE v_tz)))::INT = hours.h
    GROUP BY hours.h
    ORDER BY hours.h;
  ELSE
    RETURN QUERY
    SELECT
      TO_CHAR((d.created_at AT TIME ZONE v_tz), 'YYYY-MM-DD') AS bucket,
      COUNT(*)::BIGINT AS attempted,
      COUNT(*) FILTER (WHERE d.outcome = 'connected')::BIGINT AS connected,
      COUNT(*) FILTER (WHERE d.outcome = 'not_connected')::BIGINT AS not_connected
    FROM plus_workspace_dispositions AS d
    WHERE d.account_id = p_account_id
      AND d.created_at >= p_from
      AND d.created_at < p_to
      AND d.agent_user_id IS NOT NULL
      AND (p_agent_id IS NULL OR d.agent_user_id = p_agent_id)
      AND EXISTS (
        SELECT 1 FROM profiles AS p
        WHERE p.account_id = p_account_id AND p.user_id = d.agent_user_id
      )
    GROUP BY 1
    ORDER BY 1;
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_plus_reports_buckets(UUID, TIMESTAMPTZ, TIMESTAMPTZ, UUID, TEXT, TEXT) TO authenticated;
