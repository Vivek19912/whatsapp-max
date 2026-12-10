-- ============================================================
-- 195_plus_workspace_hardening.sql — verification fixes
-- Issues: stable activation, last_outcome, secure RPCs, queue
-- Idempotent.
-- ============================================================

-- Stable activation timestamp (never touched by general settings updates)
ALTER TABLE plus_workspace_settings ADD COLUMN IF NOT EXISTS activated_at timestamptz NOT NULL DEFAULT now();

-- Last outcome on lead state (avoids lateral join in queue)
ALTER TABLE plus_workspace_lead_state ADD COLUMN IF NOT EXISTS last_outcome text;

-- Helpful indexes for queue filtering before limiting
CREATE INDEX IF NOT EXISTS idx_plus_state_account_stage_followup
  ON plus_workspace_lead_state (account_id, stage, next_followup_at);
CREATE INDEX IF NOT EXISTS idx_flow_runs_account_started
  ON flow_runs (account_id, started_at);
CREATE INDEX IF NOT EXISTS idx_plus_disp_account_run_created
  ON plus_workspace_dispositions (account_id, flow_run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_plus_resv_active
  ON plus_workspace_reservations (account_id, status, expires_at);

-- Backfill lead_state.last_outcome / has-disposition from existing dispositions
UPDATE plus_workspace_lead_state s
SET last_outcome = d.outcome,
    last_disposition_id = COALESCE(s.last_disposition_id, d.id)
FROM (
  SELECT DISTINCT ON (account_id, flow_run_id) account_id, flow_run_id, outcome, id
  FROM plus_workspace_dispositions
  ORDER BY account_id, flow_run_id, created_at DESC
) d
WHERE s.account_id = d.account_id AND s.flow_run_id = d.flow_run_id
  AND s.last_outcome IS NULL;

-- ---------- Secure queue candidates RPC ----------
-- Filters BEFORE limiting (fixes 200-row starvation). No early window:
-- next_followup_at <= now() only. Future remains excluded.
CREATE OR REPLACE FUNCTION get_plus_queue_candidates(
  p_flow_ids uuid[] DEFAULT NULL,
  p_since timestamptz DEFAULT NULL,
  p_include_all boolean DEFAULT false,
  p_activated_at timestamptz DEFAULT now(),
  p_restricted boolean DEFAULT false,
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
  IF v_user IS NULL THEN
    RETURN;
  END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN
    RETURN;
  END IF;
  IF v_role = 'viewer' THEN
    RETURN;
  END IF;
  -- Plus access: owner/admin default true, agent requires row true
  IF v_role IN ('owner','admin') THEN
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), true) INTO v_plus;
  ELSE
    SELECT COALESCE((SELECT plus_enabled FROM plus_workspace_feature_access WHERE account_id = v_account AND user_id = v_user), false) INTO v_plus;
  END IF;
  IF NOT COALESCE(v_plus, false) THEN
    RETURN;
  END IF;

  IF p_include_all THEN
    v_cutoff := NULL;
  ELSIF p_since IS NOT NULL THEN
    v_cutoff := p_since;
  ELSE
    v_cutoff := p_activated_at;
  END IF;

  RETURN QUERY
  SELECT r.id, r.flow_id, r.started_at,
         s.stage, s.next_followup_at,
         (s.last_disposition_id IS NOT NULL) AS has_disposition,
         s.last_outcome
  FROM flow_runs r
  LEFT JOIN plus_workspace_lead_state s
    ON s.account_id = r.account_id AND s.flow_run_id = r.id
  WHERE r.account_id = v_account
    AND (p_flow_ids IS NULL OR r.flow_id = ANY(p_flow_ids))
    AND (v_cutoff IS NULL OR r.started_at >= v_cutoff)
    AND (s.stage IS NULL OR s.stage NOT IN ('converted','lost'))
    AND (s.next_followup_at IS NULL OR s.next_followup_at <= now())
    AND NOT EXISTS (
      SELECT 1 FROM plus_workspace_reservations res
      WHERE res.account_id = v_account
        AND res.flow_run_id = r.id
        AND res.status = 'active'
        AND res.expires_at > now()
        AND res.agent_user_id <> v_user
    )
    AND (
      NOT p_restricted OR EXISTS (
        SELECT 1 FROM workspace_values wv
        JOIN workspace_fields wf ON wf.id = wv.field_id
        WHERE wv.flow_run_id = r.id
          AND wf.account_id = v_account
          AND wf.name ILIKE 'assigned to'
          AND wv.value_text = v_user::text
      )
    )
  ORDER BY r.started_at ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 200);
END;
$$;

