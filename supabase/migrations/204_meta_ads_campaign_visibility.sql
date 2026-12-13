-- ============================================================
-- 204_meta_ads_campaign_visibility.sql — campaign inventory filters.
--
-- Additive migration: 203 is already deployed and is NEVER modified here.
-- Replaces the two campaign RPCs (DROP + CREATE: the signature gains
-- p_visibility) so the dashboard can browse the complete synchronized
-- campaign metadata inventory — not just campaigns with Insights rows.
--
-- Visibility scopes:
--   'all'      — every synced campaign (default). Campaigns without
--                verified rows in range show NULL metrics (N/A), never
--                fabricated zeros.
--   'active'   — effective_status = 'ACTIVE' (delivery truth first).
--   'paused'   — effective_status = 'PAUSED'.
--   'activity' — only campaigns with >= 1 Insights row in range
--                (pre-204 behaviour).
--
-- Reach/frequency stay exact period-cache values (never summed).
-- Ratios require known inputs (never computed from NULL).
-- Idempotent: DROP IF EXISTS + CREATE (safe to re-run).
-- ============================================================

-- Campaign table (server pagination + sorting + visibility).
DROP FUNCTION IF EXISTS get_meta_ads_campaigns(text, date, date, text, text, text, integer, integer);
CREATE OR REPLACE FUNCTION get_meta_ads_campaigns(
  p_ad_account_id text,
  p_from date,
  p_to date,
  p_search text DEFAULT NULL,
  p_sort text DEFAULT 'spend',
  p_dir text DEFAULT 'desc',
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 25,
  p_visibility text DEFAULT 'all'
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
  v_vis text;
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
  v_vis := CASE WHEN p_visibility IN ('all','active','paused','activity') THEN p_visibility ELSE 'all' END;

  RETURN QUERY
  WITH base AS (
    -- Complete synchronized metadata inventory (tenant-scoped), plus any
    -- campaign that has Insights rows but no metadata snapshot yet
    -- (best-effort metadata must never hide verified activity).
    -- Metadata wins the name/status on conflict.
    SELECT DISTINCT ON (u.aid) u.aid, u.aname, u.astatus
    FROM (
      SELECT
        m.campaign_id AS aid,
        COALESCE(m.name, m.campaign_id) AS aname,
        COALESCE(m.effective_status, m.status, 'unknown') AS astatus,
        1 AS prio
      FROM public.meta_ads_campaigns m
      WHERE m.account_id = v_account
        AND m.ad_account_id = p_ad_account_id
      UNION ALL
      SELECT
        d.object_id AS aid,
        MAX(COALESCE(d.object_name, d.object_id)) AS aname,
        'unknown' AS astatus,
        0 AS prio
      FROM public.meta_ads_insights_daily d
      WHERE d.account_id = v_account
        AND d.ad_account_id = p_ad_account_id
        AND d.level = 'campaign'
        AND d.date_start >= p_from AND d.date_start <= p_to
        AND d.attribution = v_attribution
      GROUP BY d.object_id
    ) u
    ORDER BY u.aid, u.prio DESC
  ),
  agg AS (
    SELECT
      d.object_id AS aid,
      -- Missing stays NULL (SUM ignores NULLs; all-unknown => NULL).
      -- Only Meta-confirmed zeros aggregate to 0.
      SUM(d.spend) AS aspend,
      -- On-Meta Leads only (onsite). Never the aggregate total.
      SUM(d.leads_onsite)::bigint AS aleads,
      SUM(d.impressions)::bigint AS aimpr,
      SUM(d.clicks)::bigint AS aclicks,
      SUM(d.inline_link_clicks)::bigint AS alink
    FROM public.meta_ads_insights_daily d
    WHERE d.account_id = v_account
      AND d.ad_account_id = p_ad_account_id
      AND d.level = 'campaign'
      AND d.date_start >= p_from AND d.date_start <= p_to
      AND d.attribution = v_attribution
    GROUP BY d.object_id
  ),
  joined AS (
    SELECT
      b.aid, b.aname, COALESCE(b.astatus, 'unknown') AS astatus,
      a.aspend, a.aleads, a.aimpr, a.aclicks, a.alink,
      (a.aid IS NOT NULL) AS has_activity
    FROM base b
    LEFT JOIN agg a ON a.aid = b.aid
  ),
  filtered AS (
    SELECT j.* FROM joined j
    WHERE (v_search IS NULL OR strpos(lower(COALESCE(j.aname, '')), lower(v_search)) > 0)
      AND (v_vis = 'all'
        OR (v_vis = 'active' AND upper(j.astatus) = 'ACTIVE')
        OR (v_vis = 'paused' AND upper(j.astatus) = 'PAUSED')
        OR (v_vis = 'activity' AND j.has_activity))
  )
  -- Reach/frequency are NEVER summed: exact period values only.
  -- Ratios require known inputs on both sides (never computed from NULL).
  SELECT
    a.aid,
    a.aname,
    a.astatus,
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
    CASE WHEN v_sort = 'cost_per_lead' AND v_dir = 'desc' THEN CASE WHEN a.aleads IS NOT NULL AND a.aleads > 0 AND a.aspend IS NOT NULL THEN a.aspend / a.aleads ELSE NULL END END DESC NULLS LAST,
    CASE WHEN v_sort = 'cost_per_lead' AND v_dir = 'asc' THEN CASE WHEN a.aleads IS NOT NULL AND a.aleads > 0 AND a.aspend IS NOT NULL THEN a.aspend / a.aleads ELSE NULL END END ASC NULLS LAST,
    CASE WHEN v_sort = 'campaign_name' AND v_dir = 'desc' THEN a.aname END DESC NULLS LAST,
    CASE WHEN v_sort = 'campaign_name' AND v_dir = 'asc' THEN a.aname END ASC NULLS LAST,
    a.aid ASC
  LIMIT v_page_size OFFSET v_offset;
END;
$$;
REVOKE ALL ON FUNCTION get_meta_ads_campaigns(text, date, date, text, text, text, integer, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_meta_ads_campaigns(text, date, date, text, text, text, integer, integer, text) FROM anon;
GRANT EXECUTE ON FUNCTION get_meta_ads_campaigns(text, date, date, text, text, text, integer, integer, text) TO authenticated;

-- Filtered campaign total (same base + visibility rules, so the total
-- always matches the list — including out-of-range pages and the
-- metadata-only inventory, which COUNT(*) OVER() cannot serve).
DROP FUNCTION IF EXISTS get_meta_ads_campaigns_count(text, date, date, text);
CREATE OR REPLACE FUNCTION get_meta_ads_campaigns_count(
  p_ad_account_id text,
  p_from date,
  p_to date,
  p_search text DEFAULT NULL,
  p_visibility text DEFAULT 'all'
)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid;
  v_account uuid;
  v_role text;
  v_search text;
  v_vis text;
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
  v_vis := CASE WHEN p_visibility IN ('all','active','paused','activity') THEN p_visibility ELSE 'all' END;
  SELECT COUNT(*) INTO v_total FROM (
    WITH base AS (
      SELECT DISTINCT ON (u.aid) u.aid, u.aname, u.astatus
      FROM (
        SELECT m.campaign_id AS aid,
          COALESCE(m.name, m.campaign_id) AS aname,
          COALESCE(m.effective_status, m.status, 'unknown') AS astatus,
          1 AS prio
        FROM public.meta_ads_campaigns m
        WHERE m.account_id = v_account
          AND m.ad_account_id = p_ad_account_id
        UNION ALL
        SELECT d.object_id AS aid,
          MAX(COALESCE(d.object_name, d.object_id)) AS aname,
          'unknown' AS astatus,
          0 AS prio
        FROM public.meta_ads_insights_daily d
        WHERE d.account_id = v_account
          AND d.ad_account_id = p_ad_account_id
          AND d.level = 'campaign'
          AND d.date_start >= p_from AND d.date_start <= p_to
          AND d.attribution = v_attribution
        GROUP BY d.object_id
      ) u
      ORDER BY u.aid, u.prio DESC
    ),
    agg AS (
      SELECT d.object_id AS aid
      FROM public.meta_ads_insights_daily d
      WHERE d.account_id = v_account
        AND d.ad_account_id = p_ad_account_id
        AND d.level = 'campaign'
        AND d.date_start >= p_from AND d.date_start <= p_to
        AND d.attribution = v_attribution
      GROUP BY d.object_id
    ),
    joined AS (
      SELECT b.aid, b.aname, COALESCE(b.astatus, 'unknown') AS astatus,
        (a.aid IS NOT NULL) AS has_activity
      FROM base b
      LEFT JOIN agg a ON a.aid = b.aid
    )
    SELECT j.* FROM joined j
    WHERE (v_search IS NULL OR strpos(lower(COALESCE(j.aname, '')), lower(v_search)) > 0)
      AND (v_vis = 'all'
        OR (v_vis = 'active' AND upper(j.astatus) = 'ACTIVE')
        OR (v_vis = 'paused' AND upper(j.astatus) = 'PAUSED')
        OR (v_vis = 'activity' AND j.has_activity))
  ) f;
  RETURN COALESCE(v_total, 0);
END;
$$;
REVOKE ALL ON FUNCTION get_meta_ads_campaigns_count(text, date, date, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION get_meta_ads_campaigns_count(text, date, date, text, text) FROM anon;
GRANT EXECUTE ON FUNCTION get_meta_ads_campaigns_count(text, date, date, text, text) TO authenticated;
