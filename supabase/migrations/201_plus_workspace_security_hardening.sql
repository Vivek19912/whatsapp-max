-- ============================================================
-- 201_plus_workspace_security_hardening.sql — My Campaigns follow-up
--
-- Closes the findings from the My Campaigns pre-deployment review.
-- Idempotent: CREATE OR REPLACE + REVOKE (safe to re-run). No data
-- writes outside the functions' own runtime logic (unchanged paths).
--
-- 1) get_plus_queue_candidates() (same 7-arg signature, same RETURNS,
--    same priority ordering, same LIMIT): the caller-supplied
--    p_restricted / p_flow_ids / p_since / p_include_all /
--    p_activated_at parameters may now only NARROW the account's saved
--    authorized scope, never expand it.
--    - Effective restriction is derived server-side from auth.uid(),
--      account membership, account role, Plus Workspace feature access
--      and the actual View All grant; the caller's p_restricted is
--      OR-ed in (may narrow, never widen).
--    - Effective campaign list is the INTERSECTION of the caller's
--      p_flow_ids with the account's saved historical flow_ids. An
--      empty intersection matches nothing (fail closed).
--    - Effective cutoff is the LATEST (most restrictive) of the saved
--      cutoff and the caller cutoff; a caller include_all=true is
--      honoured only when the saved scope is itself unrestricted.
--    - Malformed saved settings return an empty set (fail closed). A
--      present-but-non-array flow_ids is rejected outright instead of
--      being widened to "unrestricted" (absent key and JSON null stay
--      the legitimate defaults).
--    Legitimate application calls pass the saved scope straight
--    through, so results are unchanged for honest callers.
-- 2) claim_plus_lead(): identical to migration 199 (ambiguity fix and
--    all qualified column references preserved — no 42702), with two
--    narrowly-scoped strengthenings:
--    (a) the expired-reservation sweep is restricted to the caller's
--        account (previously cross-account);
--    (b) independent lead authorization: explicit role gate (only
--        owner/admin/agent; viewers and unknown roles get 42501),
--        Plus feature access per role, closed-stage refusal, saved
--        campaign-scope + historical-cutoff verification, and
--        follow-up eligibility (10-minute early window) — direct RPC
--        calls can no longer reserve closed, out-of-scope or
--        not-yet-eligible leads (P0002, same as before: no oracle).
--    Signature, returns, TTL, ownership and concurrency protection
--    unchanged. Existing grants re-asserted.
-- 3) claim_plus_workspace_reservation() (obsolete 194 legacy, zero
--    application callers): execution revoked from PUBLIC, anon and
--    authenticated. NOT granted back, NOT dropped (function retained
--    for forensics). service_role untouched.
-- 4) Grants re-asserted (unchanged effective privileges) for the legacy
--    function scope and plus_can_read_lead(): REVOKE FROM PUBLIC alone
--    does not remove explicit grants previously given to anon, so anon
--    is revoked explicitly on every function (no anon grant exists in
--    any migration; explicit revokes make the effective posture
--    verifiable). plus_can_read_lead() keeps authenticated EXECUTE
--    (required by the RLS policies on lead_state,
--    dispositions and followups).
-- 5) submit_plus_disposition() and renew_plus_reservation() (same
--    signatures, same validation/writes/boolean contract): membership,
--    role, Plus access and restricted-agent assignment are re-verified
--    on EVERY call, so revoked permissions stop the very next call —
--    the old submit reservation-fallback (assignment bypass via a live
--    reservation) is removed, and renewal is scoped to the caller's
--    own live reservation in the caller's account.
--
-- Migration 198 must NEVER be applied: it would re-grant the legacy
-- function revoked in section 3. This project applies migrations
-- manually (several migrations carry "do NOT db push" notes) — apply
-- 199, then 200, then this file, in that order, and never 198.
-- Does NOT require or modify migrations 194–197.
-- ============================================================

