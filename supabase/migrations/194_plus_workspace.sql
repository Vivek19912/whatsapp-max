-- ============================================================
-- 194_plus_workspace.sql — Plus Workspace (Phase 1)
--
-- Independent calling workflow over existing Workspace leads.
-- Original lead source = flow_runs (stable flow_run_id). Plus
-- maintains INDEPENDENT sales state, dispositions, follow-ups,
-- reservations. Never touches workspace_fields/values.
--
-- Idempotent — safe to re-run.
-- ============================================================

-- ---------- Feature access (per-agent Workspace / Plus) ----------
CREATE TABLE IF NOT EXISTS plus_workspace_feature_access (
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_enabled boolean NOT NULL DEFAULT true,
  plus_enabled     boolean NOT NULL DEFAULT false,
  updated_by       uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id)
);
CREATE INDEX IF NOT EXISTS plus_access_account_idx ON plus_workspace_feature_access (account_id);
ALTER TABLE plus_workspace_feature_access ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plus_access_select ON plus_workspace_feature_access;
CREATE POLICY plus_access_select ON plus_workspace_feature_access FOR SELECT
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS plus_access_insert ON plus_workspace_feature_access;
CREATE POLICY plus_access_insert ON plus_workspace_feature_access FOR INSERT
  WITH CHECK (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS plus_access_update ON plus_workspace_feature_access;
CREATE POLICY plus_access_update ON plus_workspace_feature_access FOR UPDATE
  USING (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS plus_access_delete ON plus_workspace_feature_access;
CREATE POLICY plus_access_delete ON plus_workspace_feature_access FOR DELETE
  USING (is_account_member(account_id, 'admin'));

-- ---------- Account settings ----------
CREATE TABLE IF NOT EXISTS plus_workspace_settings (
  account_id              uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  -- Ordered priority category ids, e.g. ["overdue","due","new","retry"]
  calling_priority        jsonb NOT NULL DEFAULT '["overdue","due","new","retry"]'::jsonb,
  -- { "in_progress_required": true, "converted_required": false, "lost_required": false }
  followup_rules          jsonb NOT NULL DEFAULT '{"in_progress_required": true, "converted_required": false, "lost_required": false}'::jsonb,
  -- { "flow_ids": [...]|null, "since": iso|null, "include_all": bool, "auto_future": true }
  historical_eligibility  jsonb NOT NULL DEFAULT '{"flow_ids": null, "since": null, "include_all": false, "auto_future": true}'::jsonb,
  reminder_settings       jsonb NOT NULL DEFAULT '{"enabled": false}'::jsonb,
  updated_by              uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at              timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE plus_workspace_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plus_settings_select ON plus_workspace_settings;
CREATE POLICY plus_settings_select ON plus_workspace_settings FOR SELECT
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS plus_settings_insert ON plus_workspace_settings;
CREATE POLICY plus_settings_insert ON plus_workspace_settings FOR INSERT
  WITH CHECK (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS plus_settings_update ON plus_workspace_settings;
CREATE POLICY plus_settings_update ON plus_workspace_settings FOR UPDATE
  USING (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS plus_settings_delete ON plus_workspace_settings;
CREATE POLICY plus_settings_delete ON plus_workspace_settings FOR DELETE
  USING (is_account_member(account_id, 'admin'));

-- ---------- Connected Call Form definitions ----------
CREATE TABLE IF NOT EXISTS plus_workspace_forms (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- NULL = default account form; otherwise campaign (flow) override
  flow_id     uuid REFERENCES flows(id) ON DELETE CASCADE,
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  created_by  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, flow_id)
);
CREATE INDEX IF NOT EXISTS plus_forms_account_idx ON plus_workspace_forms (account_id);
ALTER TABLE plus_workspace_forms ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plus_forms_select ON plus_workspace_forms;
CREATE POLICY plus_forms_select ON plus_workspace_forms FOR SELECT
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS plus_forms_insert ON plus_workspace_forms;
CREATE POLICY plus_forms_insert ON plus_workspace_forms FOR INSERT
  WITH CHECK (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS plus_forms_update ON plus_workspace_forms;
CREATE POLICY plus_forms_update ON plus_workspace_forms FOR UPDATE
  USING (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS plus_forms_delete ON plus_workspace_forms;
CREATE POLICY plus_forms_delete ON plus_workspace_forms FOR DELETE
  USING (is_account_member(account_id, 'admin'));

CREATE TABLE IF NOT EXISTS plus_workspace_form_fields (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  form_id      uuid NOT NULL REFERENCES plus_workspace_forms(id) ON DELETE CASCADE,
  field_key    text NOT NULL,
  label        text NOT NULL,
  field_type   text NOT NULL CHECK (field_type IN ('short_text','long_text','number','currency','dropdown','radio','checkbox','yes_no','date','datetime')),
  required     boolean NOT NULL DEFAULT false,
  placeholder  text,
  description  text,
  position     integer NOT NULL DEFAULT 0,
  options      jsonb,
  visibility   jsonb,
  archived     boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (form_id, field_key)
);
CREATE INDEX IF NOT EXISTS plus_fields_form_idx ON plus_workspace_form_fields (form_id);
ALTER TABLE plus_workspace_form_fields ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plus_fields_select ON plus_workspace_form_fields;
CREATE POLICY plus_fields_select ON plus_workspace_form_fields FOR SELECT
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS plus_fields_insert ON plus_workspace_form_fields;
CREATE POLICY plus_fields_insert ON plus_workspace_form_fields FOR INSERT
  WITH CHECK (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS plus_fields_update ON plus_workspace_form_fields;
CREATE POLICY plus_fields_update ON plus_workspace_form_fields FOR UPDATE
  USING (is_account_member(account_id, 'admin'));
DROP POLICY IF EXISTS plus_fields_delete ON plus_workspace_form_fields;
CREATE POLICY plus_fields_delete ON plus_workspace_form_fields FOR DELETE
  USING (is_account_member(account_id, 'admin'));

CREATE TABLE IF NOT EXISTS plus_workspace_form_versions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  form_id        uuid NOT NULL REFERENCES plus_workspace_forms(id) ON DELETE CASCADE,
  version_number integer NOT NULL DEFAULT 1,
  schema         jsonb NOT NULL DEFAULT '[]'::jsonb,
  published_by   uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  published_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (form_id, version_number)
);
CREATE INDEX IF NOT EXISTS plus_versions_form_idx ON plus_workspace_form_versions (form_id);
ALTER TABLE plus_workspace_form_versions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plus_versions_select ON plus_workspace_form_versions;
CREATE POLICY plus_versions_select ON plus_workspace_form_versions FOR SELECT
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS plus_versions_insert ON plus_workspace_form_versions;
CREATE POLICY plus_versions_insert ON plus_workspace_form_versions FOR INSERT
  WITH CHECK (is_account_member(account_id, 'admin'));

-- ---------- Independent lead state (one row per original lead) ----------
CREATE TABLE IF NOT EXISTS plus_workspace_lead_state (
  account_id            uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  flow_run_id           uuid NOT NULL REFERENCES flow_runs(id) ON DELETE CASCADE,
  flow_id               uuid REFERENCES flows(id) ON DELETE SET NULL,
  contact_id            uuid REFERENCES contacts(id) ON DELETE SET NULL,
  stage                 text NOT NULL DEFAULT 'in_progress' CHECK (stage IN ('in_progress','converted','lost')),
  unsuccessful_attempts integer NOT NULL DEFAULT 0,
  next_followup_at      timestamptz,
  last_disposition_id   uuid,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, flow_run_id)
);
CREATE INDEX IF NOT EXISTS plus_state_account_stage_idx ON plus_workspace_lead_state (account_id, stage);
CREATE INDEX IF NOT EXISTS plus_state_followup_idx ON plus_workspace_lead_state (account_id, next_followup_at);
ALTER TABLE plus_workspace_lead_state ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plus_state_select ON plus_workspace_lead_state;
CREATE POLICY plus_state_select ON plus_workspace_lead_state FOR SELECT
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS plus_state_insert ON plus_workspace_lead_state;
CREATE POLICY plus_state_insert ON plus_workspace_lead_state FOR INSERT
  WITH CHECK (is_account_member(account_id));
DROP POLICY IF EXISTS plus_state_update ON plus_workspace_lead_state;
CREATE POLICY plus_state_update ON plus_workspace_lead_state FOR UPDATE
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS plus_state_delete ON plus_workspace_lead_state;
CREATE POLICY plus_state_delete ON plus_workspace_lead_state FOR DELETE
  USING (is_account_member(account_id, 'admin'));

-- ---------- Dispositions (immutable history) ----------
CREATE TABLE IF NOT EXISTS plus_workspace_dispositions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id            uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  flow_run_id           uuid NOT NULL REFERENCES flow_runs(id) ON DELETE CASCADE,
  flow_id               uuid REFERENCES flows(id) ON DELETE SET NULL,
  contact_id            uuid REFERENCES contacts(id) ON DELETE SET NULL,
  agent_user_id         uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  outcome               text NOT NULL CHECK (outcome IN ('not_connected','connected')),
  reason                text,
  other_reason          text,
  stage                 text NOT NULL CHECK (stage IN ('in_progress','converted','lost')),
  followup_at           timestamptz,
  form_version_id       uuid REFERENCES plus_workspace_form_versions(id) ON DELETE SET NULL,
  answers               jsonb NOT NULL DEFAULT '{}'::jsonb,
  answers_snapshot      jsonb NOT NULL DEFAULT '[]'::jsonb,
  call_duration_seconds integer,
  dial_request_id       uuid,
  idempotency_key       text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS plus_disp_account_run_idx ON plus_workspace_dispositions (account_id, flow_run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS plus_disp_account_created_idx ON plus_workspace_dispositions (account_id, created_at DESC);
ALTER TABLE plus_workspace_dispositions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plus_disp_select ON plus_workspace_dispositions;
CREATE POLICY plus_disp_select ON plus_workspace_dispositions FOR SELECT
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS plus_disp_insert ON plus_workspace_dispositions;
CREATE POLICY plus_disp_insert ON plus_workspace_dispositions FOR INSERT
  WITH CHECK (is_account_member(account_id));
-- No UPDATE/DELETE: immutable. Admins may delete for privacy requests.
DROP POLICY IF EXISTS plus_disp_delete ON plus_workspace_dispositions;
CREATE POLICY plus_disp_delete ON plus_workspace_dispositions FOR DELETE
  USING (is_account_member(account_id, 'admin'));

-- ---------- Follow-ups (queue schedule) ----------
CREATE TABLE IF NOT EXISTS plus_workspace_followups (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  flow_run_id    uuid NOT NULL REFERENCES flow_runs(id) ON DELETE CASCADE,
  disposition_id uuid REFERENCES plus_workspace_dispositions(id) ON DELETE SET NULL,
  scheduled_at   timestamptz NOT NULL,
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','due','completed','cancelled')),
  created_by     uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS plus_follow_account_status_idx ON plus_workspace_followups (account_id, status, scheduled_at);
CREATE INDEX IF NOT EXISTS plus_follow_run_idx ON plus_workspace_followups (flow_run_id);
ALTER TABLE plus_workspace_followups ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plus_follow_select ON plus_workspace_followups;
CREATE POLICY plus_follow_select ON plus_workspace_followups FOR SELECT
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS plus_follow_insert ON plus_workspace_followups;
CREATE POLICY plus_follow_insert ON plus_workspace_followups FOR INSERT
  WITH CHECK (is_account_member(account_id));
DROP POLICY IF EXISTS plus_follow_update ON plus_workspace_followups;
CREATE POLICY plus_follow_update ON plus_workspace_followups FOR UPDATE
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS plus_follow_delete ON plus_workspace_followups;
CREATE POLICY plus_follow_delete ON plus_workspace_followups FOR DELETE
  USING (is_account_member(account_id, 'admin'));

-- ---------- Reservations (short-lived queue locks) ----------
CREATE TABLE IF NOT EXISTS plus_workspace_reservations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  flow_run_id   uuid NOT NULL REFERENCES flow_runs(id) ON DELETE CASCADE,
  agent_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  reserved_at   timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL DEFAULT (now() + interval '10 minutes'),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','released','completed','expired'))
);
CREATE INDEX IF NOT EXISTS plus_resv_account_agent_idx ON plus_workspace_reservations (account_id, agent_user_id, status);
CREATE INDEX IF NOT EXISTS plus_resv_run_idx ON plus_workspace_reservations (flow_run_id, status);
-- One active reservation per lead (prevents double-processing)
CREATE UNIQUE INDEX IF NOT EXISTS plus_resv_one_active_per_lead
  ON plus_workspace_reservations (account_id, flow_run_id)
  WHERE status = 'active';
ALTER TABLE plus_workspace_reservations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plus_resv_select ON plus_workspace_reservations;
CREATE POLICY plus_resv_select ON plus_workspace_reservations FOR SELECT
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS plus_resv_insert ON plus_workspace_reservations;
CREATE POLICY plus_resv_insert ON plus_workspace_reservations FOR INSERT
  WITH CHECK (is_account_member(account_id));
DROP POLICY IF EXISTS plus_resv_update ON plus_workspace_reservations;
CREATE POLICY plus_resv_update ON plus_workspace_reservations FOR UPDATE
  USING (is_account_member(account_id));
DROP POLICY IF EXISTS plus_resv_delete ON plus_workspace_reservations;
CREATE POLICY plus_resv_delete ON plus_workspace_reservations FOR DELETE
  USING (is_account_member(account_id, 'admin'));

-- ---------- Atomic claim helper ----------
-- Reserve the given lead if no active (non-expired) reservation exists.
-- Returns true when this caller now holds the reservation.
CREATE OR REPLACE FUNCTION claim_plus_workspace_reservation(
  p_account_id uuid,
  p_flow_run_id uuid,
  p_agent_id uuid,
  p_ttl_seconds integer DEFAULT 600
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_conflict integer;
BEGIN
  -- Expire stale actives opportunistically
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
  -- Upsert own active reservation (same agent re-claim extends TTL)
  INSERT INTO plus_workspace_reservations (account_id, flow_run_id, agent_user_id, expires_at, status)
  VALUES (p_account_id, p_flow_run_id, p_agent_id, now() + (p_ttl_seconds || ' seconds')::interval, 'active')
  ON CONFLICT (account_id, flow_run_id) WHERE status = 'active'
  DO UPDATE SET expires_at = EXCLUDED.expires_at, agent_user_id = EXCLUDED.agent_user_id, reserved_at = now()
  WHERE plus_workspace_reservations.agent_user_id = EXCLUDED.agent_user_id;
  -- Verify we hold it
  PERFORM 1 FROM plus_workspace_reservations
  WHERE account_id = p_account_id AND flow_run_id = p_flow_run_id
    AND status = 'active' AND agent_user_id = p_agent_id;
  RETURN FOUND;
END;
$$;
