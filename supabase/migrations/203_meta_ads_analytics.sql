-- ============================================================
-- 203_meta_ads_analytics.sql — Meta Ads Analytics (first release)
--
-- Read-only advertising performance caches + independent OAuth
-- connection storage. No changes to lead ingestion, Workspace,
-- Workspace Plus, CRM feedback, WhatsApp, or any existing table.
--
-- Tables:
--   meta_ads_account_connections — one row per (account, ad account),
--     dedicated ads_read OAuth token (encrypted), independent of
--     Lead Ads / CRM / WhatsApp credentials.
--   meta_ads_insights_daily     — immutable daily grain per
--     (account, ad account, date, level, object). Dashboard reads this,
--     never Meta directly.
--   meta_ads_period_cache       — period-level reach/frequency (never
--     summed from daily rows) keyed by exact reporting scope.
--   meta_ads_sync_state         — per-connection sync watermark + claim.
--   meta_ads_oauth_states/sessions — OAuth handshake (service-role only).
--
-- Authorization: OWNER-ONLY at every layer. Routes + RPCs enforce
-- account_role='owner' server-side. RLS uses
-- is_account_member(account_id,'owner'). Tokens are service-role-only:
-- no client-facing role may SELECT credential tables, owners included.
-- Dashboard data flows exclusively through the RPCs below.
--
-- Idempotent: CREATE IF NOT EXISTS / CREATE OR REPLACE + explicit
-- REVOKE/GRANT (safe to re-run). Never apply migration 198.
-- ============================================================

-- ---------- 0) Update-timestamp helper (analytics-scoped) ----------
-- Dedicated to this feature so previously installed shared helpers are
-- never modified. Identical semantics to the project convention.
CREATE OR REPLACE FUNCTION meta_ads_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ============================================================
-- 1) meta_ads_account_connections
-- ============================================================
CREATE TABLE IF NOT EXISTS public.meta_ads_account_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ad_account_id TEXT NOT NULL,
  account_name TEXT,
  currency TEXT,
  timezone TEXT,
  -- Nullable: connected rows MUST carry a usable encrypted token (enforced
  -- by CHECK below); disconnected rows store NULL so no usable token is
  -- retained. Reconnect repopulates it via a fresh OAuth grant.
  access_token TEXT,
  token_app_id TEXT,
  scopes TEXT,
  token_expiry TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected','needs_reauth','revoked')),
  last_error TEXT,
  last_synced_at TIMESTAMPTZ,
  connected_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, ad_account_id),
  CONSTRAINT meta_ads_conns_token_required_when_connected CHECK (
    status <> 'connected' OR (access_token IS NOT NULL AND access_token <> '')
  )
);
CREATE INDEX IF NOT EXISTS idx_meta_ads_conns_account ON public.meta_ads_account_connections (account_id);
DROP TRIGGER IF EXISTS trg_meta_ads_conns_updated ON public.meta_ads_account_connections;
CREATE TRIGGER trg_meta_ads_conns_updated
  BEFORE UPDATE ON public.meta_ads_account_connections
  FOR EACH ROW EXECUTE FUNCTION meta_ads_updated_at();
COMMENT ON TABLE public.meta_ads_account_connections IS 'Dedicated ads_read OAuth connections per (tenant, ad account). Tokens encrypted; service-role only. Disconnecting here never touches Lead Ads, CRM feedback or WhatsApp credentials.';
COMMENT ON COLUMN public.meta_ads_account_connections.access_token IS 'AES-256-GCM encrypted Meta user token. NEVER exposed to browser roles (see RLS: no client SELECT).';

ALTER TABLE public.meta_ads_account_connections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS meta_ads_conns_no_client_read ON public.meta_ads_account_connections;
-- No SELECT/INSERT/UPDATE/DELETE policy for anon/authenticated:
-- credential rows are service-role-only. Owner visibility is delivered
-- exclusively through the non-credential list view below.
REVOKE ALL ON TABLE public.meta_ads_account_connections FROM PUBLIC;
REVOKE ALL ON TABLE public.meta_ads_account_connections FROM anon;
REVOKE ALL ON TABLE public.meta_ads_account_connections FROM authenticated;
GRANT ALL ON TABLE public.meta_ads_account_connections TO service_role;

-- Non-credential list view for owner UI (no token column by construction).
CREATE OR REPLACE VIEW public.meta_ads_account_list AS
SELECT
  c.id, c.account_id, c.ad_account_id, c.account_name, c.currency, c.timezone,
  c.status, c.last_error, c.last_synced_at, c.token_expiry,
  (c.scopes IS NOT NULL AND c.scopes <> '') AS has_scopes,
  c.created_at, c.updated_at
FROM public.meta_ads_account_connections c;
-- No client access at all: the API serves this projection through
-- service-role reads with an explicit account filter. Direct client
-- queries fail closed (permission denied, no rows ever leak).
REVOKE ALL ON TABLE public.meta_ads_account_list FROM PUBLIC;
REVOKE ALL ON TABLE public.meta_ads_account_list FROM anon;
REVOKE ALL ON TABLE public.meta_ads_account_list FROM authenticated;
GRANT SELECT ON TABLE public.meta_ads_account_list TO service_role;
ALTER VIEW public.meta_ads_account_list SET (security_invoker = true);

-- ============================================================
-- 2) meta_ads_insights_daily
-- ============================================================
CREATE TABLE IF NOT EXISTS public.meta_ads_insights_daily (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ad_account_id TEXT NOT NULL,
  date_start DATE NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('account','campaign','adset','ad')),
  object_id TEXT NOT NULL,
  object_name TEXT,
  spend NUMERIC,
  impressions INTEGER,
  reach INTEGER,
  frequency NUMERIC,
  clicks INTEGER,
  ctr NUMERIC,
  cpc NUMERIC,
  cpm NUMERIC,
  inline_link_clicks INTEGER,
  inline_link_click_ctr NUMERIC,
  cost_per_inline_link_click NUMERIC,
  leads_onsite INTEGER,
  leads_website INTEGER,
  leads_total INTEGER,
  cost_per_lead NUMERIC,
  actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  cost_per_action_type JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Deterministic, non-null reporting-configuration key. Reads and writes
  -- must use this exact value so different configurations can never mix.
  -- Encoding: v1, 7-day click + 1-day view attribution, conversion-time
  -- action reporting (Meta defaults). A future configuration change
  -- requires a new key (and migration), never silent reuse of this one.
  -- Currency/timezone context rides on dedicated columns, not the key.
  attribution TEXT NOT NULL DEFAULT 'att7d_click_1d_view',
  currency TEXT,
  timezone TEXT,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, ad_account_id, date_start, level, object_id, attribution)
);
CREATE INDEX IF NOT EXISTS idx_meta_ads_daily_account_date ON public.meta_ads_insights_daily (account_id, ad_account_id, date_start DESC);
CREATE INDEX IF NOT EXISTS idx_meta_ads_daily_level_object ON public.meta_ads_insights_daily (account_id, level, date_start DESC);
DROP TRIGGER IF EXISTS trg_meta_ads_daily_updated ON public.meta_ads_insights_daily;
CREATE TRIGGER trg_meta_ads_daily_updated
  BEFORE UPDATE ON public.meta_ads_insights_daily
  FOR EACH ROW EXECUTE FUNCTION meta_ads_updated_at();