-- ---------- 1) Queue candidates: server-derived authorization ----------
CREATE OR REPLACE FUNCTION get_plus_queue_candidates(
  p_flow_ids uuid[] DEFAULT NULL,
  p_since timestamptz DEFAULT NULL,
  p_include_all boolean DEFAULT false,
  p_activated_at timestamptz DEFAULT now(),
  p_restricted boolean DEFAULT false,
  p_priority text[] DEFAULT ARRAY['overdue','due','new','retry'],
  p_limit integer DEFAULT 100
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
  -- Explicit role gate (consistent with claim/submit/renew): only
  -- calling roles proceed; viewers and unknown roles get nothing.
  IF v_role IS NULL OR v_role NOT IN ('owner','admin','agent') THEN RETURN; END IF;
  IF v_role IN ('owner','admin') THEN
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), true) INTO v_plus;
  ELSE
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), false) INTO v_plus;
  END IF;
  IF NOT COALESCE(v_plus, false) THEN RETURN; END IF;

  -- The account's saved authorized scope is loaded server-side and the
  -- caller parameters are intersected against it (narrow-only).
  SELECT s.historical_eligibility, s.activated_at INTO v_hist, v_saved_activated
  FROM plus_workspace_settings s WHERE s.account_id = v_account;
  BEGIN
    -- The settings value itself must be an object; a scalar/array blob
    -- is corrupt: fail closed rather than widening scope.
    IF v_hist IS NOT NULL AND jsonb_typeof(v_hist) <> 'object' THEN
      RETURN;
    END IF;
    -- A present-but-non-array flow_ids is malformed: reject it outright
    -- (fail closed) instead of treating it as "unrestricted". Absent
    -- key and JSON null are the legitimate defaults and stay
    -- unrestricted.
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
    -- Malformed saved settings: fail closed, expose nothing.
    RETURN;
  END;
  IF NOT COALESCE(v_saved_auto, true)
     AND NOT COALESCE(v_saved_all, false)
     AND v_saved_since IS NULL AND v_saved_flow_ids IS NULL THEN
    RETURN;
  END IF;
  -- An array of only NULLs (e.g. [null]) parses to SQL NULL via
  -- array_agg; without this guard it would widen to "unrestricted".
  IF v_hist IS NOT NULL AND (v_hist ? 'flow_ids')
     AND jsonb_typeof(v_hist->'flow_ids') = 'array'
     AND jsonb_array_length(v_hist->'flow_ids') > 0
     AND v_saved_flow_ids IS NULL THEN
    RETURN;
  END IF;

  -- Caller intent (type-safe at the call boundary: uuid[]/timestamptz).
  v_caller_cutoff := CASE
    WHEN COALESCE(p_include_all, false) THEN NULL
    WHEN p_since IS NOT NULL THEN p_since
    ELSE p_activated_at END;
  v_saved_cutoff := CASE
    WHEN v_saved_all THEN NULL
    WHEN v_saved_since IS NOT NULL THEN v_saved_since
    ELSE COALESCE(v_saved_activated, now()) END;

  -- Effective cutoff: never older (wider) than the saved scope.
  IF v_saved_all THEN
    v_cutoff := v_caller_cutoff;
  ELSIF v_caller_cutoff IS NULL THEN
    v_cutoff := v_saved_cutoff;
  ELSIF v_saved_cutoff IS NULL THEN
    v_cutoff := v_caller_cutoff;
  ELSE
    v_cutoff := GREATEST(v_saved_cutoff, v_caller_cutoff);
  END IF;

  -- Effective campaign list: intersection with the saved scope.
  -- COALESCE to '{}': an empty intersection must match NOTHING
  -- (array_agg over zero rows yields NULL, which would wrongly mean
  -- "unrestricted" below).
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

  -- Effective restriction: derived server-side; the caller flag may
  -- narrow (restricted agents stay restricted) but never widen.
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
REVOKE ALL ON FUNCTION get_plus_queue_candidates(uuid[], timestamptz, boolean, timestamptz, boolean, text[], integer) FROM PUBLIC;
-- Explicit: REVOKE FROM PUBLIC does not remove explicit grants previously
-- given to anon (none exist in any migration; revoke explicitly so the
-- effective privileges are verifiable, not merely implied).
REVOKE ALL ON FUNCTION get_plus_queue_candidates(uuid[], timestamptz, boolean, timestamptz, boolean, text[], integer) FROM anon;
GRANT EXECUTE ON FUNCTION get_plus_queue_candidates(uuid[], timestamptz, boolean, timestamptz, boolean, text[], integer) TO authenticated;

