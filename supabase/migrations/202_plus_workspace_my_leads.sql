-- ============================================================
-- 202_plus_workspace_my_leads.sql — My Leads & Category-Based Calling
--
-- Adds Workspace Plus My Leads categories (new / follow_up /
-- not_connected) using Plus state + disposition exclusively.
-- Never reads Workspace sales fields.
--
-- Classification (mutually exclusive, latest state only):
--   new:            no previous Plus disposition, not converted/lost
--   follow_up:      stage in_progress, latest outcome connected,
--                   follow-up scheduled (includes overdue/today/future)
--   not_connected:  stage in_progress, latest outcome not_connected
--                   (includes scheduled retries even if future)
-- Converted / lost are excluded from all three.
--
-- New RPCs:
--   get_plus_my_leads_counts() — totals + callable per category
--   get_plus_my_leads(...)      — server-side search/filter/pagination
--   get_plus_my_leads_count(...) — filtered total for out-of-range pages
--
-- Category queue (distinct name — existing 7-arg get_plus_queue_candidates
-- from migration 201 is left completely untouched):
--   get_plus_category_queue_candidates(..., p_category) — validated
--   category filter applied BEFORE priority ORDER BY + LIMIT.
--   NULL/invalid = empty (fail closed, never falls back to global).
--
-- Authorization mirrors migrations 200/201 exactly:
-- account/role/Plus access from auth.uid(), View All, assignment,
-- saved historical scope (fail closed), account isolation.
-- Malformed settings fail closed. No trust in client-supplied IDs.
--
-- Idempotent: CREATE OR REPLACE + REVOKE/GRANT (safe to re-run).
-- Does NOT modify 194-201. Never apply 198.
-- ============================================================

-- ---------- Shared scope helper (duplicated per function for self-containment) ----------
-- (No new tables. No data writes.)