REVOKE ALL ON FUNCTION get_plus_queue_candidates(uuid[], timestamptz, boolean, timestamptz, boolean, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION get_plus_queue_candidates(uuid[], timestamptz, boolean, timestamptz, boolean, integer) TO authenticated;

-- ---------- Secure claim (derives caller, no trusted ids) ----------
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
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501';
  END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN
    RAISE EXCEPTION 'no account' USING ERRCODE = '42501';
  END IF;
  SELECT account_id INTO v_run_account FROM flow_runs WHERE id = p_flow_run_id;
  IF v_run_account IS NULL OR v_run_account <> v_account THEN
    RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002';
  END IF;
  -- expire stale
  UPDATE plus_workspace_reservations SET status = 'expired'
  WHERE status = 'active' AND expires_at <= now();
  -- blocked by other agent?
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
  -- verify we hold it
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- re-read to confirm ownership (covers insert vs update paths)
  SELECT id, expires_at INTO v_res, v_exp FROM plus_workspace_reservations
  WHERE account_id = v_account AND flow_run_id = p_flow_run_id AND status = 'active' AND agent_user_id = v_user;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  reservation_id := v_res;
  expires_at := v_exp;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION claim_plus_lead(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_plus_lead(uuid, integer) TO authenticated;

-- ---------- Heartbeat (renew own reservation) ----------
CREATE OR REPLACE FUNCTION renew_plus_reservation(
  p_reservation_id uuid,
  p_ttl_seconds integer DEFAULT 600
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN false; END IF;
  UPDATE plus_workspace_reservations
  SET expires_at = now() + (LEAST(GREATEST(COALESCE(p_ttl_seconds,600),60),3600) || ' seconds')::interval
  WHERE id = p_reservation_id AND agent_user_id = v_user AND status = 'active' AND expires_at > now();
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION renew_plus_reservation(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION renew_plus_reservation(uuid, integer) TO authenticated;

-- ---------- Transactional disposition submit ----------
-- All mutations in one transaction. Idempotency key returns existing without duplicates,
-- even after reservation completed. Conflicting payload reuse is rejected.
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
  v_account uuid;
  v_role text;
  v_flow uuid;
  v_contact uuid;
  v_existing uuid;
  v_existing_outcome text;
  v_existing_stage text;
  v_existing_followup timestamptz;
  v_disp uuid;
  v_prev_attempts integer;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501'; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RAISE EXCEPTION 'no account' USING ERRCODE = '42501'; END IF;
  IF v_role = 'viewer' THEN RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501'; END IF;
  IF p_outcome NOT IN ('not_connected','connected') THEN RAISE EXCEPTION 'bad outcome' USING ERRCODE = '22023'; END IF;
  IF p_stage NOT IN ('in_progress','converted','lost') THEN RAISE EXCEPTION 'bad stage' USING ERRCODE = '22023'; END IF;

  SELECT flow_id, contact_id, account_id INTO v_flow, v_contact, v_account
  FROM flow_runs WHERE id = p_flow_run_id;
  -- NOTE: above overwrites v_account with run's account; verify match with caller account
  -- Re-fetch caller account to compare
  PERFORM 1 FROM profiles WHERE user_id = v_user AND account_id = (SELECT account_id FROM flow_runs WHERE id = p_flow_run_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'lead not found' USING ERRCODE = 'P0002'; END IF;
  SELECT account_id INTO v_account FROM flow_runs WHERE id = p_flow_run_id;

  -- Idempotency: return existing even if reservation already completed
  SELECT id, outcome, stage, followup_at INTO v_existing, v_existing_outcome, v_existing_stage, v_existing_followup
  FROM plus_workspace_dispositions WHERE account_id = v_account AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_outcome <> p_outcome OR v_existing_stage <> p_stage OR COALESCE(v_existing_followup, 'epoch'::timestamptz) <> COALESCE(p_followup_at, 'epoch'::timestamptz) THEN
      RAISE EXCEPTION 'conflicting idempotency key' USING ERRCODE = '23505';
    END IF;
    RETURN v_existing;
  END IF;

  -- Reservation must be active and owned (stale tab cannot submit)
  PERFORM 1 FROM plus_workspace_reservations
  WHERE id = p_reservation_id AND account_id = v_account AND flow_run_id = p_flow_run_id
    AND agent_user_id = v_user AND status = 'active' AND expires_at > now();
  IF NOT FOUND THEN RAISE EXCEPTION 'no active session' USING ERRCODE = 'P0002'; END IF;

  -- Lock lead state row to serialize concurrent submits
  PERFORM 1 FROM plus_workspace_lead_state WHERE account_id = v_account AND flow_run_id = p_flow_run_id FOR UPDATE;
  SELECT COALESCE(unsuccessful_attempts,0) INTO v_prev_attempts FROM plus_workspace_lead_state
  WHERE account_id = v_account AND flow_run_id = p_flow_run_id;
  IF NOT FOUND THEN v_prev_attempts := 0; END IF;

  INSERT INTO plus_workspace_dispositions (
    account_id, flow_run_id, flow_id, contact_id, agent_user_id,
    outcome, reason, other_reason, stage, followup_at,
    form_version_id, answers, answers_snapshot,
    call_duration_seconds, dial_request_id, idempotency_key
  ) VALUES (
    v_account, p_flow_run_id, v_flow, v_contact, v_user,
    p_outcome, p_reason, p_other_reason, p_stage, p_followup_at,
    p_form_version_id, COALESCE(p_answers,'{}'::jsonb), COALESCE(p_snapshot,'[]'::jsonb),
    p_call_duration, p_dial_request_id, p_idempotency_key
  ) RETURNING id INTO v_disp;

  INSERT INTO plus_workspace_lead_state (account_id, flow_run_id, flow_id, contact_id, stage, unsuccessful_attempts, next_followup_at, last_disposition_id, last_outcome)
  VALUES (v_account, p_flow_run_id, v_flow, v_contact, p_stage,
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
  WHERE account_id = v_account AND flow_run_id = p_flow_run_id AND status='pending';
  IF p_followup_at IS NOT NULL THEN
    INSERT INTO plus_workspace_followups (account_id, flow_run_id, disposition_id, scheduled_at, status, created_by)
    VALUES (v_account, p_flow_run_id, v_disp, p_followup_at, 'pending', v_user);
  END IF;

  UPDATE plus_workspace_reservations SET status='completed'
  WHERE id = p_reservation_id AND status='active';

  RETURN v_disp;
END;
$$;
REVOKE ALL ON FUNCTION submit_plus_disposition(uuid,text,text,text,text,timestamptz,jsonb,jsonb,uuid,text,uuid,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION submit_plus_disposition(uuid,text,text,text,text,timestamptz,jsonb,jsonb,uuid,text,uuid,integer,uuid) TO authenticated;