-- ---------- 2) Claim: account-scoped expiry sweep (199 body + predicate) ----------
-- Identical to migration 199 in every qualified reference, signature,
-- return structure, TTL clamp, ownership and concurrency protection.
-- ONLY change: the stale-reservation UPDATE is restricted to the
-- caller's account (plus_workspace_reservations.account_id qualified,
-- so no 42702: account_id is not an OUT parameter).
CREATE OR REPLACE FUNCTION claim_plus_lead(
  p_flow_run_id uuid,
  p_ttl_seconds integer DEFAULT 600
)
RETURNS TABLE (reservation_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_plus boolean;
  v_run_account uuid;
  v_run_flow uuid;
  v_run_started timestamptz;
  v_hist jsonb;
  v_saved_activated timestamptz;
  v_saved_flow_ids uuid[];
  v_saved_since timestamptz;
  v_saved_all boolean;
  v_saved_auto boolean;
  v_saved_cutoff timestamptz;
  v_stage text;
  v_followup timestamptz;
  v_has boolean;
  v_res uuid;
  v_exp timestamptz;
  v_can_view_all boolean;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501'; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RAISE EXCEPTION 'no account' USING ERRCODE = '42501'; END IF;
  -- (b1) Explicit role gate: only calling roles may reserve. Viewers and
  -- any other/unknown role are rejected outright.
  IF v_role IS NULL OR v_role NOT IN ('owner','admin','agent') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  -- (b2) Plus Workspace feature access per role (mirrors the queue):
  -- owner/admin default-allow, agents require an explicit grant.
  IF v_role IN ('owner','admin') THEN
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), true) INTO v_plus;
  ELSE
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), false) INTO v_plus;
  END IF;
  IF NOT COALESCE(v_plus, false) THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;

  SELECT r.account_id, r.flow_id, r.started_at INTO v_run_account, v_run_flow, v_run_started
  FROM flow_runs r WHERE r.id = p_flow_run_id;
  IF v_run_account IS NULL OR v_run_account <> v_account THEN RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002'; END IF;

  -- (b3) Closed leads can never be reserved, regardless of caller.
  SELECT s.stage, s.next_followup_at, (s.last_disposition_id IS NOT NULL) INTO v_stage, v_followup, v_has
  FROM plus_workspace_lead_state s WHERE s.account_id = v_account AND s.flow_run_id = p_flow_run_id;
  IF FOUND AND (v_stage = 'converted' OR v_stage = 'lost') THEN
    RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002';
  END IF;

  -- (b4) Saved campaign scope + historical eligibility (fail closed).
  -- Malformed settings refuse the reservation (empty result, as the
  -- queue does); they never widen scope.
  SELECT s.historical_eligibility, s.activated_at INTO v_hist, v_saved_activated
  FROM plus_workspace_settings s WHERE s.account_id = v_account;
  BEGIN
    IF v_hist IS NOT NULL AND jsonb_typeof(v_hist) <> 'object' THEN RETURN; END IF;
    IF v_hist IS NOT NULL AND v_hist ? 'flow_ids'
       AND NOT (jsonb_typeof(v_hist->'flow_ids') IN ('array', 'null')) THEN RETURN; END IF;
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
  -- An array of only NULLs (e.g. [null]) parses to SQL NULL via
  -- array_agg; without this guard it would widen to "unrestricted".
  IF v_hist IS NOT NULL AND (v_hist ? 'flow_ids')
     AND jsonb_typeof(v_hist->'flow_ids') = 'array'
     AND jsonb_array_length(v_hist->'flow_ids') > 0
     AND v_saved_flow_ids IS NULL THEN
    RETURN;
  END IF;
  IF v_saved_flow_ids IS NOT NULL AND (v_run_flow = ANY(v_saved_flow_ids)) IS NOT TRUE THEN
    RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002';
  END IF;
  v_saved_cutoff := CASE
    WHEN COALESCE(v_saved_all, false) THEN NULL
    WHEN v_saved_since IS NOT NULL THEN v_saved_since
    ELSE COALESCE(v_saved_activated, now()) END;
  IF v_saved_cutoff IS NOT NULL AND v_run_started < v_saved_cutoff THEN
    RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002';
  END IF;

  -- Assignment (preserved from 199/196; the Plus check above already ran,
  -- the row check below is retained as defense-in-depth).
  IF v_role = 'agent' THEN
    PERFORM 1 FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user AND plus_enabled = true;
    IF NOT FOUND THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
    SELECT COALESCE(can_view_all, false) INTO v_can_view_all FROM agent_inbox_permissions WHERE account_id = v_account AND user_id = v_user;
    IF COALESCE(v_can_view_all, false) = false THEN
      PERFORM 1 FROM workspace_values wv JOIN workspace_fields wf ON wf.id = wv.field_id
      WHERE wv.flow_run_id = p_flow_run_id AND wf.account_id = v_account AND wf.name ILIKE 'assigned to' AND wv.value_text = v_user::text;
      IF NOT FOUND THEN
        -- Allow unassigned runs? No: restricted agents only own assigned. Deny.
        RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002';
      END IF;
    END IF;
  END IF;

  -- (b5) Follow-up eligibility: a follow-up scheduled beyond the
  -- 10-minute early window is not yet callable. A processed lead with
  -- no scheduled follow-up is never callable either (the queue drops it
  -- in ranking; the campaign stats exclude it from callable).
  IF v_has IS TRUE AND v_followup IS NULL THEN
    RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_followup IS NOT NULL AND v_followup > now() + interval '10 minutes' THEN
    RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002';
  END IF;

  UPDATE plus_workspace_reservations SET status = 'expired' WHERE status = 'active' AND plus_workspace_reservations.account_id = v_account AND plus_workspace_reservations.expires_at <= now();
  IF EXISTS (SELECT 1 FROM plus_workspace_reservations
             WHERE account_id = v_account AND flow_run_id = p_flow_run_id
               AND status = 'active' AND plus_workspace_reservations.expires_at > now() AND agent_user_id <> v_user) THEN
    RETURN;
  END IF;
  v_exp := now() + (LEAST(GREATEST(COALESCE(p_ttl_seconds,600),60),3600) || ' seconds')::interval;
  INSERT INTO plus_workspace_reservations (account_id, flow_run_id, agent_user_id, expires_at, status)
  VALUES (v_account, p_flow_run_id, v_user, v_exp, 'active')
  ON CONFLICT (account_id, flow_run_id) WHERE status = 'active'
  DO UPDATE SET expires_at = EXCLUDED.expires_at, agent_user_id = EXCLUDED.agent_user_id, reserved_at = now()
  WHERE plus_workspace_reservations.agent_user_id = EXCLUDED.agent_user_id
  RETURNING id, plus_workspace_reservations.expires_at INTO v_res, v_exp;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT id, plus_workspace_reservations.expires_at INTO v_res, v_exp FROM plus_workspace_reservations
  WHERE account_id = v_account AND flow_run_id = p_flow_run_id AND status = 'active' AND agent_user_id = v_user;
  IF NOT FOUND THEN RETURN; END IF;
  reservation_id := v_res;
  expires_at := v_exp;
  RETURN NEXT;
