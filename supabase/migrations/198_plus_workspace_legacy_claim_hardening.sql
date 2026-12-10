-- ============================================================
-- 198_plus_workspace_legacy_claim_hardening.sql
-- Hardens the obsolete 194 claim_plus_workspace_reservation() without
-- changing its signature or success behavior for legitimate callers.
-- The 194 version trusted p_account_id/p_agent_id with no auth check
-- (any authenticated user could reserve for any account/agent).
-- New code uses claim_plus_lead() (auth-derived); this keeps the legacy
-- function callable for already-deployed clients while closing forgery.
-- Additive only. Idempotent.
-- ============================================================

CREATE OR REPLACE FUNCTION claim_plus_workspace_reservation(
  p_account_id uuid,
  p_flow_run_id uuid,
  p_agent_id uuid,
  p_ttl_seconds integer DEFAULT 600
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_caller_account uuid;
  v_conflict integer;
BEGIN
  -- Authenticate caller; legacy callers always pass their own ids.
  v_user := auth.uid();
  IF v_user IS NULL THEN
    RETURN false;
  END IF;
  -- Caller may only reserve as themselves ...
  IF v_user <> p_agent_id THEN
    RETURN false;
  END IF;
  -- ... within their own account.
  SELECT account_id INTO v_caller_account FROM profiles WHERE user_id = v_user;
  IF NOT FOUND OR v_caller_account IS NULL OR v_caller_account <> p_account_id THEN
    RETURN false;
  END IF;
  -- Verify the lead belongs to that account (fail closed, no oracle).
  PERFORM 1 FROM flow_runs WHERE id = p_flow_run_id AND account_id = p_account_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE plus_workspace_reservations
  SET status = 'expired'
  WHERE status = 'active' AND expires_at <= now();
  SELECT 1 INTO v_conflict
  FROM plus_workspace_reservations
  WHERE account_id = p_account_id
    AND flow_run_id = p_flow_run_id
    AND status = 'active'
    AND agent_user_id <> p_agent_id
  LIMIT 1;
  IF FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO plus_workspace_reservations (account_id, flow_run_id, agent_user_id, expires_at, status)
  VALUES (p_account_id, p_flow_run_id, p_agent_id, now() + (LEAST(GREATEST(COALESCE(p_ttl_seconds,600),60),3600) || ' seconds')::interval, 'active')
  ON CONFLICT (account_id, flow_run_id) WHERE status = 'active'
  DO UPDATE SET expires_at = EXCLUDED.expires_at, agent_user_id = EXCLUDED.agent_user_id, reserved_at = now()
  WHERE plus_workspace_reservations.agent_user_id = EXCLUDED.agent_user_id;
  PERFORM 1 FROM plus_workspace_reservations
  WHERE account_id = p_account_id AND flow_run_id = p_flow_run_id
    AND status = 'active' AND agent_user_id = p_agent_id;
  RETURN FOUND;
END;
$$;

-- Lock execution to authenticated users (was PUBLIC by default in 194).
REVOKE ALL ON FUNCTION claim_plus_workspace_reservation(uuid, uuid, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_plus_workspace_reservation(uuid, uuid, uuid, integer) TO authenticated;

-- Note: the 6-parameter get_plus_queue_candidates() overload (195) is
-- retained as deprecated. New code calls the 7-parameter overload (197)
-- with p_priority; both enforce auth.uid(), account isolation, Plus
-- access, and assignment checks. Do not drop either overload without a
-- coordinated deployment confirming no client references it.