COMMENT ON TABLE public.meta_ads_insights_daily IS 'Read-only Insights cache. NULL metric = Meta omitted it (not zero). Reach/frequency are per-row as returned for that exact scope; period totals come from meta_ads_period_cache, never summed here.';

ALTER TABLE public.meta_ads_insights_daily ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS meta_ads_daily_owner_select ON public.meta_ads_insights_daily;
CREATE POLICY meta_ads_daily_owner_select ON public.meta_ads_insights_daily FOR SELECT
  USING (is_account_member(account_id, 'owner'));
-- No client INSERT/UPDATE/DELETE: service-role sync only.
REVOKE ALL ON TABLE public.meta_ads_insights_daily FROM PUBLIC;
REVOKE ALL ON TABLE public.meta_ads_insights_daily FROM anon;
GRANT SELECT ON TABLE public.meta_ads_insights_daily TO authenticated;
-- Sync worker writes through the service role (never impersonates a user).
GRANT ALL ON TABLE public.meta_ads_insights_daily TO service_role;

-- ============================================================
-- 3) meta_ads_period_cache
-- ============================================================
CREATE TABLE IF NOT EXISTS public.meta_ads_period_cache (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ad_account_id TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('account','campaign')),
  object_id TEXT NOT NULL,
  date_from DATE NOT NULL,
  date_to DATE NOT NULL,
  -- Same deterministic key contract as the daily cache (see above).
  attribution TEXT NOT NULL DEFAULT 'att7d_click_1d_view',
  spend NUMERIC,
  impressions INTEGER,
  reach INTEGER,
  frequency NUMERIC,
  clicks INTEGER,
  leads_onsite INTEGER,
  leads_website INTEGER,
  leads_total INTEGER,
  cost_per_lead NUMERIC,
  currency TEXT,
  timezone TEXT,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, ad_account_id, level, object_id, date_from, date_to, attribution)
);
CREATE INDEX IF NOT EXISTS idx_meta_ads_period_lookup ON public.meta_ads_period_cache (account_id, ad_account_id, level, date_from, date_to);
DROP TRIGGER IF EXISTS trg_meta_ads_period_updated ON public.meta_ads_period_cache;
CREATE TRIGGER trg_meta_ads_period_updated
  BEFORE UPDATE ON public.meta_ads_period_cache
  FOR EACH ROW EXECUTE FUNCTION meta_ads_updated_at();
COMMENT ON TABLE public.meta_ads_period_cache IS 'Period-level reach/frequency (and period totals) from dedicated period Insights calls. Never computed by summing daily rows.';

ALTER TABLE public.meta_ads_period_cache ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS meta_ads_period_owner_select ON public.meta_ads_period_cache;
CREATE POLICY meta_ads_period_owner_select ON public.meta_ads_period_cache FOR SELECT
  USING (is_account_member(account_id, 'owner'));
REVOKE ALL ON TABLE public.meta_ads_period_cache FROM PUBLIC;
REVOKE ALL ON TABLE public.meta_ads_period_cache FROM anon;
GRANT SELECT ON TABLE public.meta_ads_period_cache TO authenticated;
GRANT ALL ON TABLE public.meta_ads_period_cache TO service_role;

-- ============================================================
-- 4) meta_ads_sync_state
-- ============================================================
CREATE TABLE IF NOT EXISTS public.meta_ads_sync_state (
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ad_account_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','succeeded','failed','disabled')),
  cursor_date_start DATE,
  window_days INTEGER NOT NULL DEFAULT 37,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 8,
  next_run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at TIMESTAMPTZ,
  claimed_by TEXT,
  last_success_at TIMESTAMPTZ,
  last_manual_at TIMESTAMPTZ,
  last_error TEXT,
  -- Explicitly requested range for the next/current run (manual refresh with
  -- a custom range). NULL = default trailing window. Consumed on claim.
  sync_from DATE,
  sync_to DATE,
  -- Coverage of the last COMPLETE successful sync. The dashboard uses this
  -- to distinguish genuine zero activity (range within coverage) from
  -- never-synced ranges (show pending/N-A, never zeros as facts).
  last_covered_from DATE,
  last_covered_to DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, ad_account_id)
);
CREATE INDEX IF NOT EXISTS idx_meta_ads_sync_due ON public.meta_ads_sync_state (next_run_at)
  WHERE status IN ('pending','failed') AND claimed_at IS NULL;
-- Idempotent guards: if this file is ever re-run after a partial apply,
-- these add any columns a previous revision may have missed.
ALTER TABLE public.meta_ads_sync_state ADD COLUMN IF NOT EXISTS sync_from DATE;
ALTER TABLE public.meta_ads_sync_state ADD COLUMN IF NOT EXISTS sync_to DATE;
ALTER TABLE public.meta_ads_sync_state ADD COLUMN IF NOT EXISTS last_covered_from DATE;
ALTER TABLE public.meta_ads_sync_state ADD COLUMN IF NOT EXISTS last_covered_to DATE;
ALTER TABLE public.meta_ads_sync_state ADD COLUMN IF NOT EXISTS last_manual_at TIMESTAMPTZ;
DROP TRIGGER IF EXISTS trg_meta_ads_sync_updated ON public.meta_ads_sync_state;
CREATE TRIGGER trg_meta_ads_sync_updated
  BEFORE UPDATE ON public.meta_ads_sync_state
  FOR EACH ROW EXECUTE FUNCTION meta_ads_updated_at();
COMMENT ON TABLE public.meta_ads_sync_state IS 'Sync watermark + claim row per (tenant, ad account). Claimed with UPDATE ... WHERE PK AND (claimed_at IS NULL OR stale) AND status IN (pending,failed) AND next_run_at <= now().';

ALTER TABLE public.meta_ads_sync_state ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS meta_ads_sync_owner_select ON public.meta_ads_sync_state;
CREATE POLICY meta_ads_sync_owner_select ON public.meta_ads_sync_state FOR SELECT
  USING (is_account_member(account_id, 'owner'));