END;
$$;
-- Re-assert the effective privileges established by 195/196 (unchanged):
-- no PUBLIC execute, no anon execute, authenticated execute for the
-- application workflow.
REVOKE ALL ON FUNCTION claim_plus_lead(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION claim_plus_lead(uuid, integer) FROM anon;
GRANT EXECUTE ON FUNCTION claim_plus_lead(uuid, integer) TO authenticated;

-- ---------- 3) Legacy reservation RPC: revoke all client execution ----------
-- Zero application callers (verified: only migration files reference it).
-- Function is retained (not dropped) for forensics. No grant back.
REVOKE ALL ON FUNCTION claim_plus_workspace_reservation(uuid, uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION claim_plus_workspace_reservation(uuid, uuid, uuid, integer) FROM anon;
REVOKE ALL ON FUNCTION claim_plus_workspace_reservation(uuid, uuid, uuid, integer) FROM authenticated;

-- ---------- 4) Remaining re-asserted privilege (policy dependency) ----------
-- plus_can_read_lead() keeps authenticated EXECUTE (required by the RLS
-- policies on lead_state/dispositions/followups).
-- NOTE: the obsolete 6-argument get_plus_queue_candidates() overload was
-- dropped by migration 197 and is intentionally NOT referenced here
-- (REVOKE/GRANT against a non-existent function would abort this run).
REVOKE ALL ON FUNCTION plus_can_read_lead(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION plus_can_read_lead(uuid, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION plus_can_read_lead(uuid, uuid) TO authenticated;

-- ---------- 5) Submit + renew: re-verify authorization on every call ----------
-- submit_plus_disposition() (same 13-arg signature; validation, forms,
-- idempotency, writes unchanged): explicit role gate, Plus access per
-- role, and restricted-agent assignment re-verified WITHOUT the old
-- reservation fallback — a revoked assignment fails the submit even
-- when the caller still holds a live reservation. Reservation ownership
-- (active, unexpired, own, exact flow run) is still required below.
-- renew_plus_reservation() (same 2-arg signature, same boolean
-- contract): membership, role, Plus access and (for restricted agents)
-- assignment are re-verified on every call; renewal is scoped to the
-- caller's own live reservation in the caller's account. A revoked
-- user cannot keep a lead locked.
CREATE OR REPLACE FUNCTION submit_plus_disposition(
  p_flow_run_id uuid,
  p_outcome text,
  p_reason text,
  p_other_reason text,
  p_stage text,
  p_followup_at timestamptz,
  p_answers jsonb,
  p_snapshot jsonb,
  p_form_version_id uuid,
  p_idempotency_key text,
  p_reservation_id uuid,
  p_call_duration integer,
  p_dial_request_id uuid
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_caller_account uuid;
  v_role text;
  v_plus boolean;
  v_run_account uuid;
  v_flow uuid;
  v_contact uuid;
  v_existing uuid;
  v_existing_outcome text;
  v_existing_stage text;
  v_existing_followup timestamptz;
  v_disp uuid;
  v_prev_attempts integer;
  v_can_view_all boolean;
  v_rules jsonb;
  v_req_in_progress boolean;
  v_req_converted boolean;
  v_req_lost boolean;
  v_follow_required boolean;
  v_form_id uuid;
  r_field record;
  v_val jsonb;
  v_dep_val text;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501'; END IF;
  SELECT account_id, account_role INTO v_caller_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_caller_account IS NULL THEN RAISE EXCEPTION 'no account' USING ERRCODE = '42501'; END IF;
  IF v_role IS NULL OR v_role NOT IN ('owner','admin','agent') THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  IF p_outcome NOT IN ('not_connected','connected') THEN RAISE EXCEPTION 'bad outcome' USING ERRCODE = '22023'; END IF;
  IF p_stage NOT IN ('in_progress','converted','lost') THEN RAISE EXCEPTION 'bad stage' USING ERRCODE = '22023'; END IF;
  -- Not-connected reason allow-list (10 fixed options)
  IF p_outcome = 'not_connected' THEN
    IF p_reason NOT IN ('Did not pick','Busy in another call','User disconnected the call','Switch Off','Out of Coverage area / Network issue','Call not connected / cannot be completed','Other Reason','Incorrect / Invalid number','Incoming calls not available','Number not in use / does not exist / out of service') THEN
      RAISE EXCEPTION 'bad reason' USING ERRCODE = '22023';
    END IF;
    IF p_reason = 'Other Reason' AND (p_other_reason IS NULL OR btrim(p_other_reason) = '') THEN
      RAISE EXCEPTION 'other reason required' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT account_id, flow_id, contact_id INTO v_run_account, v_flow, v_contact FROM flow_runs WHERE id = p_flow_run_id;
  IF v_run_account IS NULL THEN RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002'; END IF;
  IF v_run_account <> v_caller_account THEN RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002'; END IF;

  IF v_role IN ('owner','admin') THEN
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_caller_account AND user_id = v_user), true) INTO v_plus;
  ELSE
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_caller_account AND user_id = v_user), false) INTO v_plus;
  END IF;
  IF NOT COALESCE(v_plus, false) THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;

  IF v_role = 'agent' THEN
    SELECT COALESCE(can_view_all, false) INTO v_can_view_all FROM agent_inbox_permissions WHERE account_id = v_caller_account AND user_id = v_user;
    IF COALESCE(v_can_view_all, false) = false THEN
      PERFORM 1 FROM workspace_values wv JOIN workspace_fields wf ON wf.id = wv.field_id
      WHERE wv.flow_run_id = p_flow_run_id AND wf.account_id = v_caller_account
        AND wf.name ILIKE 'assigned to' AND wv.value_text = v_user::text;
      -- Revoked assignment fails the submit even when the caller still
      -- holds a live reservation: permissions are re-verified on every
      -- call and are never grandfathered by an earlier claim.
      IF NOT FOUND THEN RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002'; END IF;
    END IF;
  END IF;

  -- Follow-up rules from settings (DB-side, cannot be bypassed via RPC)
  SELECT followup_rules INTO v_rules FROM plus_workspace_settings WHERE account_id = v_caller_account;
  v_req_in_progress := COALESCE((v_rules->>'in_progress_required')::boolean, true);
  v_req_converted := COALESCE((v_rules->>'converted_required')::boolean, false);
  v_req_lost := COALESCE((v_rules->>'lost_required')::boolean, false);
  v_follow_required := (p_stage='in_progress' AND v_req_in_progress) OR (p_stage='converted' AND v_req_converted) OR (p_stage='lost' AND v_req_lost);
  IF v_follow_required AND p_followup_at IS NULL THEN RAISE EXCEPTION 'follow-up required' USING ERRCODE = '22023'; END IF;
  IF p_followup_at IS NOT NULL AND p_followup_at < now() - interval '1 minute' THEN RAISE EXCEPTION 'follow-up in past' USING ERRCODE = '22023'; END IF;

  -- Dynamic form validation (effective published form): required + options + visibility
  IF p_outcome = 'connected' THEN
    SELECT id INTO v_form_id FROM plus_workspace_forms WHERE account_id = v_caller_account AND flow_id = v_flow AND status='published';
    IF NOT FOUND THEN
      SELECT id INTO v_form_id FROM plus_workspace_forms WHERE account_id = v_caller_account AND flow_id IS NULL AND status='published';
    END IF;
    IF v_form_id IS NOT NULL THEN
      FOR r_field IN SELECT field_key, label, field_type, required, options, visibility FROM plus_workspace_form_fields WHERE account_id = v_caller_account AND form_id = v_form_id AND archived = false LOOP
        -- visibility: skip hidden
        IF r_field.visibility IS NOT NULL AND (r_field.visibility->>'field') IS NOT NULL THEN
          v_dep_val := COALESCE((p_answers->>(r_field.visibility->>'field'))::text, '');
          IF v_dep_val <> COALESCE((r_field.visibility->>'equals')::text, '') THEN
            CONTINUE;
          END IF;
        END IF;
        v_val := p_answers->r_field.field_key;
        IF r_field.required THEN
          IF v_val IS NULL OR (jsonb_typeof(v_val)='string' AND btrim(v_val#>>'{}')='') OR (jsonb_typeof(v_val)='array' AND jsonb_array_length(v_val)=0) THEN
            RAISE EXCEPTION 'field required: %', r_field.label USING ERRCODE = '22023';
          END IF;
        END IF;
        IF v_val IS NOT NULL AND r_field.options IS NOT NULL AND jsonb_typeof(r_field.options)='array' THEN
          IF r_field.field_type IN ('dropdown','radio') AND jsonb_typeof(v_val)='string' THEN
            IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(r_field.options) o WHERE o = btrim(v_val#>>'{}')) THEN
              RAISE EXCEPTION 'bad option: %', r_field.label USING ERRCODE = '22023';
            END IF;
          ELSIF r_field.field_type = 'checkbox' AND jsonb_typeof(v_val)='array' THEN
            IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_val) v WHERE v NOT IN (SELECT jsonb_array_elements_text(r_field.options))) THEN
              RAISE EXCEPTION 'bad option: %', r_field.label USING ERRCODE = '22023';
            END IF;
          END IF;
        END IF;
      END LOOP;
    END IF;
  END IF;

  SELECT id, outcome, stage, followup_at INTO v_existing, v_existing_outcome, v_existing_stage, v_existing_followup
  FROM plus_workspace_dispositions WHERE account_id = v_run_account AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_outcome <> p_outcome OR v_existing_stage <> p_stage OR COALESCE(v_existing_followup, 'epoch'::timestamptz) <> COALESCE(p_followup_at, 'epoch'::timestamptz) THEN
      RAISE EXCEPTION 'conflicting idempotency key' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing;
  END IF;

  PERFORM 1 FROM plus_workspace_reservations
  WHERE id = p_reservation_id AND account_id = v_run_account AND flow_run_id = p_flow_run_id
    AND agent_user_id = v_user AND status = 'active' AND expires_at > now();
  IF NOT FOUND THEN RAISE EXCEPTION 'no active session' USING ERRCODE = 'P0002'; END IF;

  PERFORM 1 FROM plus_workspace_lead_state WHERE account_id = v_run_account AND flow_run_id = p_flow_run_id FOR UPDATE;
  SELECT COALESCE(unsuccessful_attempts,0) INTO v_prev_attempts FROM plus_workspace_lead_state
  WHERE account_id = v_run_account AND flow_run_id = p_flow_run_id;
  IF NOT FOUND THEN v_prev_attempts := 0; END IF;

  INSERT INTO plus_workspace_dispositions (
    account_id, flow_run_id, flow_id, contact_id, agent_user_id,
    outcome, reason, other_reason, stage, followup_at,
    form_version_id, answers, answers_snapshot,
    call_duration_seconds, dial_request_id, idempotency_key
  ) VALUES (
    v_run_account, p_flow_run_id, v_flow, v_contact, v_user,
    p_outcome, p_reason, p_other_reason, p_stage, p_followup_at,
    p_form_version_id, COALESCE(p_answers,'{}'::jsonb), COALESCE(p_snapshot,'[]'::jsonb),
    p_call_duration, p_dial_request_id, p_idempotency_key
  ) RETURNING id INTO v_disp;

  INSERT INTO plus_workspace_lead_state (account_id, flow_run_id, flow_id, contact_id, stage, unsuccessful_attempts, next_followup_at, last_disposition_id, last_outcome)
  VALUES (v_run_account, p_flow_run_id, v_flow, v_contact, p_stage,
          CASE WHEN p_outcome='not_connected' THEN v_prev_attempts+1 ELSE v_prev_attempts END,
          p_followup_at, v_disp, p_outcome)
  ON CONFLICT (account_id, flow_run_id) DO UPDATE SET
    stage = EXCLUDED.stage,
    unsuccessful_attempts = EXCLUDED.unsuccessful_attempts,
    next_followup_at = EXCLUDED.next_followup_at,
    last_disposition_id = EXCLUDED.last_disposition_id,
    last_outcome = EXCLUDED.last_outcome,
    flow_id = EXCLUDED.flow_id,
    contact_id = EXCLUDED.contact_id,
    updated_at = now();

  UPDATE plus_workspace_followups SET status='cancelled'
  WHERE account_id = v_run_account AND flow_run_id = p_flow_run_id AND status='pending';
  IF p_followup_at IS NOT NULL THEN
    INSERT INTO plus_workspace_followups (account_id, flow_run_id, disposition_id, scheduled_at, status, created_by)
    VALUES (v_run_account, p_flow_run_id, v_disp, p_followup_at, 'pending', v_user);
  END IF;

  UPDATE plus_workspace_reservations SET status='completed'
  WHERE id = p_reservation_id AND status='active';

  RETURN v_disp;
END;
$$;
REVOKE ALL ON FUNCTION submit_plus_disposition(uuid,text,text,text,text,timestamptz,jsonb,jsonb,uuid,text,uuid,integer,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION submit_plus_disposition(uuid,text,text,text,text,timestamptz,jsonb,jsonb,uuid,text,uuid,integer,uuid) FROM anon;
GRANT EXECUTE ON FUNCTION submit_plus_disposition(uuid,text,text,text,text,timestamptz,jsonb,jsonb,uuid,text,uuid,integer,uuid) TO authenticated;

CREATE OR REPLACE FUNCTION renew_plus_reservation(
  p_reservation_id uuid,
  p_ttl_seconds integer DEFAULT 600
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_plus boolean;
  v_can_view_all boolean;
  v_flow_run uuid;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN false; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RETURN false; END IF;
  IF v_role IS NULL OR v_role NOT IN ('owner','admin','agent') THEN RETURN false; END IF;
  IF v_role IN ('owner','admin') THEN
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), true) INTO v_plus;
  ELSE
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), false) INTO v_plus;
  END IF;
  IF NOT COALESCE(v_plus, false) THEN RETURN false; END IF;
  -- Own, live reservation in our account; capture its lead for the
  -- assignment re-check below.
  SELECT r.flow_run_id INTO v_flow_run FROM plus_workspace_reservations r
  WHERE r.id = p_reservation_id AND r.agent_user_id = v_user AND r.status = 'active' AND r.expires_at > now() AND r.account_id = v_account;
  IF NOT FOUND THEN RETURN false; END IF;
  -- Revoked assignment must not be renewable: restricted agents must
  -- still be assigned to the reserved lead on every call.
  IF v_role = 'agent' THEN
    SELECT COALESCE(can_view_all, false) INTO v_can_view_all FROM agent_inbox_permissions WHERE account_id = v_account AND user_id = v_user;
    IF COALESCE(v_can_view_all, false) = false THEN
      PERFORM 1 FROM workspace_values wv JOIN workspace_fields wf ON wf.id = wv.field_id
      WHERE wv.flow_run_id = v_flow_run AND wf.account_id = v_account
        AND wf.name ILIKE 'assigned to' AND wv.value_text = v_user::text;
      IF NOT FOUND THEN RETURN false; END IF;
    END IF;
  END IF;
  UPDATE plus_workspace_reservations
  SET expires_at = now() + (LEAST(GREATEST(COALESCE(p_ttl_seconds,600),60),3600) || ' seconds')::interval
  WHERE id = p_reservation_id AND agent_user_id = v_user AND status = 'active' AND expires_at > now();
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION renew_plus_reservation(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION renew_plus_reservation(uuid, integer) FROM anon;
GRANT EXECUTE ON FUNCTION renew_plus_reservation(uuid, integer) TO authenticated;

-- plus_can_read_lead() keeps authenticated EXECUTE (required by the RLS
-- policies on lead_state/dispositions/followups).
-- NOTE: the obsolete 6-argument get_plus_queue_candidates() overload was
-- dropped by migration 197 and is intentionally NOT referenced here
-- (REVOKE/GRANT against a non-existent function would abort this run).
REVOKE ALL ON FUNCTION plus_can_read_lead(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION plus_can_read_lead(uuid, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION plus_can_read_lead(uuid, uuid) TO authenticated;