-- ---------- 1) Category counts: totals + callable ----------
CREATE OR REPLACE FUNCTION get_plus_my_leads_counts()
RETURNS TABLE (
  new_total bigint,
  followup_total bigint,
  not_connected_total bigint,
  new_callable bigint,
  followup_callable bigint,
  not_connected_callable bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_plus boolean;
  v_hist jsonb;
  v_activated timestamptz;
  v_flow_ids uuid[];
  v_since timestamptz;
  v_include_all boolean;
  v_auto_future boolean;
  v_cutoff timestamptz;
  v_restricted boolean;
  v_can_view_all boolean;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RETURN; END IF;
  IF v_role IS NULL OR v_role NOT IN ('owner','admin','agent') THEN RETURN; END IF;
  IF v_role IN ('owner','admin') THEN
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), true) INTO v_plus;
  ELSE
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), false) INTO v_plus;
  END IF;
  IF NOT COALESCE(v_plus, false) THEN RETURN; END IF;

  SELECT s.historical_eligibility, s.activated_at INTO v_hist, v_activated
  FROM plus_workspace_settings s WHERE s.account_id = v_account;
  BEGIN
    IF v_hist IS NOT NULL AND jsonb_typeof(v_hist) <> 'object' THEN RETURN; END IF;
    IF v_hist IS NOT NULL
       AND v_hist ? 'flow_ids'
       AND NOT (jsonb_typeof(v_hist->'flow_ids') IN ('array', 'null')) THEN
      RETURN;
    END IF;
    v_flow_ids := CASE
      WHEN v_hist IS NULL THEN NULL
      WHEN NOT (v_hist ? 'flow_ids') THEN NULL
      WHEN jsonb_typeof(v_hist->'flow_ids') <> 'array' THEN NULL
      ELSE (SELECT array_agg(x::uuid) FROM jsonb_array_elements_text(v_hist->'flow_ids') AS x) END;
    IF v_flow_ids IS NOT NULL AND coalesce(array_length(v_flow_ids, 1), 0) = 0 THEN
      v_flow_ids := NULL;
    END IF;
    v_since := NULLIF(v_hist->>'since', '')::timestamptz;
    v_include_all := COALESCE((v_hist->>'include_all')::boolean, false);
    v_auto_future := COALESCE((v_hist->>'auto_future')::boolean, true);
  EXCEPTION WHEN OTHERS THEN
    RETURN;
  END;
  IF NOT COALESCE(v_auto_future, true)
     AND NOT COALESCE(v_include_all, false)
     AND v_since IS NULL AND v_flow_ids IS NULL THEN
    RETURN;
  END IF;
  IF v_hist IS NOT NULL AND (v_hist ? 'flow_ids')
     AND jsonb_typeof(v_hist->'flow_ids') = 'array'
     AND jsonb_array_length(v_hist->'flow_ids') > 0
     AND v_flow_ids IS NULL THEN
    RETURN;
  END IF;
  IF v_include_all THEN v_cutoff := NULL;
  ELSIF v_since IS NOT NULL THEN v_cutoff := v_since;
  ELSE v_cutoff := COALESCE(v_activated, now());
  END IF;

  IF v_role = 'agent' THEN
    SELECT COALESCE(can_view_all, false) INTO v_can_view_all FROM agent_inbox_permissions WHERE account_id = v_account AND user_id = v_user;
  ELSE
    v_can_view_all := true;
  END IF;
  v_restricted := (v_role = 'agent' AND NOT COALESCE(v_can_view_all, false));

  RETURN QUERY
  WITH cands AS (
    SELECT
      r.id AS crid,
      (s.last_disposition_id IS NOT NULL) AS chas,
      s.stage AS cstg,
      s.last_outcome AS coutcome,
      s.next_followup_at AS cfup,
      (NOT EXISTS (
        SELECT 1 FROM plus_workspace_reservations res
        WHERE res.account_id = v_account AND res.flow_run_id = r.id
          AND res.status = 'active' AND res.expires_at > now() AND res.agent_user_id <> v_user
      )) AS cunblocked
    FROM flow_runs r
    LEFT JOIN plus_workspace_lead_state s ON s.account_id = r.account_id AND s.flow_run_id = r.id
    WHERE r.account_id = v_account
      AND (v_flow_ids IS NULL OR r.flow_id = ANY(v_flow_ids))
      AND (v_cutoff IS NULL OR r.started_at >= v_cutoff)
      AND (NOT v_restricted OR EXISTS (
        SELECT 1 FROM workspace_values wv JOIN workspace_fields wf ON wf.id = wv.field_id
        WHERE wv.flow_run_id = r.id AND wf.account_id = v_account
          AND wf.name ILIKE 'assigned to' AND wv.value_text = v_user::text
      ))
  )
  SELECT
    COUNT(*) FILTER (WHERE NOT COALESCE(c.cstg IN ('converted','lost'), false) AND NOT c.chas),
    COUNT(*) FILTER (WHERE c.chas AND c.cstg = 'in_progress' AND c.coutcome = 'connected' AND c.cfup IS NOT NULL),
    COUNT(*) FILTER (WHERE c.chas AND c.cstg = 'in_progress' AND c.coutcome = 'not_connected'),
    COUNT(*) FILTER (WHERE NOT COALESCE(c.cstg IN ('converted','lost'), false) AND NOT c.chas
      AND (c.cfup IS NULL OR c.cfup <= now() + interval '10 minutes') AND c.cunblocked),
    COUNT(*) FILTER (WHERE c.chas AND c.cstg = 'in_progress' AND c.coutcome = 'connected' AND c.cfup IS NOT NULL
      AND c.cfup <= now() + interval '10 minutes' AND c.cunblocked),
    COUNT(*) FILTER (WHERE c.chas AND c.cstg = 'in_progress' AND c.coutcome = 'not_connected'
      AND c.cfup IS NOT NULL AND c.cfup <= now() + interval '10 minutes' AND c.cunblocked)
  FROM cands c;
END;
$$;
REVOKE ALL ON FUNCTION get_plus_my_leads_counts() FROM PUBLIC;
REVOKE ALL ON FUNCTION get_plus_my_leads_counts() FROM anon;
GRANT EXECUTE ON FUNCTION get_plus_my_leads_counts() TO authenticated;

