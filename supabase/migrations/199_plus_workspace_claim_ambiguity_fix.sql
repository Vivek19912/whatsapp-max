-- ============================================================
-- 199_plus_workspace_claim_ambiguity_fix.sql
--
-- Fixes PostgreSQL error 42702 ("column reference "expires_at"
-- is ambiguous") in public.claim_plus_lead().
--
-- Root cause: the function's RETURNS TABLE lists an OUT parameter
-- named `expires_at`, and four SQL statements referenced the bare
-- identifier `expires_at`, which also matches the
-- plus_workspace_reservations.expires_at column. Under the default
-- plpgsql.variable_conflict setting this raises 42702, so EVERY
-- claim failed before inserting any row — and the old API code
-- swallowed the error, producing the perpetual empty queue.
--
-- Fix: qualify those four column references with the table name.
-- Nothing else changes: same signature, same return columns/types,
-- same auth/account/assignment checks, same TTL, same behaviour.
--
-- Self-contained: does NOT require migration 198 (and must not be
-- combined with it — 198 re-grants the legacy function, while this
-- fix intentionally leaves all grants untouched). Idempotent:
-- CREATE OR REPLACE, safe to re-run. No data changes: no INSERT /
-- UPDATE / DELETE outside the function's own runtime logic, which
-- this migration does not execute.
-- ============================================================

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
  UPDATE plus_workspace_reservations SET status = 'expired' WHERE status = 'active' AND plus_workspace_reservations.expires_at <= now();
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

-- NOTE: intentionally no GRANT/REVOKE here — existing execution
-- privileges are preserved exactly as they are.
