-- ============================================================
-- 196_plus_workspace_rbac.sql — tighten reservations + assignment checks
-- Idempotent.
-- ============================================================

-- Tighten reservations: insert only own, update only own or admin
DROP POLICY IF EXISTS plus_resv_insert ON plus_workspace_reservations;
CREATE POLICY plus_resv_insert ON plus_workspace_reservations FOR INSERT
  WITH CHECK (is_account_member(account_id) AND agent_user_id = auth.uid());

DROP POLICY IF EXISTS plus_resv_update ON plus_workspace_reservations;
CREATE POLICY plus_resv_update ON plus_workspace_reservations FOR UPDATE
  USING (is_account_member(account_id) AND (agent_user_id = auth.uid() OR is_account_member(account_id, 'admin')));

-- Dispositions: no direct client UPDATE (immutable); INSERT must be own agent row
DROP POLICY IF EXISTS plus_disp_insert ON plus_workspace_dispositions;
CREATE POLICY plus_disp_insert ON plus_workspace_dispositions FOR INSERT
  WITH CHECK (is_account_member(account_id) AND agent_user_id = auth.uid());

-- Lead state writes: member may write but only via account membership (API + RPC enforce assignment)
-- Keep permissive for reads; writes go through submit_plus_disposition RPC in production paths.
-- Direct client writes remain for backfills but assignment is API-enforced.

-- Fix submit_plus_disposition: correct account handling + assignment enforcement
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
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501'; END IF;
  SELECT account_id, account_role INTO v_caller_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_caller_account IS NULL THEN RAISE EXCEPTION 'no account' USING ERRCODE = '42501'; END IF;
  IF v_role = 'viewer' THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  IF p_outcome NOT IN ('not_connected','connected') THEN RAISE EXCEPTION 'bad outcome' USING ERRCODE = '22023'; END IF;
  IF p_stage NOT IN ('in_progress','converted','lost') THEN RAISE EXCEPTION 'bad stage' USING ERRCODE = '22023'; END IF;

  SELECT account_id, flow_id, contact_id INTO v_run_account, v_flow, v_contact FROM flow_runs WHERE id = p_flow_run_id;
  IF v_run_account IS NULL THEN RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002'; END IF;
  IF v_run_account <> v_caller_account THEN RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002'; END IF;

  -- Plus access
  IF v_role IN ('owner','admin') THEN
    -- allowed
  ELSE
    PERFORM 1 FROM plus_workspace_feature_access WHERE account_id = v_caller_account AND user_id = v_user AND plus_enabled = true;
    IF NOT FOUND THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  END IF;

  -- Assignment: restricted agents only own assigned runs
  IF v_role = 'agent' THEN
    SELECT COALESCE(can_view_all, false) INTO v_can_view_all FROM agent_inbox_permissions WHERE account_id = v_caller_account AND user_id = v_user;
    IF COALESCE(v_can_view_all, false) = false THEN
      PERFORM 1 FROM workspace_values wv JOIN workspace_fields wf ON wf.id = wv.field_id
      WHERE wv.flow_run_id = p_flow_run_id AND wf.account_id = v_caller_account
        AND wf.name ILIKE 'assigned to' AND wv.value_text = v_user::text;
      -- Also allow if caller holds the active reservation (claim already gated, but re-check)
      IF NOT FOUND THEN
        PERFORM 1 FROM plus_workspace_reservations WHERE id = p_reservation_id AND agent_user_id = v_user AND status='active';
        IF NOT FOUND THEN RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002'; END IF;
      END IF;
    END IF;
  END IF;

  -- Idempotency first (even if reservation already completed)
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

-- Harden claim_plus_lead with assignment check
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
  v_run_account uuid;
  v_res uuid;
  v_exp timestamptz;
  v_can_view_all boolean;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501'; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RAISE EXCEPTION 'no account' USING ERRCODE = '42501'; END IF;
  SELECT account_id INTO v_run_account FROM flow_runs WHERE id = p_flow_run_id;
  IF v_run_account IS NULL OR v_run_account <> v_account THEN RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002'; END IF;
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
  UPDATE plus_workspace_reservations SET status = 'expired' WHERE status = 'active' AND expires_at <= now();
  IF EXISTS (SELECT 1 FROM plus_workspace_reservations
             WHERE account_id = v_account AND flow_run_id = p_flow_run_id
               AND status = 'active' AND expires_at > now() AND agent_user_id <> v_user) THEN
    RETURN;
  END IF;
  v_exp := now() + (LEAST(GREATEST(COALESCE(p_ttl_seconds,600),60),3600) || ' seconds')::interval;
  INSERT INTO plus_workspace_reservations (account_id, flow_run_id, agent_user_id, expires_at, status)
  VALUES (v_account, p_flow_run_id, v_user, v_exp, 'active')
  ON CONFLICT (account_id, flow_run_id) WHERE status = 'active'
  DO UPDATE SET expires_at = EXCLUDED.expires_at, agent_user_id = EXCLUDED.agent_user_id, reserved_at = now()
  WHERE plus_workspace_reservations.agent_user_id = EXCLUDED.agent_user_id
  RETURNING id, expires_at INTO v_res, v_exp;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT id, expires_at INTO v_res, v_exp FROM plus_workspace_reservations
  WHERE account_id = v_account AND flow_run_id = p_flow_run_id AND status = 'active' AND agent_user_id = v_user;
  IF NOT FOUND THEN RETURN; END IF;
  reservation_id := v_res;
  expires_at := v_exp;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION claim_plus_lead(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_plus_lead(uuid, integer) TO authenticated;