-- Writes are service-role only (sync worker / owner-gated API via service client).
REVOKE ALL ON TABLE public.meta_ads_sync_state FROM PUBLIC;
REVOKE ALL ON TABLE public.meta_ads_sync_state FROM anon;
REVOKE ALL ON TABLE public.meta_ads_sync_state FROM authenticated;
GRANT ALL ON TABLE public.meta_ads_sync_state TO service_role;

-- Connection generation for ABA protection: bumped on every (re)connect
-- and on disconnect. The claim records the generation; publication
-- succeeds only when the live generation still matches inside the same
-- transaction that writes the cache.
ALTER TABLE public.meta_ads_account_connections ADD COLUMN IF NOT EXISTS generation INTEGER NOT NULL DEFAULT 1;
ALTER TABLE public.meta_ads_sync_state ADD COLUMN IF NOT EXISTS claim_generation INTEGER;

-- ============================================================
-- 4b) Atomic claim + fenced publication (service-role only)
-- ============================================================
-- claim_meta_ads_sync: single-statement atomic claim. Concurrent workers
-- serialize on the row lock; the loser re-evaluates the WHERE clause and
-- claims nothing. Only 'connected' connections with due jobs are claimed.
-- The live connection generation is recorded on the claim for ABA checks.
CREATE OR REPLACE FUNCTION claim_meta_ads_sync(p_claimed_by text)
RETURNS TABLE (
  o_account_id uuid, o_ad_account_id text, o_run_id text,
  o_from date, o_to date, o_generation integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_run text;
  v_cutoff timestamptz;
  v_a uuid;
  v_b text;
  v_f date;
  v_t date;
  v_g integer;
BEGIN
  IF p_claimed_by IS NULL OR btrim(p_claimed_by) = '' THEN RETURN; END IF;
  v_run := btrim(p_claimed_by) || '-' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSMS')
    || '-' || substr(md5(random()::text), 1, 8);
  v_cutoff := now() - interval '10 minutes';

  -- Single-row locking SELECT (same-transaction row lock): concurrent
  -- workers serialize here; the loser skips the locked row and claims
  -- nothing when no other due row exists. Only 'connected' connections.
  -- Pass 1: due pending jobs.
  SELECT s.account_id, s.ad_account_id, s.sync_from, s.sync_to, c.generation
    INTO v_a, v_b, v_f, v_t, v_g
  FROM public.meta_ads_sync_state s
  JOIN public.meta_ads_account_connections c
    ON c.account_id = s.account_id AND c.ad_account_id = s.ad_account_id
  WHERE c.status = 'connected'
    AND s.status = 'pending' AND s.next_run_at <= now()
    AND (s.claimed_at IS NULL OR s.claimed_at < v_cutoff)
  ORDER BY s.next_run_at ASC
  LIMIT 1
  FOR UPDATE OF s SKIP LOCKED;
  IF FOUND THEN
    UPDATE public.meta_ads_sync_state s SET
      status = 'running', claimed_at = now(), claimed_by = v_run,
      claim_generation = v_g, updated_at = now()
    WHERE s.account_id = v_a AND s.ad_account_id = v_b;
    o_account_id := v_a; o_ad_account_id := v_b; o_run_id := v_run;
    o_from := v_f; o_to := v_t; o_generation := v_g;
    RETURN NEXT;
    RETURN;
  END IF;

  -- Pass 2: due failed jobs (bounded backoff reached).
  SELECT s.account_id, s.ad_account_id, s.sync_from, s.sync_to, c.generation
    INTO v_a, v_b, v_f, v_t, v_g
  FROM public.meta_ads_sync_state s
  JOIN public.meta_ads_account_connections c
    ON c.account_id = s.account_id AND c.ad_account_id = s.ad_account_id
  WHERE c.status = 'connected'
    AND s.status = 'failed' AND s.next_run_at <= now()
    AND (s.claimed_at IS NULL OR s.claimed_at < v_cutoff)
  ORDER BY s.next_run_at ASC
  LIMIT 1
  FOR UPDATE OF s SKIP LOCKED;
  IF FOUND THEN
    UPDATE public.meta_ads_sync_state s SET
      status = 'running', claimed_at = now(), claimed_by = v_run,
      claim_generation = v_g, updated_at = now()
    WHERE s.account_id = v_a AND s.ad_account_id = v_b;
    o_account_id := v_a; o_ad_account_id := v_b; o_run_id := v_run;
    o_from := v_f; o_to := v_t; o_generation := v_g;
    RETURN NEXT;
    RETURN;
  END IF;

  -- Pass 3: stale running claims (crashed worker): claimed but expired.
  SELECT s.account_id, s.ad_account_id, s.sync_from, s.sync_to, c.generation
    INTO v_a, v_b, v_f, v_t, v_g
  FROM public.meta_ads_sync_state s
  JOIN public.meta_ads_account_connections c
    ON c.account_id = s.account_id AND c.ad_account_id = s.ad_account_id
  WHERE c.status = 'connected'
    AND s.status = 'running' AND s.claimed_at IS NOT NULL AND s.claimed_at < v_cutoff
  ORDER BY s.next_run_at ASC
  LIMIT 1
  FOR UPDATE OF s SKIP LOCKED;
  IF FOUND THEN
    UPDATE public.meta_ads_sync_state s SET
      status = 'running', claimed_at = now(), claimed_by = v_run,
      claim_generation = v_g, attempts = s.attempts + 1, updated_at = now()
    WHERE s.account_id = v_a AND s.ad_account_id = v_b;
    o_account_id := v_a; o_ad_account_id := v_b; o_run_id := v_run;
    o_from := v_f; o_to := v_t; o_generation := v_g;
    RETURN NEXT;
    RETURN;
  END IF;
  RETURN;
END;
$$;
REVOKE ALL ON FUNCTION claim_meta_ads_sync(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION claim_meta_ads_sync(text) FROM anon;
REVOKE ALL ON FUNCTION claim_meta_ads_sync(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION claim_meta_ads_sync(text) TO service_role;

-- publish_meta_ads_cache: transactional, claim-fenced range replacement.
-- Worker ownership (status='running' AND claimed_by=p_run_id) and the
-- connection generation are validated on locked rows INSIDE the same
-- transaction that deletes/re-inserts the cache, so a disconnected,
-- expired or replaced worker can never publish stale data. A failed
-- replacement rolls back entirely (previous complete snapshot preserved).
-- A successful empty report (empty arrays) deletes the synced scope so it
-- supersedes previous non-zero figures; all other ranges/objects are
-- untouched (no historical wipe).
CREATE OR REPLACE FUNCTION publish_meta_ads_cache(
  p_account_id uuid,
  p_ad_account_id text,
  p_run_id text,
  p_from date,
  p_to date,
  p_daily jsonb DEFAULT '[]'::jsonb,
  p_period jsonb DEFAULT '[]'::jsonb,
  p_campaigns jsonb DEFAULT '[]'::jsonb
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_status text;
  v_claimed_by text;
  v_claim_gen integer;
  v_conn_status text;
  v_conn_gen integer;
  v_att constant text := 'att7d_click_1d_view';
BEGIN
  IF p_account_id IS NULL OR p_ad_account_id IS NULL OR btrim(p_ad_account_id) = '' THEN
    RAISE EXCEPTION 'invalid scope' USING ERRCODE = 'P0001';
  END IF;
  IF p_run_id IS NULL OR btrim(p_run_id) = '' THEN
    RAISE EXCEPTION 'stale worker' USING ERRCODE = 'P0001';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to OR (p_to - p_from) > 400 THEN
    RAISE EXCEPTION 'invalid range' USING ERRCODE = 'P0001';
  END IF;

  SELECT s.status, s.claimed_by, s.claim_generation
    INTO v_status, v_claimed_by, v_claim_gen
  FROM public.meta_ads_sync_state s
  WHERE s.account_id = p_account_id AND s.ad_account_id = p_ad_account_id
  FOR UPDATE;
  IF NOT FOUND OR v_status <> 'running' OR v_claimed_by IS NULL OR v_claimed_by <> p_run_id THEN
    RAISE EXCEPTION 'stale worker' USING ERRCODE = 'P0001';
  END IF;

  SELECT c.status, c.generation
    INTO v_conn_status, v_conn_gen
  FROM public.meta_ads_account_connections c
  WHERE c.account_id = p_account_id AND c.ad_account_id = p_ad_account_id
  FOR UPDATE;
  IF NOT FOUND OR v_conn_status <> 'connected' OR v_conn_gen IS NULL
     OR v_claim_gen IS NULL OR v_conn_gen <> v_claim_gen THEN
    RAISE EXCEPTION 'connection changed' USING ERRCODE = 'P0001';
  END IF;

  -- Daily range replacement for the synced grain only.
  DELETE FROM public.meta_ads_insights_daily d
  WHERE d.account_id = p_account_id AND d.ad_account_id = p_ad_account_id
    AND d.level IN ('account', 'campaign')
    AND d.date_start >= p_from AND d.date_start <= p_to
    AND d.attribution = v_att;
  IF p_daily IS NOT NULL AND jsonb_typeof(p_daily) = 'array' AND jsonb_array_length(p_daily) > 0 THEN
    INSERT INTO public.meta_ads_insights_daily (
      account_id, ad_account_id, date_start, level, object_id, object_name,
      spend, impressions, reach, frequency, clicks, ctr, cpc, cpm,
      inline_link_clicks, inline_link_click_ctr, cost_per_inline_link_click,
      leads_onsite, leads_website, leads_total, cost_per_lead,
      actions, cost_per_action_type, attribution, currency, timezone, fetched_at
    )
    SELECT
      p_account_id, p_ad_account_id,
      (r.date_start)::date, (r.level)::text, (r.object_id)::text, (r.object_name)::text,
      (r.spend)::numeric, (r.impressions)::integer, (r.reach)::integer, (r.frequency)::numeric,
      (r.clicks)::integer, (r.ctr)::numeric, (r.cpc)::numeric, (r.cpm)::numeric,
      (r.inline_link_clicks)::integer, (r.inline_link_click_ctr)::numeric, (r.cost_per_inline_link_click)::numeric,
      (r.leads_onsite)::integer, (r.leads_website)::integer, (r.leads_total)::integer, (r.cost_per_lead)::numeric,
      COALESCE((r.actions)::jsonb, '[]'::jsonb), COALESCE((r.cost_per_action_type)::jsonb, '[]'::jsonb),
      v_att, (r.currency)::text, (r.timezone)::text, now()
    FROM jsonb_to_recordset(p_daily) AS r(
      date_start text, level text, object_id text, object_name text,
      spend numeric, impressions integer, reach integer, frequency numeric,
      clicks integer, ctr numeric, cpc numeric, cpm numeric,
      inline_link_clicks integer, inline_link_click_ctr numeric, cost_per_inline_link_click numeric,
      leads_onsite integer, leads_website integer, leads_total integer, cost_per_lead numeric,
      actions jsonb, cost_per_action_type jsonb, currency text, timezone text
    );
  END IF;

  -- Period exact-scope replacement.
  DELETE FROM public.meta_ads_period_cache p
  WHERE p.account_id = p_account_id AND p.ad_account_id = p_ad_account_id
    AND p.level IN ('account', 'campaign')
    AND p.date_from = p_from AND p.date_to = p_to
    AND p.attribution = v_att;
  IF p_period IS NOT NULL AND jsonb_typeof(p_period) = 'array' AND jsonb_array_length(p_period) > 0 THEN
    INSERT INTO public.meta_ads_period_cache (
      account_id, ad_account_id, level, object_id, date_from, date_to, attribution,
      spend, impressions, reach, frequency, clicks,
      leads_onsite, leads_website, leads_total, cost_per_lead,
      currency, timezone, fetched_at
    )
    SELECT
      p_account_id, p_ad_account_id,
      (r.level)::text, (r.object_id)::text, p_from, p_to, v_att,
      (r.spend)::numeric, (r.impressions)::integer, (r.reach)::integer, (r.frequency)::numeric, (r.clicks)::integer,
      (r.leads_onsite)::integer, (r.leads_website)::integer, (r.leads_total)::integer, (r.cost_per_lead)::numeric,
      (r.currency)::text, (r.timezone)::text, now()
    FROM jsonb_to_recordset(p_period) AS r(
      level text, object_id text,
      spend numeric, impressions integer, reach integer, frequency numeric, clicks integer,
      leads_onsite integer, leads_website integer, leads_total integer, cost_per_lead numeric,
      currency text, timezone text
    );
  END IF;

  -- Campaign metadata snapshot (best-effort content, fenced write).
  IF p_campaigns IS NOT NULL AND jsonb_typeof(p_campaigns) = 'array' AND jsonb_array_length(p_campaigns) > 0 THEN
    INSERT INTO public.meta_ads_campaigns (
      account_id, ad_account_id, campaign_id, name, status, effective_status,
      objective, daily_budget, lifetime_budget, start_time, stop_time, fetched_at
    )
    SELECT
      p_account_id, p_ad_account_id,
      (r.campaign_id)::text, (r.name)::text, (r.status)::text, (r.effective_status)::text,
      (r.objective)::text, (r.daily_budget)::numeric, (r.lifetime_budget)::numeric,
      (r.start_time)::timestamptz, (r.stop_time)::timestamptz, now()
    FROM jsonb_to_recordset(p_campaigns) AS r(
      campaign_id text, name text, status text, effective_status text,
      objective text, daily_budget numeric, lifetime_budget numeric,
      start_time timestamptz, stop_time timestamptz
    )
    ON CONFLICT (account_id, ad_account_id, campaign_id) DO UPDATE SET
      name = EXCLUDED.name, status = EXCLUDED.status,
      effective_status = EXCLUDED.effective_status, objective = EXCLUDED.objective,
      daily_budget = EXCLUDED.daily_budget, lifetime_budget = EXCLUDED.lifetime_budget,
      start_time = EXCLUDED.start_time, stop_time = EXCLUDED.stop_time,
      fetched_at = EXCLUDED.fetched_at, updated_at = now();
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION publish_meta_ads_cache(uuid, text, text, date, date, jsonb, jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION publish_meta_ads_cache(uuid, text, text, date, date, jsonb, jsonb, jsonb) FROM anon;
REVOKE ALL ON FUNCTION publish_meta_ads_cache(uuid, text, text, date, date, jsonb, jsonb, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION publish_meta_ads_cache(uuid, text, text, date, date, jsonb, jsonb, jsonb) TO service_role;

-- ============================================================
-- 5) OAuth handshake tables (service-role only)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.meta_ads_oauth_states (
  state_hash TEXT PRIMARY KEY,
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.meta_ads_oauth_states ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.meta_ads_oauth_states FROM PUBLIC;
REVOKE ALL ON TABLE public.meta_ads_oauth_states FROM anon;
REVOKE ALL ON TABLE public.meta_ads_oauth_states FROM authenticated;
GRANT ALL ON TABLE public.meta_ads_oauth_states TO service_role;

CREATE TABLE IF NOT EXISTS public.meta_ads_oauth_sessions (
  account_id UUID PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  access_token TEXT NOT NULL,
  token_expiry TIMESTAMPTZ,
  scopes TEXT,
  meta_user_id TEXT,
  meta_user_name TEXT,
  ad_accounts JSONB NOT NULL DEFAULT '[]'::jsonb,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.meta_ads_oauth_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.meta_ads_oauth_sessions FROM PUBLIC;
REVOKE ALL ON TABLE public.meta_ads_oauth_sessions FROM anon;
REVOKE ALL ON TABLE public.meta_ads_oauth_sessions FROM authenticated;
GRANT ALL ON TABLE public.meta_ads_oauth_sessions TO service_role;

-- ============================================================
-- 5) meta_ads_campaigns — campaign metadata snapshot
-- ============================================================
CREATE TABLE IF NOT EXISTS public.meta_ads_campaigns (
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ad_account_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  name TEXT,
  status TEXT,
  effective_status TEXT,
  objective TEXT,
  daily_budget NUMERIC,
  lifetime_budget NUMERIC,
  start_time TIMESTAMPTZ,
  stop_time TIMESTAMPTZ,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, ad_account_id, campaign_id)
);
CREATE INDEX IF NOT EXISTS idx_meta_ads_campaigns_lookup ON public.meta_ads_campaigns (account_id, ad_account_id);
DROP TRIGGER IF EXISTS trg_meta_ads_campaigns_updated ON public.meta_ads_campaigns;
CREATE TRIGGER trg_meta_ads_campaigns_updated
  BEFORE UPDATE ON public.meta_ads_campaigns
  FOR EACH ROW EXECUTE FUNCTION meta_ads_updated_at();
COMMENT ON TABLE public.meta_ads_campaigns IS 'Campaign metadata (name, status, objective, budgets) refreshed by sync. Delivery truth is effective_status.';

ALTER TABLE public.meta_ads_campaigns ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS meta_ads_campaigns_owner_select ON public.meta_ads_campaigns;
CREATE POLICY meta_ads_campaigns_owner_select ON public.meta_ads_campaigns FOR SELECT
  USING (is_account_member(account_id, 'owner'));
-- No client writes: service-role sync only.
REVOKE ALL ON TABLE public.meta_ads_campaigns FROM PUBLIC;
REVOKE ALL ON TABLE public.meta_ads_campaigns FROM anon;
REVOKE ALL ON TABLE public.meta_ads_campaigns FROM authenticated;
GRANT SELECT ON TABLE public.meta_ads_campaigns TO authenticated;
-- Sync worker writes through the service role (never impersonates a user).
GRANT ALL ON TABLE public.meta_ads_campaigns TO service_role;

-- ============================================================
-- 6) Dashboard RPCs (owner-only, server-derived tenant)
-- ============================================================

-- Overview KPIs for an ad account + date range (account-local dates).
CREATE OR REPLACE FUNCTION get_meta_ads_overview(
  p_ad_account_id text,
  p_from date,
  p_to date,
  p_campaign_id text DEFAULT NULL
)
RETURNS TABLE (
  spend numeric, leads_onsite bigint, leads_website bigint, leads_total bigint,
  cost_per_lead numeric, impressions bigint, reach_total bigint, frequency numeric,
  cpm numeric, clicks_all bigint, ctr_all numeric, cpc_all numeric,
  link_clicks bigint, link_ctr numeric, link_cpc numeric,
  currency text, timezone text, last_synced_at timestamptz, campaigns integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_obj text;
  -- Canonical reporting configuration. Both writes (sync engine) and all
  -- reads below pin this exact value so configurations can never mix.
  -- A new configuration requires a new key (and migration), never reuse.
  v_attribution constant text := 'att7d_click_1d_view';
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RETURN; END IF;
  IF v_role IS NULL OR v_role <> 'owner' THEN RETURN; END IF;
  IF p_ad_account_id IS NULL OR btrim(p_ad_account_id) = '' THEN RETURN; END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN RETURN; END IF;
  IF (p_to - p_from) > 400 THEN RETURN; END IF;
  -- Tenant ownership of the requested ad account (fail closed, no oracle).
  PERFORM 1 FROM public.meta_ads_account_connections c
  WHERE c.account_id = v_account AND c.ad_account_id = p_ad_account_id;
  IF NOT FOUND THEN RETURN; END IF;
  v_obj := CASE WHEN p_campaign_id IS NULL OR btrim(p_campaign_id) = '' THEN NULL ELSE p_campaign_id END;
  IF v_obj IS NOT NULL THEN
    PERFORM 1 FROM public.meta_ads_insights_daily d
    WHERE d.account_id = v_account AND d.ad_account_id = p_ad_account_id
      AND d.level = 'campaign' AND d.object_id = v_obj
      AND d.attribution = v_attribution LIMIT 1;
    IF NOT FOUND THEN
      -- Campaign with no synced rows yet: still validate it belongs to scope
      -- via metadata table when present, else return empty (no leak).
      RETURN;
    END IF;
  END IF;

  RETURN QUERY
  WITH scoped AS (
    -- Account-wide overview reads ACCOUNT-level rows (exact per-day math).
    -- A campaign filter reads that campaign's rows only. Never aggregate
    -- campaign rows into the account view (different reporting levels).
    SELECT d.*
    FROM public.meta_ads_insights_daily d
    WHERE d.account_id = v_account
      AND d.ad_account_id = p_ad_account_id
      AND d.level = CASE WHEN v_obj IS NULL THEN 'account' ELSE 'campaign' END
      AND (v_obj IS NULL OR d.object_id = v_obj)
      AND (v_obj IS NOT NULL OR d.object_id = p_ad_account_id)
      AND d.date_start >= p_from AND d.date_start <= p_to
      AND d.attribution = v_attribution
  ),
  campcount AS (
    SELECT COUNT(DISTINCT d.object_id)::integer AS n
    FROM public.meta_ads_insights_daily d
    WHERE d.account_id = v_account
      AND d.ad_account_id = p_ad_account_id
      AND d.level = 'campaign'
      AND d.date_start >= p_from AND d.date_start <= p_to
      AND d.attribution = v_attribution
  ),
  per AS (
    -- Missing metrics stay NULL (never zero): SUM ignores NULL inputs and
    -- returns NULL when no known value exists. Only Meta-confirmed zeros
    -- (explicit 0 rows) aggregate to 0. Ratios additionally require every
    -- input to be known — never computed from unknown values.
    SELECT
      SUM(s.spend) AS t_spend,
      SUM(s.impressions)::bigint AS t_impr,
      SUM(s.clicks)::bigint AS t_clicks,
      SUM(s.inline_link_clicks)::bigint AS t_link,
      SUM(s.leads_onsite)::bigint AS t_onsite,
      SUM(s.leads_website)::bigint AS t_web,
      SUM(s.leads_total)::bigint AS t_total,
      (SELECT n FROM campcount) AS t_camps,
      MAX(s.currency) AS t_cur,
      MAX(s.timezone) AS t_tz,
      MAX(s.fetched_at) AS t_sync
    FROM scoped s
  ),
  pr AS (
    SELECT p.reach AS p_reach, p.frequency AS p_frequency
    FROM public.meta_ads_period_cache p
    WHERE p.account_id = v_account
      AND p.ad_account_id = p_ad_account_id
      AND p.level = CASE WHEN v_obj IS NULL THEN 'account' ELSE 'campaign' END
      AND p.object_id = CASE WHEN v_obj IS NULL THEN p_ad_account_id ELSE v_obj END
      AND p.date_from = p_from AND p.date_to = p_to
      AND p.attribution = v_attribution
    ORDER BY p.fetched_at DESC
    LIMIT 1
  )
  SELECT
    per.t_spend,
    per.t_onsite, per.t_web, per.t_total,
    -- CPL denominator is ALWAYS On-Meta Leads (onsite), never the aggregate
    -- total: with website conversions present, spend/total would understate CPL.
    -- Every input must be known: unknown spend or unknown onsite => NULL.
    CASE WHEN per.t_onsite IS NOT NULL AND per.t_onsite > 0 AND per.t_spend IS NOT NULL
      THEN per.t_spend / per.t_onsite ELSE NULL END,
    per.t_impr,
    (SELECT pr.p_reach FROM pr)::bigint,
    (SELECT pr.p_frequency FROM pr),
    CASE WHEN per.t_impr IS NOT NULL AND per.t_impr > 0 AND per.t_spend IS NOT NULL
      THEN per.t_spend / per.t_impr * 1000 ELSE NULL END,
    per.t_clicks,
    CASE WHEN per.t_impr IS NOT NULL AND per.t_impr > 0 AND per.t_clicks IS NOT NULL
      THEN per.t_clicks::numeric / per.t_impr * 100 ELSE NULL END,
    CASE WHEN per.t_clicks IS NOT NULL AND per.t_clicks > 0 AND per.t_spend IS NOT NULL
      THEN per.t_spend / per.t_clicks ELSE NULL END,
    per.t_link,
    CASE WHEN per.t_impr IS NOT NULL AND per.t_impr > 0 AND per.t_link IS NOT NULL
      THEN per.t_link::numeric / per.t_impr * 100 ELSE NULL END,
    CASE WHEN per.t_link IS NOT NULL AND per.t_link > 0 AND per.t_spend IS NOT NULL
      THEN per.t_spend / per.t_link ELSE NULL END,
    per.t_cur, per.t_tz, per.t_sync, per.t_camps
  FROM per;
END;
$$;
REVOKE ALL ON FUNCTION get_meta_ads_overview(text, date, date, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_meta_ads_overview(text, date, date, text) FROM anon;
GRANT EXECUTE ON FUNCTION get_meta_ads_overview(text, date, date, text) TO authenticated;

-- Daily series (account-local dates) for charts.
CREATE OR REPLACE FUNCTION get_meta_ads_daily(
  p_ad_account_id text,
  p_from date,
  p_to date,
  p_campaign_id text DEFAULT NULL
)
RETURNS TABLE (
  day date, spend numeric, leads_onsite bigint, cost_per_lead numeric,
  impressions bigint, reach bigint, frequency numeric
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_obj text;
  v_attribution constant text := 'att7d_click_1d_view';
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RETURN; END IF;
  IF v_role IS NULL OR v_role <> 'owner' THEN RETURN; END IF;
  IF p_ad_account_id IS NULL OR btrim(p_ad_account_id) = '' THEN RETURN; END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN RETURN; END IF;
  IF (p_to - p_from) > 400 THEN RETURN; END IF;
  PERFORM 1 FROM public.meta_ads_account_connections c
  WHERE c.account_id = v_account AND c.ad_account_id = p_ad_account_id;
  IF NOT FOUND THEN RETURN; END IF;
  v_obj := CASE WHEN p_campaign_id IS NULL OR btrim(p_campaign_id) = '' THEN NULL ELSE p_campaign_id END;

  RETURN QUERY
  -- Exact Meta-computed rows: account grain when unfiltered, campaign
  -- grain when filtered. Reach/frequency are NEVER summed across rows.
  -- Volume + CPL use On-Meta Leads (onsite) exclusively. Missing per-day
  -- metrics stay NULL (N/A): confirmed zeros (explicit 0) pass through as 0.
  SELECT
    d.date_start,
    d.spend,
    d.leads_onsite::bigint,
    CASE WHEN d.leads_onsite IS NOT NULL AND d.leads_onsite > 0 AND d.spend IS NOT NULL
      THEN d.spend / d.leads_onsite ELSE NULL END,
    d.impressions::bigint,
    d.reach::bigint,
    d.frequency
  FROM public.meta_ads_insights_daily d
  WHERE d.account_id = v_account
    AND d.ad_account_id = p_ad_account_id
    AND d.level = CASE WHEN v_obj IS NULL THEN 'account' ELSE 'campaign' END
    AND (v_obj IS NULL OR d.object_id = v_obj)
    AND (v_obj IS NOT NULL OR d.object_id = p_ad_account_id)
    AND d.date_start >= p_from AND d.date_start <= p_to
    AND d.attribution = v_attribution
  ORDER BY d.date_start ASC;
END;
$$;
REVOKE ALL ON FUNCTION get_meta_ads_daily(text, date, date, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_meta_ads_daily(text, date, date, text) FROM anon;
GRANT EXECUTE ON FUNCTION get_meta_ads_daily(text, date, date, text) TO authenticated;

-- Campaign table (server pagination + sorting).
CREATE OR REPLACE FUNCTION get_meta_ads_campaigns(
  p_ad_account_id text,
  p_from date,
  p_to date,
  p_search text DEFAULT NULL,
  p_sort text DEFAULT 'spend',
  p_dir text DEFAULT 'desc',
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 25
)
RETURNS TABLE (
  campaign_id text, campaign_name text, status text,
  spend numeric, leads_onsite bigint, cost_per_lead numeric,
  impressions bigint, reach bigint, frequency numeric, cpm numeric,
  link_clicks bigint, link_ctr numeric, link_cpc numeric,
  total_count bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_search text;
  v_sort text;
  v_dir text;
  v_page integer;
  v_page_size integer;
  v_offset integer;
  v_attribution constant text := 'att7d_click_1d_view';
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RETURN; END IF;
  IF v_role IS NULL OR v_role <> 'owner' THEN RETURN; END IF;
  IF p_ad_account_id IS NULL OR btrim(p_ad_account_id) = '' THEN RETURN; END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN RETURN; END IF;
  IF (p_to - p_from) > 400 THEN RETURN; END IF;
  PERFORM 1 FROM public.meta_ads_account_connections c
  WHERE c.account_id = v_account AND c.ad_account_id = p_ad_account_id;
  IF NOT FOUND THEN RETURN; END IF;
  v_search := NULLIF(btrim(COALESCE(p_search, '')), '');
  v_sort := CASE WHEN p_sort IN ('spend','leads_onsite','cost_per_lead','campaign_name') THEN p_sort ELSE 'spend' END;
  v_dir := CASE WHEN lower(COALESCE(p_dir, 'desc')) = 'asc' THEN 'asc' ELSE 'desc' END;
  v_page := LEAST(GREATEST(COALESCE(p_page, 1), 1), 10000);
  v_page_size := LEAST(GREATEST(COALESCE(p_page_size, 25), 1), 100);
  v_offset := (v_page - 1) * v_page_size;

  RETURN QUERY
  WITH agg AS (
    SELECT
      d.object_id AS aid,
      COALESCE(MAX(m.name), MAX(d.object_name)) AS aname,
      -- Delivery truth is effective_status; fall back to status, then unknown.
      COALESCE(MAX(m.effective_status), MAX(m.status), 'unknown') AS astatus,
      -- Missing stays NULL (SUM ignores NULLs; all-unknown => NULL).
      -- Only Meta-confirmed zeros aggregate to 0.
      SUM(d.spend) AS aspend,
      -- On-Meta Leads only (onsite). Never the aggregate total.
      SUM(d.leads_onsite)::bigint AS aleads,
      SUM(d.impressions)::bigint AS aimpr,
      SUM(d.clicks)::bigint AS aclicks,
      SUM(d.inline_link_clicks)::bigint AS alink
    FROM public.meta_ads_insights_daily d
    LEFT JOIN public.meta_ads_campaigns m
      ON m.account_id = d.account_id
      AND m.ad_account_id = d.ad_account_id
      AND m.campaign_id = d.object_id
    WHERE d.account_id = v_account
      AND d.ad_account_id = p_ad_account_id
      AND d.level = 'campaign'
      AND d.date_start >= p_from AND d.date_start <= p_to
      AND d.attribution = v_attribution
    GROUP BY d.object_id
  ),
  filtered AS (
    SELECT a.* FROM agg a
    WHERE v_search IS NULL OR strpos(lower(COALESCE(a.aname, '')), lower(v_search)) > 0
  )
  -- Reach/frequency are NEVER summed: exact period values only.
  -- Ratios require known inputs on both sides (never computed from NULL).
  SELECT
    a.aid,
    a.aname,
    COALESCE(a.astatus, 'unknown'),
    a.aspend,
    a.aleads,
    CASE WHEN a.aleads IS NOT NULL AND a.aleads > 0 AND a.aspend IS NOT NULL
      THEN a.aspend / a.aleads ELSE NULL END,
    a.aimpr,
    pc.reach::bigint,
    pc.frequency,
    CASE WHEN a.aimpr IS NOT NULL AND a.aimpr > 0 AND a.aspend IS NOT NULL
      THEN a.aspend / a.aimpr * 1000 ELSE NULL END,
    a.alink,
    CASE WHEN a.aimpr IS NOT NULL AND a.aimpr > 0 AND a.alink IS NOT NULL
      THEN a.alink::numeric / a.aimpr * 100 ELSE NULL END,
    CASE WHEN a.alink IS NOT NULL AND a.alink > 0 AND a.aspend IS NOT NULL
      THEN a.aspend / a.alink ELSE NULL END,
    COUNT(*) OVER()::bigint
  FROM filtered a
  LEFT JOIN public.meta_ads_period_cache pc
    ON pc.account_id = v_account
    AND pc.ad_account_id = p_ad_account_id
    AND pc.level = 'campaign'
    AND pc.object_id = a.aid
    AND pc.date_from = p_from AND pc.date_to = p_to
    AND pc.attribution = v_attribution
  ORDER BY
    CASE WHEN v_sort = 'spend' AND v_dir = 'desc' THEN a.aspend END DESC NULLS LAST,
    CASE WHEN v_sort = 'spend' AND v_dir = 'asc' THEN a.aspend END ASC NULLS LAST,
    CASE WHEN v_sort = 'leads_onsite' AND v_dir = 'desc' THEN a.aleads END DESC NULLS LAST,
    CASE WHEN v_sort = 'leads_onsite' AND v_dir = 'asc' THEN a.aleads END ASC NULLS LAST,
    CASE WHEN v_sort = 'cost_per_lead' AND v_dir = 'desc' THEN CASE WHEN a.aleads > 0 THEN a.aspend / a.aleads ELSE NULL END END DESC NULLS LAST,
    CASE WHEN v_sort = 'cost_per_lead' AND v_dir = 'asc' THEN CASE WHEN a.aleads > 0 THEN a.aspend / a.aleads ELSE NULL END END ASC NULLS LAST,
    CASE WHEN v_sort = 'campaign_name' AND v_dir = 'desc' THEN a.aname END DESC NULLS LAST,
    CASE WHEN v_sort = 'campaign_name' AND v_dir = 'asc' THEN a.aname END ASC NULLS LAST,
    a.aid ASC
  LIMIT v_page_size OFFSET v_offset;
END;
$$;
REVOKE ALL ON FUNCTION get_meta_ads_campaigns(text, date, date, text, text, text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_meta_ads_campaigns(text, date, date, text, text, text, integer, integer) FROM anon;
GRANT EXECUTE ON FUNCTION get_meta_ads_campaigns(text, date, date, text, text, text, integer, integer) TO authenticated;

-- Filtered campaign total (for out-of-range pages: COUNT(*) OVER() is
-- empty when OFFSET exceeds the result set, so the total is served
-- separately and never misreported as zero while records exist).
CREATE OR REPLACE FUNCTION get_meta_ads_campaigns_count(
  p_ad_account_id text,
  p_from date,
  p_to date,
  p_search text DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_search text;
  v_total bigint;
  v_attribution constant text := 'att7d_click_1d_view';
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN 0; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RETURN 0; END IF;
  IF v_role IS NULL OR v_role <> 'owner' THEN RETURN 0; END IF;
  IF p_ad_account_id IS NULL OR btrim(p_ad_account_id) = '' THEN RETURN 0; END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN RETURN 0; END IF;
  IF (p_to - p_from) > 400 THEN RETURN 0; END IF;
  PERFORM 1 FROM public.meta_ads_account_connections c
  WHERE c.account_id = v_account AND c.ad_account_id = p_ad_account_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  v_search := NULLIF(btrim(COALESCE(p_search, '')), '');
  -- Same aggregation as get_meta_ads_campaigns so the total always matches
  -- the list, even when the requested page OFFSET is out of range.
  SELECT COUNT(*) INTO v_total FROM (
    SELECT d.object_id AS aid, MAX(COALESCE(m.name, d.object_name)) AS aname
    FROM public.meta_ads_insights_daily d
    LEFT JOIN public.meta_ads_campaigns m
      ON m.account_id = d.account_id
      AND m.ad_account_id = d.ad_account_id
      AND m.campaign_id = d.object_id
    WHERE d.account_id = v_account
      AND d.ad_account_id = p_ad_account_id
      AND d.level = 'campaign'
      AND d.date_start >= p_from AND d.date_start <= p_to
      AND d.attribution = v_attribution
    GROUP BY d.object_id
  ) a
  WHERE v_search IS NULL OR strpos(lower(COALESCE(a.aname, '')), lower(v_search)) > 0;
  RETURN COALESCE(v_total, 0);
END;
$$;
REVOKE ALL ON FUNCTION get_meta_ads_campaigns_count(text, date, date, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_meta_ads_campaigns_count(text, date, date, text) FROM anon;
GRANT EXECUTE ON FUNCTION get_meta_ads_campaigns_count(text, date, date, text) TO authenticated;

-- Sync status for header/freshness (owner-only, no metrics).
-- Optional scope (from/to/level/object_id) additionally reports whether an
-- exact period-cache row covers it, so the dashboard never mistakes a
-- missing cache row for a confirmed zero.
CREATE OR REPLACE FUNCTION get_meta_ads_sync_status(
  p_ad_account_id text,
  p_from date DEFAULT NULL,
  p_to date DEFAULT NULL,
  p_level text DEFAULT 'account',
  p_object_id text DEFAULT NULL
)
RETURNS TABLE (
  status text, last_success_at timestamptz, last_error text,
  next_run_at timestamptz, pending boolean,
  last_covered_from date, last_covered_to date, covered boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_level text;
  v_obj text;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN RETURN; END IF;
  SELECT account_id, account_role INTO v_account, v_role FROM profiles WHERE user_id = v_user;
  IF v_account IS NULL THEN RETURN; END IF;
  IF v_role IS NULL OR v_role <> 'owner' THEN RETURN; END IF;
  IF p_ad_account_id IS NULL OR btrim(p_ad_account_id) = '' THEN RETURN; END IF;
  IF (p_from IS NOT NULL AND p_to IS NULL) OR (p_from IS NULL AND p_to IS NOT NULL) THEN RETURN; END IF;
  IF p_from IS NOT NULL AND p_to IS NOT NULL AND (p_from > p_to OR (p_to - p_from) > 400) THEN RETURN; END IF;
  PERFORM 1 FROM public.meta_ads_account_connections c
  WHERE c.account_id = v_account AND c.ad_account_id = p_ad_account_id;
  IF NOT FOUND THEN RETURN; END IF;
  v_level := CASE WHEN p_level IN ('account','campaign') THEN p_level ELSE 'account' END;
  v_obj := CASE WHEN p_object_id IS NULL OR btrim(p_object_id) = '' THEN NULL ELSE p_object_id END;
  RETURN QUERY
  SELECT
    COALESCE(s.status, 'pending'),
    s.last_success_at,
    s.last_error,
    s.next_run_at,
    COALESCE(s.status IN ('pending','failed') AND (s.claimed_at IS NULL) AND (s.next_run_at IS NULL OR s.next_run_at <= now()), false),
    s.last_covered_from,
    s.last_covered_to,
    CASE
      WHEN p_from IS NULL OR p_to IS NULL THEN NULL
      ELSE EXISTS (
        SELECT 1 FROM public.meta_ads_period_cache p
        WHERE p.account_id = v_account
          AND p.ad_account_id = p_ad_account_id
          AND p.level = v_level
          AND p.object_id = CASE WHEN v_level = 'campaign' AND v_obj IS NOT NULL THEN v_obj ELSE p_ad_account_id END
          AND p.date_from = p_from AND p.date_to = p_to
          AND p.attribution = 'att7d_click_1d_view'
      )
    END
  FROM public.meta_ads_sync_state s
  WHERE s.account_id = v_account AND s.ad_account_id = p_ad_account_id;
END;
$$;
REVOKE ALL ON FUNCTION get_meta_ads_sync_status(text, date, date, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_meta_ads_sync_status(text, date, date, text, text) FROM anon;
GRANT EXECUTE ON FUNCTION get_meta_ads_sync_status(text, date, date, text, text) TO authenticated;
-- Back-compat: drop the single-arg revoke if a prior revision created it.
DO $$ BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION get_meta_ads_sync_status(text) FROM PUBLIC';
EXCEPTION WHEN undefined_function THEN NULL;
END $$;
DO $$ BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION get_meta_ads_sync_status(text) FROM anon';
EXCEPTION WHEN undefined_function THEN NULL;
END $$;
