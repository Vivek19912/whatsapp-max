-- ============================================================
-- 197_plus_workspace_final.sql — 10m window, priority-first, RLS, DB validation
-- Idempotent.
-- ============================================================

-- ---------- Helper: can caller read this lead? ----------
CREATE OR REPLACE FUNCTION plus_can_read_lead(p_account uuid, p_flow_run uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_role text;
  v_can_view_all boolean;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN false; END IF;
  SELECT account_role INTO v_role FROM profiles WHERE user_id = v_user AND account_id = p_account;
  IF NOT FOUND THEN RETURN false; END IF;
  IF v_role IN ('owner','admin') THEN RETURN true; END IF;
  SELECT COALESCE(can_view_all, false) INTO v_can_view_all FROM agent_inbox_permissions WHERE account_id = p_account AND user_id = v_user;
  IF COALESCE(v_can_view_all, false) = true THEN RETURN true; END IF;
  RETURN EXISTS (
    SELECT 1 FROM workspace_values wv JOIN workspace_fields wf ON wf.id = wv.field_id
    WHERE wv.flow_run_id = p_flow_run AND wf.account_id = p_account
      AND wf.name ILIKE 'assigned to' AND wv.value_text = v_user::text
  );
END;
$$;
REVOKE ALL ON FUNCTION plus_can_read_lead(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION plus_can_read_lead(uuid, uuid) TO authenticated;

-- Tighten SELECT: account member AND (owner/admin/view-all OR assigned)
-- Lead state
DROP POLICY IF EXISTS plus_state_select ON plus_workspace_lead_state;
CREATE POLICY plus_state_select ON plus_workspace_lead_state FOR SELECT
  USING (is_account_member(account_id) AND plus_can_read_lead(account_id, flow_run_id));

-- Dispositions (history)
DROP POLICY IF EXISTS plus_disp_select ON plus_workspace_dispositions;
CREATE POLICY plus_disp_select ON plus_workspace_dispositions FOR SELECT
  USING (is_account_member(account_id) AND plus_can_read_lead(account_id, flow_run_id));

-- Followups
DROP POLICY IF EXISTS plus_follow_select ON plus_workspace_followups;
CREATE POLICY plus_follow_select ON plus_workspace_followups FOR SELECT
  USING (is_account_member(account_id) AND plus_can_read_lead(account_id, flow_run_id));

-- Reservations: own or admin only (queue blocking done inside secure RPCs)
DROP POLICY IF EXISTS plus_resv_select ON plus_workspace_reservations;
CREATE POLICY plus_resv_select ON plus_workspace_reservations FOR SELECT
  USING (is_account_member(account_id) AND (agent_user_id = auth.uid() OR is_account_member(account_id, 'admin')));

-- ---------- Queue RPC with 10m window + priority-first ordering ----------
-- Eligible from (scheduled - 10m). Priority applied BEFORE limit.
DROP FUNCTION IF EXISTS get_plus_queue_candidates(uuid[], timestamptz, boolean, timestamptz, boolean, integer);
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
  v_cutoff timestamptz;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RETURN; END IF;
  IF v_role = 'viewer' THEN RETURN; END IF;
  IF v_role IN ('owner','admin') THEN
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), true) INTO v_plus;
  ELSE
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), false) INTO v_plus;
  END IF;
  IF NOT COALESCE(v_plus, false) THEN RETURN; END IF;

  IF p_include_all THEN v_cutoff := NULL;
  ELSIF p_since IS NOT NULL THEN v_cutoff := p_since;
  ELSE v_cutoff := p_activated_at;
  END IF;

  RETURN QUERY
  WITH cands AS (
    SELECT r.id AS rid, r.flow_id AS fid, r.started_at AS s_started,
           s.stage AS s_stage, s.next_followup_at AS s_follow,
           (s.last_disposition_id IS NOT NULL) AS s_has,
           s.last_outcome AS s_outcome
    FROM flow_runs r
    LEFT JOIN plus_workspace_lead_state s ON s.account_id = r.account_id AND s.flow_run_id = r.id
    WHERE r.account_id = v_account
      AND (p_flow_ids IS NULL OR r.flow_id = ANY(p_flow_ids))
      AND (v_cutoff IS NULL OR r.started_at >= v_cutoff)
      AND (s.stage IS NULL OR s.stage NOT IN ('converted','lost'))
      AND (s.next_followup_at IS NULL OR s.next_followup_at <= now() + interval '10 minutes')
      AND NOT EXISTS (
        SELECT 1 FROM plus_workspace_reservations res
        WHERE res.account_id = v_account AND res.flow_run_id = r.id
          AND res.status = 'active' AND res.expires_at > now() AND res.agent_user_id <> v_user
      )
      AND (NOT p_restricted OR EXISTS (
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
GRANT EXECUTE ON FUNCTION get_plus_queue_candidates(uuid[], timestamptz, boolean, timestamptz, boolean, text[], integer) TO authenticated;

-- ---------- Submit: DB-side validation (prevents RPC bypass) ----------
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
  IF v_role = 'viewer' THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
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
  ELSE
    PERFORM 1 FROM plus_workspace_feature_access WHERE account_id = v_caller_account AND user_id = v_user AND plus_enabled = true;
    IF NOT FOUND THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  END IF;

  IF v_role = 'agent' THEN
    SELECT COALESCE(can_view_all, false) INTO v_can_view_all FROM agent_inbox_permissions WHERE account_id = v_caller_account AND user_id = v_user;
    IF COALESCE(v_can_view_all, false) = false THEN
      PERFORM 1 FROM workspace_values wv JOIN workspace_fields wf ON wf.id = wv.field_id
      WHERE wv.flow_run_id = p_flow_run_id AND wf.account_id = v_caller_account
        AND wf.name ILIKE 'assigned to' AND wv.value_text = v_user::text;
      IF NOT FOUND THEN
        PERFORM 1 FROM plus_workspace_reservations WHERE id = p_reservation_id AND agent_user_id = v_user AND status='active';
        IF NOT FOUND THEN RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002'; END IF;
      END IF;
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
GRANT EXECUTE ON FUNCTION submit_plus_disposition(uuid,text,text,text,text,timestamptz,jsonb,jsonb,uuid,text,uuid,integer,uuid) TO authenticated;
