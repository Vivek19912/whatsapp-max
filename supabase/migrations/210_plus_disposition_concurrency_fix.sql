-- ============================================================
-- 210_plus_disposition_concurrency_fix.sql — one reservation,
-- one successful disposition.
--
-- ADDITIVE correction to submit_plus_disposition (defined in 201,
-- NEVER modified by this file). Minimum changes, nothing else:
--
-- 1) The reservation claim check now takes a row lock (FOR UPDATE).
--    Before, two concurrent submits on the same reservation both
--    passed the plain PERFORM check (both saw status='active'),
--    both INSERTed under different idempotency keys, and both
--    marked the reservation completed — two dispositions from one
--    reservation. Now the second submitter waits on the lock; after
--    the first commits, the reservation reads completed — and, if
--    the waiter carries the winner's idempotency key, the post-lock
--    recheck below returns the original row instead of failing.
--    Different reservations never block each other, so legitimate
--    subsequent attempts for the same lead (new reservation per
--    claim) are unaffected.
--
-- 2) An idempotency recheck runs inside the lock-failure branch,
--    BEFORE 'no active session' is raised — same key returns the
--    original id on matching payload ('conflicting idempotency
--    key' when payloads differ, exactly like the pre-check); only
--    a genuinely absent disposition keeps 'no active session'. The
--    recheck SELECT is the first query inside the NOT FOUND branch,
--    so the lock result is already consumed and PL/pgSQL FOUND
--    belongs to the recheck alone.
--
-- 3) A unique_violation on (account_id, idempotency_key) is
--    converted into the existing idempotent-retry path instead of
--    a raw 500. Race shape: two concurrent same-key submits on
--    DIFFERENT reservations both pass the pre-check (nothing
--    committed yet); the loser blocks on the unique index, then —
--    with this handler — re-reads the winner's row and returns it
--    when payloads match ('conflicting idempotency key' when they
--    differ, exactly like the pre-check). A retry after a committed
--    submit still returns the existing row via the pre-check and
--    never inserts again.
--
-- No validation, outcome, stage, follow-up, form, assignment, or
-- queue logic is changed. Idempotent: CREATE OR REPLACE plus
-- explicit REVOKE/GRANT (safe to re-run).
-- ============================================================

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

  -- Serialize concurrent submits on the same reservation: the row lock
  -- forces a second submitter to wait; after the first commits, this
  -- reservation reads completed and the check below fails closed,
  -- unless the waiter is the winner's own retry (same idempotency
  -- key) — rechecked below. Different reservations (legitimate
  -- subsequent attempts) never block each other.
  PERFORM 1 FROM plus_workspace_reservations
  WHERE id = p_reservation_id AND account_id = v_run_account AND flow_run_id = p_flow_run_id
    AND agent_user_id = v_user AND status = 'active' AND expires_at > now()
  FOR UPDATE;
  IF NOT FOUND THEN
    -- The winner may have committed while we waited on the lock:
    -- recheck idempotency before failing. Same key returns the
    -- original row on matching payload (or the standard conflict
    -- error); only a genuinely absent disposition keeps
    -- 'no active session'. NOTE: this SELECT runs inside the NOT
    -- FOUND branch, so the lock result above is already consumed
    -- and FOUND here belongs to this recheck alone.
    SELECT id, outcome, stage, followup_at INTO v_existing, v_existing_outcome, v_existing_stage, v_existing_followup
    FROM plus_workspace_dispositions WHERE account_id = v_run_account AND idempotency_key = p_idempotency_key;
    IF FOUND THEN
      IF v_existing_outcome <> p_outcome OR v_existing_stage <> p_stage OR COALESCE(v_existing_followup, 'epoch'::timestamptz) <> COALESCE(p_followup_at, 'epoch'::timestamptz) THEN
        RAISE EXCEPTION 'conflicting idempotency key' USING ERRCODE = '23505';
      END IF;
      RETURN v_existing;
    END IF;
    RAISE EXCEPTION 'no active session' USING ERRCODE = 'P0002';
  END IF;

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
EXCEPTION WHEN unique_violation THEN
  -- A concurrent same-key submit won the insert while this call
  -- waited: return the winner instead of a raw 500, with the same
  -- match/conflict semantics as the pre-check above. A retry after
  -- a committed submit normally returns via the pre-check and never
  -- reaches here; this path only handles the true race.
  SELECT id, outcome, stage, followup_at INTO v_existing, v_existing_outcome, v_existing_stage, v_existing_followup
  FROM plus_workspace_dispositions WHERE account_id = v_run_account AND idempotency_key = p_idempotency_key;
  IF NOT FOUND THEN RAISE; END IF;
  IF v_existing_outcome <> p_outcome OR v_existing_stage <> p_stage OR COALESCE(v_existing_followup, 'epoch'::timestamptz) <> COALESCE(p_followup_at, 'epoch'::timestamptz) THEN
    RAISE EXCEPTION 'conflicting idempotency key' USING ERRCODE = '23505';
  END IF;
  RETURN v_existing;
END;
$$;
REVOKE ALL ON FUNCTION submit_plus_disposition(uuid,text,text,text,text,timestamptz,jsonb,jsonb,uuid,text,uuid,integer,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION submit_plus_disposition(uuid,text,text,text,text,timestamptz,jsonb,jsonb,uuid,text,uuid,integer,uuid) FROM anon;
GRANT EXECUTE ON FUNCTION submit_plus_disposition(uuid,text,text,text,text,timestamptz,jsonb,jsonb,uuid,text,uuid,integer,uuid) TO authenticated;
