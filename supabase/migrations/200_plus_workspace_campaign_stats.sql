-- ============================================================
-- 200_plus_workspace_campaign_stats.sql — My Campaigns statistics
--
-- Per-campaign Plus Workspace lead counts computed server-side in a
-- single aggregate query (no lead rows leave the database).
--
-- Classification priority (every lead belongs to exactly one bucket):
--   1. Closed      — stage is Converted or Lost (regardless of
--                    disposition presence; stage is authoritative).
--   2. In Progress — not Closed and has a recorded disposition
--                    (includes pending follow-ups and Not Connected
--                    leads that remain In Progress).
--   3. Open        — not Closed and has no recorded disposition.
-- Invariant: total = open + in_progress + closed. Each lead is counted
-- exactly once (identity is flow_run_id); multi-disposition leads are
-- not duplicated because classification reads only the LATEST state
-- (plus_workspace_lead_state), never the disposition history.
--
-- "Callable" (for disabling a campaign's Start Calling button) mirrors
-- the calling queue's eligibility AND categorization exactly:
-- not closed, follow-up absent-or-due (10-minute early window), and no
-- blocking active reservation by another agent — with one queue rule
-- reproduced faithfully: a processed lead with NO follow-up scheduled
-- is counted but NOT callable (the queue drops it in ranking).
-- Closed leads are therefore never callable, and future follow-ups
-- outside the window are counted in statistics but not as callable.
--
-- Malformed historical settings fail CLOSED: any unparseable
-- flow_ids/since/include_all/auto_future value returns an empty set
-- instead of raising — and never silently widens visibility.
--
-- Authorization is fully server-derived from auth.uid() (never from
-- arguments): account/role/Plus access, View All permission, assignment
-- visibility, and the account's saved historical scope. Campaigns with
-- zero eligible leads are not listed, so restricted agents never learn
-- about unassigned campaigns.
--
-- IMPORTANT: unqualified column references are banned in this function
-- (see migration 199 — an OUT-param/column name clash raised 42702
-- and silently emptied the Plus Workspace queue). Every column is
-- table-aliased; ORDER BY uses ordinals so no output name can collide
-- with a variable. RETURN QUERY maps columns to OUT parameters
-- positionally: (flow_id, flow_name, total, open, in_progress, closed,
-- callable). The app reads them by name over PostgREST.
--
-- Idempotent: CREATE OR REPLACE. No writes, no DDL besides the
-- function itself. Safe to re-run.
-- ============================================================

CREATE OR REPLACE FUNCTION get_plus_campaign_stats()
RETURNS TABLE (
  flow_id uuid,
  flow_name text,
  total_count bigint,
  open_count bigint,
  in_progress_count bigint,
  closed_count bigint,
  callable_count bigint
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
  -- Explicit role gate (consistent with queue/claim/submit/renew): only
  -- calling roles proceed; viewers and unknown roles get nothing.
  IF v_role IS NULL OR v_role NOT IN ('owner','admin','agent') THEN RETURN; END IF;
  IF v_role IN ('owner','admin') THEN
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), true) INTO v_plus;
  ELSE
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), false) INTO v_plus;
  END IF;
  IF NOT COALESCE(v_plus, false) THEN RETURN; END IF;

  -- Same historical scope as the calling queue (mirror the app defaults
  -- when no settings row exists: cutoff of now() excludes old leads).
  SELECT s.historical_eligibility, s.activated_at INTO v_hist, v_activated
  FROM plus_workspace_settings s WHERE s.account_id = v_account;
  -- Malformed saved settings must fail CLOSED (empty result), never
  -- widen visibility and never raise into a 500. Only the parsing is
  -- guarded; nothing else in this function can raise.
  BEGIN
    -- The settings value itself must be an object; a scalar/array blob
    -- is corrupt: fail closed rather than widening scope.
    IF v_hist IS NOT NULL AND jsonb_typeof(v_hist) <> 'object' THEN
      RETURN;
    END IF;
    -- A present-but-non-array flow_ids is malformed: reject it outright
    -- (fail closed) instead of treating it as "unrestricted". Absent
    -- key and JSON null are the legitimate defaults (as written by the
    -- app and the 194 default row) and stay unrestricted.
    IF v_hist IS NOT NULL
       AND v_hist ? 'flow_ids'
       AND NOT (jsonb_typeof(v_hist->'flow_ids') IN ('array', 'null')) THEN
      RETURN;
    END IF;
    -- Empty array means "no restriction", exactly like the app treats it.
    -- Only JSON null can reach the non-array branch above (guarded).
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
    -- Unparseable settings (bad UUID, bad timestamp, bad boolean):
    -- expose nothing rather than widen scope or error.
    RETURN;
  END;
  IF NOT COALESCE(v_auto_future, true)
     AND NOT COALESCE(v_include_all, false)
     AND v_since IS NULL AND v_flow_ids IS NULL THEN
    -- Same explicit empty scope as the calling queue: nothing is eligible.
    RETURN;
  END IF;
  -- An array of only NULLs (e.g. [null]) parses to SQL NULL via
  -- array_agg; without this guard it would widen to "unrestricted".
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

  -- Server-side visibility (never trusts a caller-supplied flag).
  IF v_role = 'agent' THEN
    SELECT COALESCE(can_view_all, false) INTO v_can_view_all FROM agent_inbox_permissions WHERE account_id = v_account AND user_id = v_user;
  ELSE
    v_can_view_all := true;
  END IF;
  v_restricted := (v_role = 'agent' AND NOT COALESCE(v_can_view_all, false));

  RETURN QUERY
  WITH cands AS (
    SELECT r.flow_id AS cfid,
           (s.last_disposition_id IS NOT NULL) AS chas,
           s.stage AS cstg,
           s.next_followup_at AS cfup,
           r.id AS crid,
            -- Matches the queue's callable predicate exactly.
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
  SELECT f.id, f.name,
    COUNT(*),
    -- Priority classification: Closed first, then In Progress
    -- (not closed + has disposition), then Open (not closed + none).
    -- Mutually exclusive and exhaustive by construction.
    -- NULL-safe: `x IN (...)` is NULL (not false) when x is NULL, so a
    -- bare NOT would drop new leads (no state row) from Open. COALESCE
    -- maps that NULL to false: a NULL stage is never Closed.
    COUNT(*) FILTER (WHERE NOT COALESCE(c.cstg IN ('converted', 'lost'), false) AND NOT c.chas),
    COUNT(*) FILTER (WHERE NOT COALESCE(c.cstg IN ('converted', 'lost'), false) AND c.chas),
    COUNT(*) FILTER (WHERE COALESCE(c.cstg IN ('converted', 'lost'), false)),
    -- Callable mirrors the queue's eligibility + ranking exactly: new
    -- leads need no follow-up; processed leads need a due follow-up
    -- (10-minute early window). Processed leads with NO follow-up are
    -- counted above but never callable — the queue drops them in rank.
    COUNT(*) FILTER (WHERE (c.cstg IS NULL OR c.cstg NOT IN ('converted', 'lost'))
      AND (
        (NOT c.chas AND (c.cfup IS NULL OR c.cfup <= now() + interval '10 minutes'))
        OR (c.chas AND c.cfup IS NOT NULL AND c.cfup <= now() + interval '10 minutes')
      )
      AND c.cunblocked)
  FROM cands c JOIN flows f ON f.id = c.cfid AND f.account_id = v_account
  GROUP BY f.id, f.name
  ORDER BY 3 DESC, 2, 1;
END;
$$;

REVOKE ALL ON FUNCTION get_plus_campaign_stats() FROM PUBLIC;
-- Explicit: REVOKE FROM PUBLIC alone does not remove explicit grants
-- previously given to anon. No anon grant exists in any migration, but
-- revoke explicitly so effective privileges are verifiable.
REVOKE ALL ON FUNCTION get_plus_campaign_stats() FROM anon;
GRANT EXECUTE ON FUNCTION get_plus_campaign_stats() TO authenticated;
