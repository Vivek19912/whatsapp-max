-- ============================================================
-- 211_meta_ads_analytics_selection.sql — Analytics ad-account
-- selection + Maximum range ceiling.
--
-- Part 1 — per-account selected ad account (Settings → Meta →
-- Ad Accounts). Adds meta_ads_account_connections.is_selected with a
-- partial unique index (at most one selected row per tenant
-- account), backfills the oldest connected row where nothing is
-- selected, and exposes the flag through the non-credential list
-- view. No token/secret columns touched; RLS unchanged.
--
-- Part 2 — Maximum range ceiling. The "Maximum" preset spans up to
-- 37 months of Meta history (~1126 days). Every layer of the
-- existing sync + coverage pipeline capped scopes at 400 days, so
-- the ceiling moves 400 → 1200 days (still inside Meta's 37-month
-- reporting retention). Done by patching the exact guard text in
-- the live definitions — no function is rewritten here, and the
-- patch fails loudly if any guard is missing.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT
-- EXISTS / view recreated / guard patch is a fixed-point (a second
-- run finds no `> 400` text and raises, so re-runs are blocked
-- explicitly rather than silently — apply once).
-- ============================================================

-- ---------- Part 1: selected ad account ----------

ALTER TABLE public.meta_ads_account_connections
  ADD COLUMN IF NOT EXISTS is_selected BOOLEAN NOT NULL DEFAULT FALSE;

-- Backfill: oldest connected row per tenant account where nothing
-- is selected yet. Revoked rows are never auto-selected.
UPDATE public.meta_ads_account_connections c
SET is_selected = TRUE
WHERE c.status = 'connected'
  AND c.is_selected = FALSE
  AND NOT EXISTS (
    SELECT 1 FROM public.meta_ads_account_connections o
    WHERE o.account_id = c.account_id AND o.is_selected
  )
  AND c.id = (
    SELECT i.id FROM public.meta_ads_account_connections i
    WHERE i.account_id = c.account_id AND i.status = 'connected'
    ORDER BY i.created_at ASC, i.id ASC
    LIMIT 1
  );

-- At most one selected row per tenant account (any status).
CREATE UNIQUE INDEX IF NOT EXISTS uniq_meta_ads_one_selected_per_account
  ON public.meta_ads_account_connections (account_id)
  WHERE is_selected;

-- Expose the flag through the non-credential list view (still no
-- token column by construction; service-role reads only). The new
-- column is appended last: CREATE OR REPLACE cannot reorder or
-- rename positional view columns.
CREATE OR REPLACE VIEW public.meta_ads_account_list AS
SELECT
  c.id, c.account_id, c.ad_account_id, c.account_name, c.currency, c.timezone,
  c.status, c.last_error, c.last_synced_at, c.token_expiry,
  (c.scopes IS NOT NULL AND c.scopes <> '') AS has_scopes,
  c.created_at, c.updated_at,
  c.is_selected
FROM public.meta_ads_account_connections c;

REVOKE ALL ON TABLE public.meta_ads_account_list FROM PUBLIC;
REVOKE ALL ON TABLE public.meta_ads_account_list FROM anon;
REVOKE ALL ON TABLE public.meta_ads_account_list FROM authenticated;
GRANT SELECT ON TABLE public.meta_ads_account_list TO service_role;
ALTER VIEW public.meta_ads_account_list SET (security_invoker = true);

-- ---------- Part 2: raise the 400-day scope ceiling to 1200 ----------

DO $$
DECLARE
  fn text;
  defn text;
  patched text;
  cnt integer;
  fnames text[] := ARRAY[
    'publish_meta_ads_cache',
    'get_meta_ads_overview',
    'get_meta_ads_daily',
    'get_meta_ads_campaigns',
    'get_meta_ads_campaigns_count',
    'get_meta_ads_sync_status',
    'note_meta_ads_coverage',
    'get_meta_ads_coverage'
  ];
BEGIN
  FOREACH fn IN ARRAY fnames LOOP
    SELECT count(*) INTO cnt FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = fn;
    IF cnt <> 1 THEN
      RAISE EXCEPTION '211: expected exactly 1 public.% overload, found %', fn, cnt;
    END IF;
    SELECT pg_get_functiondef(p.oid) INTO defn FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = fn;
    IF defn NOT LIKE '%(p_to - p_from) > 400%' THEN
      RAISE EXCEPTION '211: range-guard pattern missing in % (already patched or definition changed)', fn;
    END IF;
    patched := replace(defn, '(p_to - p_from) > 400', '(p_to - p_from) > 1200');
    EXECUTE patched;
  END LOOP;
END $$;