-- ---------- 2) Paginated lead list: search + campaign + follow-up filter ----------
-- Timezone: Today/Upcoming use the caller's IANA timezone (browser tz,
-- validated API-side, fallback UTC). Timestamps stay UTC; only the
-- calendar-day boundaries are local. The 10-minute calling rule stays UTC.
CREATE OR REPLACE FUNCTION get_plus_my_leads(
  p_category text,
  p_search text DEFAULT NULL,
  p_flow_id uuid DEFAULT NULL,
  p_followup text DEFAULT 'all',
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 50,
  p_timezone text DEFAULT 'UTC'
)
RETURNS TABLE (
  run_id uuid,
  flow_id uuid,
  flow_name text,
  contact_name text,
  contact_phone text,
  started_at timestamptz,
  stage text,
  next_followup_at timestamptz,
  last_outcome text,
  total_count bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_plus boolean;
  v_hist jsonb;
  v_activated timestamptz;
  v_flow_ids uuid[];
  v_since timestamptz;
  v_include_all boolean;
  v_auto_future boolean;
  v_cutoff timestamptz;
  v_restricted boolean;
  v_can_view_all boolean;
  v_search text;
  v_followup text;
  v_page integer;
  v_page_size integer;
  v_offset integer;
  v_tz text;
  v_today_start timestamptz;
  v_tomorrow_start timestamptz;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RETURN; END IF;
  IF v_role IS NULL OR v_role NOT IN ('owner','admin','agent') THEN RETURN; END IF;
  IF v_role IN ('owner','admin') THEN
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), true) INTO v_plus;
  ELSE
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), false) INTO v_plus;
  END IF;
  IF NOT COALESCE(v_plus, false) THEN RETURN; END IF;

  -- Validated category: invalid fails closed (empty).
  IF p_category IS NULL OR p_category NOT IN ('new','follow_up','not_connected') THEN
    RETURN;
  END IF;

  v_followup := COALESCE(NULLIF(btrim(p_followup), ''), 'all');
  IF v_followup NOT IN ('all','overdue','today','upcoming') THEN
    v_followup := 'all';
  END IF;

  v_page := LEAST(GREATEST(COALESCE(p_page, 1), 1), 10000);
  v_page_size := LEAST(GREATEST(COALESCE(p_page_size, 50), 1), 100);
  v_offset := (v_page - 1) * v_page_size;

  v_search := NULLIF(btrim(COALESCE(p_search, '')), '');

  -- Timezone-safe local day boundaries (fallback UTC on invalid zone).
  -- Tomorrow is computed as local midnight in the requested zone BEFORE
  -- converting to timestamptz, so DST spring-forward/fall-back days resolve
  -- to the correct local calendar boundary (not UTC midnight + 24h).
  -- No new settings: caller passes browser IANA tz, validated API-side.
  v_tz := COALESCE(NULLIF(btrim(COALESCE(p_timezone, '')), ''), 'UTC');
  BEGIN
    v_today_start := (date_trunc('day', now() AT TIME ZONE v_tz) AT TIME ZONE v_tz);
    v_tomorrow_start := ((date_trunc('day', now() AT TIME ZONE v_tz) + interval '1 day') AT TIME ZONE v_tz);
  EXCEPTION WHEN OTHERS THEN
    v_tz := 'UTC';
    v_today_start := (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
    v_tomorrow_start := ((date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC');
  END;

  SELECT s.historical_eligibility, s.activated_at INTO v_hist, v_activated
  FROM plus_workspace_settings s WHERE s.account_id = v_account;
  BEGIN
    IF v_hist IS NOT NULL AND jsonb_typeof(v_hist) <> 'object' THEN RETURN; END IF;
    IF v_hist IS NOT NULL
       AND v_hist ? 'flow_ids'
       AND NOT (jsonb_typeof(v_hist->'flow_ids') IN ('array', 'null')) THEN
      RETURN;
    END IF;
    v_flow_ids := CASE
      WHEN v_hist IS NULL THEN NULL
      WHEN NOT (v_hist ? 'flow_ids') THEN NULL
      WHEN jsonb_typeof(v_hist->'flow_ids') <> 'array' THEN NULL
      ELSE (SELECT array_agg(x::uuid) FROM jsonb_array_elements_text(v_hist->'flow_ids') AS x) END;
    IF v_flow_ids IS NOT NULL AND coalesce(array_length(v_flow_ids, 1), 0) = 0 THEN
      v_flow_ids := NULL;
    END IF;
    v_since := NULLIF(v_hist->>'since', '')::timestamptz;
    v_include_all := COALESCE((v_hist->>'include_all')::boolean, false);
    v_auto_future := COALESCE((v_hist->>'auto_future')::boolean, true);
  EXCEPTION WHEN OTHERS THEN
    RETURN;
  END;
  IF NOT COALESCE(v_auto_future, true)
     AND NOT COALESCE(v_include_all, false)
     AND v_since IS NULL AND v_flow_ids IS NULL THEN
    RETURN;
  END IF;
  IF v_hist IS NOT NULL AND (v_hist ? 'flow_ids')
     AND jsonb_typeof(v_hist->'flow_ids') = 'array'
     AND jsonb_array_length(v_hist->'flow_ids') > 0
     AND v_flow_ids IS NULL THEN
    RETURN;
  END IF;
  IF v_include_all THEN v_cutoff := NULL;
  ELSIF v_since IS NOT NULL THEN v_cutoff := v_since;
  ELSE v_cutoff := COALESCE(v_activated, now());
  END IF;

  -- Caller campaign filter narrows only: must belong to account and
  -- intersect saved scope, else match nothing (fail closed, no oracle).
  IF p_flow_id IS NOT NULL THEN
    PERFORM 1 FROM flows f WHERE f.id = p_flow_id AND f.account_id = v_account;
    IF NOT FOUND THEN RETURN; END IF;
    IF v_flow_ids IS NOT NULL AND (p_flow_id = ANY(v_flow_ids)) IS NOT TRUE THEN
      RETURN;
    END IF;
  END IF;

  IF v_role = 'agent' THEN
    SELECT COALESCE(can_view_all, false) INTO v_can_view_all FROM agent_inbox_permissions WHERE account_id = v_account AND user_id = v_user;
  ELSE
    v_can_view_all := true;
  END IF;
  v_restricted := (v_role = 'agent' AND NOT COALESCE(v_can_view_all, false));

  RETURN QUERY
  WITH base AS (
    SELECT
      r.id AS brid,
      r.flow_id AS bfid,
      f.name AS bfname,
      COALESCE(
        NULLIF(btrim(c.name), ''),
        NULLIF(btrim(r.vars->>'full_name'), ''),
        NULLIF(btrim(r.vars->>'name'), '')
      ) AS bcname,
      COALESCE(
        NULLIF(btrim(c.phone), ''),
        NULLIF(btrim(r.vars->>'phone_number'), ''),
        NULLIF(btrim(r.vars->>'phone'), '')
      ) AS bcphone,
      r.started_at AS bstarted,
      s.stage AS bstage,
      s.next_followup_at AS bfollow,
      s.last_outcome AS boutcome,
      (s.last_disposition_id IS NOT NULL) AS bhas
    FROM flow_runs r
    JOIN flows f ON f.id = r.flow_id AND f.account_id = v_account
    LEFT JOIN plus_workspace_lead_state s ON s.account_id = r.account_id AND s.flow_run_id = r.id
    LEFT JOIN contacts c ON c.id = r.contact_id AND c.account_id = v_account
    WHERE r.account_id = v_account
      AND (v_flow_ids IS NULL OR r.flow_id = ANY(v_flow_ids))
      AND (p_flow_id IS NULL OR r.flow_id = p_flow_id)
      AND (v_cutoff IS NULL OR r.started_at >= v_cutoff)
      AND (NOT v_restricted OR EXISTS (
        SELECT 1 FROM workspace_values wv JOIN workspace_fields wf ON wf.id = wv.field_id
        WHERE wv.flow_run_id = r.id AND wf.account_id = v_account
          AND wf.name ILIKE 'assigned to' AND wv.value_text = v_user::text
      ))
      AND (
        (p_category = 'new' AND (s.last_disposition_id IS NULL) AND NOT COALESCE(s.stage IN ('converted','lost'), false))
        OR (p_category = 'follow_up' AND (s.last_disposition_id IS NOT NULL) AND s.stage = 'in_progress' AND s.last_outcome = 'connected' AND s.next_followup_at IS NOT NULL)
        OR (p_category = 'not_connected' AND (s.last_disposition_id IS NOT NULL) AND s.stage = 'in_progress' AND s.last_outcome = 'not_connected')
      )
      AND (
        v_search IS NULL
        OR strpos(lower(COALESCE(c.name, '')), lower(v_search)) > 0
        OR strpos(lower(COALESCE(c.phone, '')), lower(v_search)) > 0
        OR strpos(lower(COALESCE(r.vars->>'full_name', '')), lower(v_search)) > 0
        OR strpos(lower(COALESCE(r.vars->>'phone_number', '')), lower(v_search)) > 0
        OR strpos(lower(COALESCE(r.vars->>'name', '')), lower(v_search)) > 0
        OR strpos(lower(COALESCE(r.vars->>'phone', '')), lower(v_search)) > 0
      )
      AND (
        p_category = 'new'
        OR v_followup = 'all'
        OR (v_followup = 'overdue' AND s.next_followup_at IS NOT NULL AND s.next_followup_at < now())
        OR (v_followup = 'today' AND s.next_followup_at IS NOT NULL AND s.next_followup_at >= now() AND s.next_followup_at < v_tomorrow_start)
        OR (v_followup = 'upcoming' AND s.next_followup_at IS NOT NULL AND s.next_followup_at >= v_tomorrow_start)
      )
  )
  SELECT
    b.brid,
    b.bfid,
    b.bfname,
    b.bcname,
    b.bcphone,
    b.bstarted,
    b.bstage,
    b.bfollow,
    b.boutcome,
    COUNT(*) OVER()::bigint
  FROM base b
  ORDER BY
    CASE WHEN p_category = 'new' THEN b.bstarted ELSE b.bfollow END ASC NULLS LAST,
    b.bstarted ASC,
    b.brid ASC
  LIMIT v_page_size OFFSET v_offset;
END;
$$;
REVOKE ALL ON FUNCTION get_plus_my_leads(text, text, uuid, text, integer, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_plus_my_leads(text, text, uuid, text, integer, integer, text) FROM anon;
GRANT EXECUTE ON FUNCTION get_plus_my_leads(text, text, uuid, text, integer, integer, text) TO authenticated;

-- ---------- 2b) Filtered total (for out-of-range pages) ----------
-- Same filters as get_plus_my_leads, returns the matching total even when
-- the requested page OFFSET yields zero rows. The list RPC's
-- COUNT(*) OVER() is empty on out-of-range pages, which would otherwise
-- make the UI display a zero total while earlier pages still hold records.
CREATE OR REPLACE FUNCTION get_plus_my_leads_count(
  p_category text,
  p_search text DEFAULT NULL,
  p_flow_id uuid DEFAULT NULL,
  p_followup text DEFAULT 'all',
  p_timezone text DEFAULT 'UTC'
)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_plus boolean;
  v_hist jsonb;
  v_activated timestamptz;
  v_flow_ids uuid[];
  v_since timestamptz;
  v_include_all boolean;
  v_auto_future boolean;
  v_cutoff timestamptz;
  v_restricted boolean;
  v_can_view_all boolean;
  v_search text;
  v_followup text;
  v_tz text;
  v_today_start timestamptz;
  v_tomorrow_start timestamptz;
  v_total bigint;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN 0; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RETURN 0; END IF;
  IF v_role IS NULL OR v_role NOT IN ('owner','admin','agent') THEN RETURN 0; END IF;
  IF v_role IN ('owner','admin') THEN
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), true) INTO v_plus;
  ELSE
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), false) INTO v_plus;
  END IF;
  IF NOT COALESCE(v_plus, false) THEN RETURN 0; END IF;
  IF p_category IS NULL OR p_category NOT IN ('new','follow_up','not_connected') THEN RETURN 0; END IF;
  v_followup := COALESCE(NULLIF(btrim(p_followup), ''), 'all');
  IF v_followup NOT IN ('all','overdue','today','upcoming') THEN v_followup := 'all'; END IF;
  v_search := NULLIF(btrim(COALESCE(p_search, '')), '');
  v_tz := COALESCE(NULLIF(btrim(COALESCE(p_timezone, '')), ''), 'UTC');
  BEGIN
    v_today_start := (date_trunc('day', now() AT TIME ZONE v_tz) AT TIME ZONE v_tz);
    v_tomorrow_start := ((date_trunc('day', now() AT TIME ZONE v_tz) + interval '1 day') AT TIME ZONE v_tz);
  EXCEPTION WHEN OTHERS THEN
    v_tz := 'UTC';
    v_today_start := (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
    v_tomorrow_start := ((date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC');
  END;
  SELECT s.historical_eligibility, s.activated_at INTO v_hist, v_activated
  FROM plus_workspace_settings s WHERE s.account_id = v_account;
  BEGIN
    IF v_hist IS NOT NULL AND jsonb_typeof(v_hist) <> 'object' THEN RETURN 0; END IF;
    IF v_hist IS NOT NULL AND v_hist ? 'flow_ids'
       AND NOT (jsonb_typeof(v_hist->'flow_ids') IN ('array', 'null')) THEN RETURN 0; END IF;
    v_flow_ids := CASE
      WHEN v_hist IS NULL THEN NULL
      WHEN NOT (v_hist ? 'flow_ids') THEN NULL
      WHEN jsonb_typeof(v_hist->'flow_ids') <> 'array' THEN NULL
      ELSE (SELECT array_agg(x::uuid) FROM jsonb_array_elements_text(v_hist->'flow_ids') AS x) END;
    IF v_flow_ids IS NOT NULL AND coalesce(array_length(v_flow_ids, 1), 0) = 0 THEN v_flow_ids := NULL; END IF;
    v_since := NULLIF(v_hist->>'since', '')::timestamptz;
    v_include_all := COALESCE((v_hist->>'include_all')::boolean, false);
    v_auto_future := COALESCE((v_hist->>'auto_future')::boolean, true);
  EXCEPTION WHEN OTHERS THEN RETURN 0; END;
  IF NOT COALESCE(v_auto_future, true) AND NOT COALESCE(v_include_all, false)
     AND v_since IS NULL AND v_flow_ids IS NULL THEN RETURN 0; END IF;
  IF v_hist IS NOT NULL AND (v_hist ? 'flow_ids')
     AND jsonb_typeof(v_hist->'flow_ids') = 'array'
     AND jsonb_array_length(v_hist->'flow_ids') > 0
     AND v_flow_ids IS NULL THEN RETURN 0; END IF;
  IF v_include_all THEN v_cutoff := NULL;
  ELSIF v_since IS NOT NULL THEN v_cutoff := v_since;
  ELSE v_cutoff := COALESCE(v_activated, now()); END IF;
  IF p_flow_id IS NOT NULL THEN
    PERFORM 1 FROM flows f WHERE f.id = p_flow_id AND f.account_id = v_account;
    IF NOT FOUND THEN RETURN 0; END IF;
    IF v_flow_ids IS NOT NULL AND (p_flow_id = ANY(v_flow_ids)) IS NOT TRUE THEN RETURN 0; END IF;
  END IF;
  IF v_role = 'agent' THEN
    SELECT COALESCE(can_view_all, false) INTO v_can_view_all FROM agent_inbox_permissions WHERE account_id = v_account AND user_id = v_user;
  ELSE v_can_view_all := true; END IF;
  v_restricted := (v_role = 'agent' AND NOT COALESCE(v_can_view_all, false));
  SELECT COUNT(*) INTO v_total
  FROM flow_runs r
  JOIN flows f ON f.id = r.flow_id AND f.account_id = v_account
  LEFT JOIN plus_workspace_lead_state s ON s.account_id = r.account_id AND s.flow_run_id = r.id
  LEFT JOIN contacts c ON c.id = r.contact_id AND c.account_id = v_account
  WHERE r.account_id = v_account
    AND (v_flow_ids IS NULL OR r.flow_id = ANY(v_flow_ids))
    AND (p_flow_id IS NULL OR r.flow_id = p_flow_id)
    AND (v_cutoff IS NULL OR r.started_at >= v_cutoff)
    AND (NOT v_restricted OR EXISTS (
      SELECT 1 FROM workspace_values wv JOIN workspace_fields wf ON wf.id = wv.field_id
      WHERE wv.flow_run_id = r.id AND wf.account_id = v_account
        AND wf.name ILIKE 'assigned to' AND wv.value_text = v_user::text
    ))
    AND (
      (p_category = 'new' AND (s.last_disposition_id IS NULL) AND NOT COALESCE(s.stage IN ('converted','lost'), false))
      OR (p_category = 'follow_up' AND (s.last_disposition_id IS NOT NULL) AND s.stage = 'in_progress' AND s.last_outcome = 'connected' AND s.next_followup_at IS NOT NULL)
      OR (p_category = 'not_connected' AND (s.last_disposition_id IS NOT NULL) AND s.stage = 'in_progress' AND s.last_outcome = 'not_connected')
    )
    AND (
      v_search IS NULL
      OR strpos(lower(COALESCE(c.name, '')), lower(v_search)) > 0
      OR strpos(lower(COALESCE(c.phone, '')), lower(v_search)) > 0
      OR strpos(lower(COALESCE(r.vars->>'full_name', '')), lower(v_search)) > 0
      OR strpos(lower(COALESCE(r.vars->>'phone_number', '')), lower(v_search)) > 0
      OR strpos(lower(COALESCE(r.vars->>'name', '')), lower(v_search)) > 0
      OR strpos(lower(COALESCE(r.vars->>'phone', '')), lower(v_search)) > 0
    )
    AND (
      p_category = 'new'
      OR v_followup = 'all'
      OR (v_followup = 'overdue' AND s.next_followup_at IS NOT NULL AND s.next_followup_at < now())
      OR (v_followup = 'today' AND s.next_followup_at IS NOT NULL AND s.next_followup_at >= now() AND s.next_followup_at < v_tomorrow_start)
      OR (v_followup = 'upcoming' AND s.next_followup_at IS NOT NULL AND s.next_followup_at >= v_tomorrow_start)
    );
  RETURN COALESCE(v_total, 0);
END;
$$;
REVOKE ALL ON FUNCTION get_plus_my_leads_count(text, text, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_plus_my_leads_count(text, text, uuid, text, text) FROM anon;
GRANT EXECUTE ON FUNCTION get_plus_my_leads_count(text, text, uuid, text, text) TO authenticated;

-- ---------- 3) Category queue (distinct name — 201 function untouched) ----------
-- Never touches get_plus_queue_candidates(). Category calling uses this
-- separate RPC; global + My Campaigns keep using the 201 function.
-- NULL/invalid category fails closed (empty, never falls back to global).
CREATE OR REPLACE FUNCTION get_plus_category_queue_candidates(
  p_flow_ids uuid[] DEFAULT NULL,
  p_since timestamptz DEFAULT NULL,
  p_include_all boolean DEFAULT false,
  p_activated_at timestamptz DEFAULT now(),
  p_restricted boolean DEFAULT false,
  p_priority text[] DEFAULT ARRAY['overdue','due','new','retry'],
  p_limit integer DEFAULT 100,
  p_category text DEFAULT NULL
)
RETURNS TABLE (
  run_id uuid,
  flow_id uuid,
  started_at timestamptz,
  stage text,
  next_followup_at timestamptz,
  has_disposition boolean,
  last_outcome text
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_plus boolean;
  v_hist jsonb;
  v_saved_activated timestamptz;
  v_saved_flow_ids uuid[];
  v_saved_since timestamptz;
  v_saved_all boolean;
  v_saved_auto boolean;
  v_saved_cutoff timestamptz;
  v_caller_cutoff timestamptz;
  v_cutoff timestamptz;
  v_eff_flow_ids uuid[];
  v_can_view_all boolean;
  v_derived_restricted boolean;
  v_eff_restricted boolean;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RETURN; END IF;
  IF v_role IS NULL OR v_role NOT IN ('owner','admin','agent') THEN RETURN; END IF;
  IF v_role IN ('owner','admin') THEN
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), true) INTO v_plus;
  ELSE
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), false) INTO v_plus;
  END IF;
  IF NOT COALESCE(v_plus, false) THEN RETURN; END IF;

  -- Validated category: required, NULL/invalid fails closed (empty).
  -- Unlike the global queue (NULL = all), this RPC never falls back —
  -- a missing category returns nothing so category exhaustion can never
  -- silently switch to the global queue.
  IF p_category IS NULL OR p_category NOT IN ('new','follow_up','not_connected') THEN
    RETURN;
  END IF;

  SELECT s.historical_eligibility, s.activated_at INTO v_hist, v_saved_activated
  FROM plus_workspace_settings s WHERE s.account_id = v_account;
  BEGIN
    IF v_hist IS NOT NULL AND jsonb_typeof(v_hist) <> 'object' THEN
      RETURN;
    END IF;
    IF v_hist IS NOT NULL
       AND v_hist ? 'flow_ids'
       AND NOT (jsonb_typeof(v_hist->'flow_ids') IN ('array', 'null')) THEN
      RETURN;
    END IF;
    v_saved_flow_ids := CASE
      WHEN v_hist IS NULL THEN NULL
      WHEN NOT (v_hist ? 'flow_ids') THEN NULL
      WHEN jsonb_typeof(v_hist->'flow_ids') <> 'array' THEN NULL
      ELSE (SELECT array_agg(x::uuid) FROM jsonb_array_elements_text(v_hist->'flow_ids') AS x) END;
    IF v_saved_flow_ids IS NOT NULL AND coalesce(array_length(v_saved_flow_ids, 1), 0) = 0 THEN
      v_saved_flow_ids := NULL;
    END IF;
    v_saved_since := NULLIF(v_hist->>'since', '')::timestamptz;
    v_saved_all := COALESCE((v_hist->>'include_all')::boolean, false);
    v_saved_auto := COALESCE((v_hist->>'auto_future')::boolean, true);
  EXCEPTION WHEN OTHERS THEN
    RETURN;
  END;
  IF NOT COALESCE(v_saved_auto, true)
     AND NOT COALESCE(v_saved_all, false)
     AND v_saved_since IS NULL AND v_saved_flow_ids IS NULL THEN
    RETURN;
  END IF;
  IF v_hist IS NOT NULL AND (v_hist ? 'flow_ids')
     AND jsonb_typeof(v_hist->'flow_ids') = 'array'
     AND jsonb_array_length(v_hist->'flow_ids') > 0
     AND v_saved_flow_ids IS NULL THEN
    RETURN;
  END IF;

  v_caller_cutoff := CASE
    WHEN COALESCE(p_include_all, false) THEN NULL
    WHEN p_since IS NOT NULL THEN p_since
    ELSE p_activated_at END;
  v_saved_cutoff := CASE
    WHEN v_saved_all THEN NULL
    WHEN v_saved_since IS NOT NULL THEN v_saved_since
    ELSE COALESCE(v_saved_activated, now()) END;

  IF v_saved_all THEN
    v_cutoff := v_caller_cutoff;
  ELSIF v_caller_cutoff IS NULL THEN
    v_cutoff := v_saved_cutoff;
  ELSIF v_saved_cutoff IS NULL THEN
    v_cutoff := v_caller_cutoff;
  ELSE
    v_cutoff := GREATEST(v_saved_cutoff, v_caller_cutoff);
  END IF;

  IF v_saved_flow_ids IS NOT NULL THEN
    IF p_flow_ids IS NULL THEN
      v_eff_flow_ids := v_saved_flow_ids;
    ELSE
      SELECT COALESCE(array_agg(x), '{}') INTO v_eff_flow_ids
      FROM unnest(p_flow_ids) AS x WHERE x = ANY(v_saved_flow_ids);
    END IF;
  ELSE
    v_eff_flow_ids := p_flow_ids;
  END IF;

  IF v_role = 'agent' THEN
    SELECT COALESCE(can_view_all, false) INTO v_can_view_all FROM agent_inbox_permissions WHERE account_id = v_account AND user_id = v_user;
    v_derived_restricted := NOT COALESCE(v_can_view_all, false);
  ELSE
    v_derived_restricted := false;
  END IF;
  v_eff_restricted := v_derived_restricted OR COALESCE(p_restricted, false);

  RETURN QUERY
  WITH cands AS (
    SELECT r.id AS rid, r.flow_id AS fid, r.started_at AS s_started,
           s.stage AS s_stage, s.next_followup_at AS s_follow,
           (s.last_disposition_id IS NOT NULL) AS s_has,
           s.last_outcome AS s_outcome
    FROM flow_runs r
    LEFT JOIN plus_workspace_lead_state s ON s.account_id = r.account_id AND s.flow_run_id = r.id
    WHERE r.account_id = v_account
      AND (v_eff_flow_ids IS NULL OR r.flow_id = ANY(v_eff_flow_ids))
      AND (v_cutoff IS NULL OR r.started_at >= v_cutoff)
      AND (s.stage IS NULL OR s.stage NOT IN ('converted','lost'))
      AND (s.next_followup_at IS NULL OR s.next_followup_at <= now() + interval '10 minutes')
      AND NOT EXISTS (
        SELECT 1 FROM plus_workspace_reservations res
        WHERE res.account_id = v_account AND res.flow_run_id = r.id
          AND res.status = 'active' AND res.expires_at > now() AND res.agent_user_id <> v_user
      )
      AND (NOT v_eff_restricted OR EXISTS (
        SELECT 1 FROM workspace_values wv JOIN workspace_fields wf ON wf.id = wv.field_id
        WHERE wv.flow_run_id = r.id AND wf.account_id = v_account
          AND wf.name ILIKE 'assigned to' AND wv.value_text = v_user::text
      ))
      AND (
        (p_category = 'new' AND (s.last_disposition_id IS NULL))
        OR (p_category = 'follow_up' AND (s.last_disposition_id IS NOT NULL) AND s.stage = 'in_progress' AND s.last_outcome = 'connected' AND s.next_followup_at IS NOT NULL)
        OR (p_category = 'not_connected' AND (s.last_disposition_id IS NOT NULL) AND s.stage = 'in_progress' AND s.last_outcome = 'not_connected')
      )
  ),
  ranked AS (
    SELECT *,
      CASE
        WHEN s_stage IN ('converted','lost') THEN 'closed'
        WHEN NOT s_has AND (s_follow IS NULL OR s_follow <= now() + interval '10 minutes') THEN 'new'
        WHEN s_follow IS NOT NULL AND s_follow < now() THEN 'overdue'
        WHEN s_follow IS NOT NULL AND s_follow >= now() AND s_follow <= now() + interval '10 minutes' THEN 'due'
        WHEN s_outcome = 'not_connected' AND s_follow IS NOT NULL AND s_follow <= now() + interval '10 minutes' THEN 'retry'
        WHEN s_follow IS NOT NULL AND s_follow <= now() + interval '10 minutes' THEN 'due'
        WHEN NOT s_has THEN 'new'
        ELSE NULL
      END AS cat
    FROM cands
  )
  SELECT rid, fid, s_started, s_stage, s_follow, s_has, s_outcome
  FROM ranked
  WHERE cat IS NOT NULL AND cat <> 'closed'
  ORDER BY
    COALESCE(array_position(p_priority, cat), 99),
    CASE WHEN cat = 'new' THEN s_started ELSE s_follow END ASC NULLS LAST,
    rid
  LIMIT LEAST(GREATEST(COALESCE(p_limit,100),1),200);
END;
$$;
REVOKE ALL ON FUNCTION get_plus_category_queue_candidates(uuid[], timestamptz, boolean, timestamptz, boolean, text[], integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_plus_category_queue_candidates(uuid[], timestamptz, boolean, timestamptz, boolean, text[], integer, text) FROM anon;
GRANT EXECUTE ON FUNCTION get_plus_category_queue_candidates(uuid[], timestamptz, boolean, timestamptz, boolean, text[], integer, text) TO authenticated;
