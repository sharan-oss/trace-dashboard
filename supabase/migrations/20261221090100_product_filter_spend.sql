-- L1 product filter, part 2 of 2: ad spend, through campaign ownership
-- (2026-12-21).
--
-- Spec: docs/superpowers/specs/2026-12-21-l1-product-filter-design.md
--       ("Campaign ownership (for spend)")
-- Plan: docs/superpowers/plans/2026-12-21-l1-product-filter-implementation.md (Task 3)
-- Companion: 20261221090000_product_filter_core.sql (every read without spend,
-- and v_customers_attributed.l1_product_id). This migration runs after it.
--
-- WHY: Meta spend carries no product. Under a product filter it is assigned
-- through tracked visits, by ONE rule defined ONCE in metric_campaign_owner:
--
--   a campaign is OWNED by the single product most of its sessions landed on
--   inside the selected L1 window (ties -> the lower product id, so the answer
--   is deterministic); an ad's spend follows its campaign
--   (ads.meta_campaign_id, the same key ads_breakdown already groups spend by,
--   and the key v_sessions_attributed.campaign_key resolves to first since
--   20261123090100). A campaign with spend and no tracked session in the
--   window has no owner: its spend is in "All products" only, and is reported
--   as spend_unassigned_paise whenever a filter is on.
--
-- Single owner, so a campaign's spend lands in exactly one product's view and
-- the parts can never exceed the whole. Five functions carry spend and all
-- five apply it: ads_breakdown, ads_summary, overview_spend_daily,
-- customers_kpis, customers_by_ad. Their sessions, L1 and L2 arms take the
-- companion migration's rules unchanged:
--
--   sessions -> v_sessions_attributed.product_id
--   L1       -> v_payments_attributed.product_id
--   L2       -> the product of the customer's FIRST purchase (va.product_id
--               through the existing cu/va left joins, as overview_top_ads)
--   cohort   -> v_customers_attributed.l1_product_id
--
-- Each function gains ONE trailing input, `p_product_ids uuid[] default null`,
-- and every added predicate has the FILTER_OFF-or-match shape:
--
--   (coalesce(cardinality(p_product_ids), 0) = 0 or <match>)
--
-- For spend, <match> is "the row's campaign is owned by a selected product",
-- written as an uncorrelated `meta_campaign_id in (select campaign_key from
-- owners where product_id = any(p_product_ids))` — a hashed set test, rather
-- than a per-row scalar lookup of the owner.
--
-- DEFAULT PATH IS UNCHANGED, AND THE OWNERSHIP SCAN NEVER RUNS ON IT.
--   * Null or an empty array makes the first disjunct true, so every added
--     predicate is vacuously true: rows, sums and order are today's.
--   * Each function's `owner` CTE is the ONLY place metric_campaign_owner is
--     called, and its WHERE is the parameter-only gate
--     `coalesce(cardinality(p_product_ids), 0) > 0`. A qual with no column
--     references is a pseudoconstant: the planner hoists it into a gating
--     Result node (One-Time Filter) above the scan of `win`/`cutoff` and the
--     function call, and when it is false the executor never starts that
--     subtree. (Same mechanism as overview_kpis.l2_unassigned.)
--   * Every reference to `owners` is either behind the FILTER_OFF disjunct
--     (an OR evaluates left to right and stops at the first true argument, so
--     the sublink's SubPlan is never even entered) or inside a CTE carrying
--     the same gate (spend_unassigned). Two independent guards, each
--     sufficient on its own.
--   * overview_spend_daily does not join `ads` today; the join is added ONLY
--     inside the filtered disjunct's sublink.
--
-- spend_unassigned_paise (ads_summary, customers_kpis — trailing column):
-- spend from the same rows as the function's spend arm (same client, window
-- and ads join), filter ON only, whose campaign has NO owner — written as
-- `not exists (owners with that campaign_key)`, the exact complement of
-- "owned by some product". With a single selected product p:
--   spend(p) = rows whose campaign's owner is p
--   unassigned = rows whose campaign has no owner (or a null campaign)
-- metric_campaign_owner returns at most one row per campaign_key (rn = 1),
-- with a non-null product (sessions.product_id is NOT NULL, verified live
-- 2026-12-21), so every spend row is in exactly one of {spend(p) for each of
-- the client's products} ∪ {unassigned}. Hence, for any client,
--   Σ over its products of spend_paise + spend_unassigned_paise
--     = unfiltered spend_paise
-- by construction, and spend_unassigned_paise is the same in every
-- single-product call. 0 when the filter is off (its gate is false).
--
-- Ownership window = the window each function already computes:
-- (from_day, to_day) for the Ads/Overview functions; the Customers functions
-- use their cohort cutoff and no upper bound. So ads_summary, customers_kpis
-- and Σ overview_spend_daily name the same owners for the same preset, and
-- their filtered spend agrees.
--
-- A product id the caller's RLS cannot see matches nothing: the filter only
-- ever narrows. security invoker everywhere (metric_campaign_owner included),
-- so base-table RLS under v_sessions_attributed is still the tenant guarantee
-- and p_client_id is defence in depth.
--
-- DROP + CREATE, never `create or replace`: adding a parameter via replace
-- leaves the old signature as a second overload and PostgREST then rejects
-- every call with PGRST203. ads_summary and customers_kpis also change their
-- RETURNS TABLE, which needs a drop regardless. Grants are re-issued on each
-- new argument list; Supabase's default privileges hand execute to anon at
-- creation, so both revokes stay explicit.
--
-- Release order: this migration BEFORE the app (the app always sends
-- p_product_ids, which the old functions reject). The parameter is optional
-- and last, so the live app keeps working between the two.
--
-- Doctrine unchanged: L1 and L2 aggregated in separate CTEs; the
-- external_order_id dedupe guard in every L2 arm; attribution read off the
-- views, never re-derived. No table rows and no Trace-owned table definition
-- are touched. Bodies are the latest definitions (20260817090000 for the Ads
-- trio, 20260816090200 for the Customers pair) with ONLY the additions named
-- in each section below.

-- ---------------------------------------------------------------------------
-- metric_campaign_owner — the single definition of campaign ownership.
--
-- Null bounds mean unbounded. Not inlinable (it carries `set search_path`), so
-- callers run it as one function scan; it reads v_sessions_attributed under
-- the caller's RLS. Created first: the five functions below reference it and
-- SQL function bodies are validated at create time.
-- ---------------------------------------------------------------------------

create function public.metric_campaign_owner(
  p_client_id uuid,
  p_from_day date,
  p_to_day date
)
returns table (
  campaign_key text,
  product_id uuid
)
language sql
stable
security invoker
set search_path = public
as $$
  select r.campaign_key, r.product_id from (
    select v.campaign_key, v.product_id,
           row_number() over (partition by v.campaign_key
                              order by count(*) desc, v.product_id) as rn
    from v_sessions_attributed v
    where v.client_id = p_client_id
      and v.campaign_key is not null
      and (p_from_day is null or v.day_ist >= p_from_day)
      and (p_to_day   is null or v.day_ist <= p_to_day)
    group by v.campaign_key, v.product_id
  ) r where r.rn = 1;
$$;

-- ---------------------------------------------------------------------------
-- ads_breakdown (two-tier: campaign | ad) — return shape unchanged.
--
-- Added: the gated `owners` CTE; in `spend` the ownership predicate (a WHERE
-- conjunct, so both grouping sets — every tier — see only owned campaigns);
-- in `l1` and `sess` P on product_id; in `l2` P on va.product_id through the
-- existing left join (a null va excludes the row under a filter and keeps it
-- in the Unattributed bucket without one — overview_top_ads' construction).
-- ---------------------------------------------------------------------------

drop function if exists public.ads_breakdown(uuid, int, date, date, date, date);

create function public.ads_breakdown(
  p_client_id uuid,
  p_days int default null,
  p_from date default null,
  p_to date default null,
  p_l2_from date default null,
  p_l2_to date default null,
  p_product_ids uuid[] default null
)
returns table (
  tier text,
  campaign_key text,
  adset_key text,
  ad_key text,
  campaign_name text,
  adset_name text,
  ad_name text,
  spend_paise bigint,
  impressions bigint,
  clicks bigint,
  l1_revenue_paise bigint,
  l1_paid_count bigint,
  l2_revenue_paise bigint,
  l2_count bigint,
  sessions_count bigint,
  name_matched boolean,
  has_test boolean,
  campaign_tier_only_revenue_paise bigint
)
language sql
stable
security invoker
set search_path = public
as $$
  with win as (
    select
      coalesce(p_from, case
        when p_days is null then null::date
        else (now() at time zone 'Asia/Kolkata')::date - (p_days - 1)
      end) as from_day,
      p_to as to_day,
      (p_l2_from is not null and p_l2_to is not null) as l2_split
  ),
  -- Campaign -> owning product in the L1 window. Filter ON only: the
  -- parameter-only qual gates the whole scan off when no filter is set.
  owners as (
    select o.campaign_key, o.product_id
    from win w
    cross join lateral metric_campaign_owner(p_client_id, w.from_day, w.to_day) o
    where coalesce(cardinality(p_product_ids), 0) > 0
  ),
  spend as (
    select
      case when grouping(a.meta_ad_id) = 0 then 'ad' else 'campaign' end as tier,
      a.meta_campaign_id as ck,
      case when grouping(a.meta_adset_id) = 0 then a.meta_adset_id end as sk,
      case when grouping(a.meta_ad_id) = 0 then a.meta_ad_id end as ak,
      max(a.campaign_name) as c_name,
      max(a.adset_name) as s_name,
      max(a.ad_name) as a_name,
      sum(i.spend_minor)::bigint as spend,
      sum(i.impressions)::bigint as impr,
      sum(i.clicks)::bigint as clk
    from ad_insights_daily i
    join ads a on a.id = i.ad_id
    cross join win w
    where i.client_id = p_client_id
      and (w.from_day is null or i.date_start >= w.from_day)
      and (w.to_day is null or i.date_start <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0
           or a.meta_campaign_id in (
             select o.campaign_key from owners o
             where o.product_id = any(p_product_ids)
           ))
    group by grouping sets (
      (a.meta_campaign_id),
      (a.meta_campaign_id, a.meta_adset_id, a.meta_ad_id)
    )
  ),
  l1 as (
    select
      case when grouping(v.ad_key) = 0 then 'ad' else 'campaign' end as tier,
      v.campaign_key as ck,
      case when grouping(v.adset_key) = 0 then v.adset_key end as sk,
      case when grouping(v.ad_key) = 0 then v.ad_key end as ak,
      max(v.campaign_name) as c_name,
      max(v.adset_name) as s_name,
      max(v.ad_name) as a_name,
      sum(v.amount)::bigint as revenue,
      count(*)::bigint as cnt,
      bool_or(v.ad_key_type = 'ad_name') as name_matched,
      bool_or(v.is_test_payment or v.is_test_client) as has_test,
      sum(v.amount) filter (where v.attribution_tier = 'campaign')::bigint as camp_only
    from v_payments_attributed v
    cross join win w
    where v.client_id = p_client_id
      and v.is_paid
      and (w.from_day is null or v.day_ist >= w.from_day)
      and (w.to_day is null or v.day_ist <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.product_id = any(p_product_ids))
    group by grouping sets (
      (v.campaign_key),
      (v.campaign_key, v.adset_key, v.ad_key)
    )
  ),
  l2 as (
    select
      case when grouping(va.ad_key) = 0 then 'ad' else 'campaign' end as tier,
      va.campaign_key as ck,
      case when grouping(va.adset_key) = 0 then va.adset_key end as sk,
      case when grouping(va.ad_key) = 0 then va.ad_key end as ak,
      sum(ep.amount)::bigint as revenue,
      count(*)::bigint as cnt
    from external_payments ep
    left join customers cu on cu.id = ep.customer_id
    left join v_payments_attributed va on va.id = cu.l1_payment_id
    cross join win w
    where ep.client_id = p_client_id
      and ep.status = 'captured'
      and not exists (
        select 1 from payments p
        where p.order_id = ep.external_order_id
          and p.client_id = ep.client_id
      )
      and (
        (not w.l2_split
          and (w.from_day is null
               or (coalesce(ep.paid_at, ep.created_at) at time zone 'Asia/Kolkata')::date >= w.from_day)
          and (w.to_day is null
               or (coalesce(ep.paid_at, ep.created_at) at time zone 'Asia/Kolkata')::date <= w.to_day))
        or
        (w.l2_split
          and (coalesce(ep.paid_at, ep.created_at) at time zone 'Asia/Kolkata')::date
              between p_l2_from and p_l2_to
          and va.id is not null
          and (w.from_day is null or va.day_ist >= w.from_day)
          and (w.to_day is null or va.day_ist <= w.to_day))
      )
      and (coalesce(cardinality(p_product_ids), 0) = 0 or va.product_id = any(p_product_ids))
    group by grouping sets (
      (va.campaign_key),
      (va.campaign_key, va.adset_key, va.ad_key)
    )
  ),
  sess as (
    select
      case when grouping(v.ad_key) = 0 then 'ad' else 'campaign' end as tier,
      v.campaign_key as ck,
      case when grouping(v.adset_key) = 0 then v.adset_key end as sk,
      case when grouping(v.ad_key) = 0 then v.ad_key end as ak,
      max(v.campaign_name) as c_name,
      max(v.adset_name) as s_name,
      max(v.ad_name) as a_name,
      count(*)::bigint as cnt,
      bool_or(v.ad_key_type = 'ad_name') as name_matched
    from v_sessions_attributed v
    cross join win w
    where v.client_id = p_client_id
      and (w.from_day is null or v.day_ist >= w.from_day)
      and (w.to_day is null or v.day_ist <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.product_id = any(p_product_ids))
    group by grouping sets (
      (v.campaign_key),
      (v.campaign_key, v.adset_key, v.ad_key)
    )
  ),
  united as (
    select tier, ck, sk, ak, c_name, s_name, a_name,
           spend, impr, clk, 0::bigint as l1_rev, 0::bigint as l1_cnt,
           0::bigint as l2_rev, 0::bigint as l2_cnt, 0::bigint as sess_cnt,
           false as name_matched, false as has_test, 0::bigint as camp_only
    from spend
    union all
    select tier, ck, sk, ak, c_name, s_name, a_name,
           0, 0, 0, revenue, cnt, 0, 0, 0, name_matched, has_test, coalesce(camp_only, 0)
    from l1
    union all
    select tier, ck, sk, ak, null, null, null,
           0, 0, 0, 0, 0, revenue, cnt, 0, false, false, 0
    from l2
    union all
    select tier, ck, sk, ak, c_name, s_name, a_name,
           0, 0, 0, 0, 0, 0, 0, cnt, name_matched, false, 0
    from sess
  )
  select
    u.tier,
    u.ck as campaign_key,
    u.sk as adset_key,
    u.ak as ad_key,
    max(u.c_name) as campaign_name,
    max(u.s_name) as adset_name,
    max(u.a_name) as ad_name,
    coalesce(sum(u.spend), 0)::bigint as spend_paise,
    coalesce(sum(u.impr), 0)::bigint as impressions,
    coalesce(sum(u.clk), 0)::bigint as clicks,
    coalesce(sum(u.l1_rev), 0)::bigint as l1_revenue_paise,
    coalesce(sum(u.l1_cnt), 0)::bigint as l1_paid_count,
    coalesce(sum(u.l2_rev), 0)::bigint as l2_revenue_paise,
    coalesce(sum(u.l2_cnt), 0)::bigint as l2_count,
    coalesce(sum(u.sess_cnt), 0)::bigint as sessions_count,
    bool_or(u.name_matched) as name_matched,
    bool_or(u.has_test) as has_test,
    coalesce(sum(u.camp_only), 0)::bigint as campaign_tier_only_revenue_paise
  from united u
  group by u.tier, u.ck, u.sk, u.ak
  order by u.tier, spend_paise desc, l1_revenue_paise desc;
$$;

-- ---------------------------------------------------------------------------
-- ads_summary — one returned column added, spend_unassigned_paise.
--
-- Added: the gated `owners` CTE; the ownership predicate in spend_by_ad; P on
-- product_id in sess_keys and l1_unattributed, so spend_untracked_paise
-- (filtered spend whose ad had no filtered session) and the unattributed-L1
-- figures describe the filtered set; the gated spend_unassigned CTE (same
-- rows as spend_by_ad, complement of its ownership predicate).
-- ---------------------------------------------------------------------------

drop function if exists public.ads_summary(uuid, int, date, date);

create function public.ads_summary(
  p_client_id uuid,
  p_days int default null,
  p_from date default null,
  p_to date default null,
  p_product_ids uuid[] default null
)
returns table (
  spend_paise bigint,
  spend_untracked_paise bigint,
  unattributed_l1_revenue_paise bigint,
  unattributed_l1_count bigint,
  spend_unassigned_paise bigint
)
language sql
stable
security invoker
set search_path = public
as $$
  with win as (
    select
      coalesce(p_from, case
        when p_days is null then null::date
        else (now() at time zone 'Asia/Kolkata')::date - (p_days - 1)
      end) as from_day,
      p_to as to_day
  ),
  -- Campaign -> owning product in the window. Filter ON only.
  owners as (
    select o.campaign_key, o.product_id
    from win w
    cross join lateral metric_campaign_owner(p_client_id, w.from_day, w.to_day) o
    where coalesce(cardinality(p_product_ids), 0) > 0
  ),
  spend_by_ad as (
    select a.meta_ad_id as ak, sum(i.spend_minor)::bigint as sp
    from ad_insights_daily i
    join ads a on a.id = i.ad_id
    cross join win w
    where i.client_id = p_client_id
      and (w.from_day is null or i.date_start >= w.from_day)
      and (w.to_day is null or i.date_start <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0
           or a.meta_campaign_id in (
             select o.campaign_key from owners o
             where o.product_id = any(p_product_ids)
           ))
    group by a.meta_ad_id
  ),
  sess_keys as (
    select distinct v.ad_key
    from v_sessions_attributed v
    cross join win w
    where v.client_id = p_client_id
      and v.ad_key is not null
      and (w.from_day is null or v.day_ist >= w.from_day)
      and (w.to_day is null or v.day_ist <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.product_id = any(p_product_ids))
  ),
  spend_totals as (
    select
      coalesce(sum(s.sp), 0)::bigint as total,
      coalesce(sum(s.sp) filter (where k.ad_key is null), 0)::bigint as untracked
    from spend_by_ad s
    left join sess_keys k on k.ad_key = s.ak
  ),
  -- Same rows as spend_by_ad (client, window, ads join), filter ON only, and
  -- the exact complement of "owned by some product": no owner at all.
  spend_unassigned as (
    select coalesce(sum(i.spend_minor), 0)::bigint as total
    from ad_insights_daily i
    join ads a on a.id = i.ad_id
    cross join win w
    where coalesce(cardinality(p_product_ids), 0) > 0
      and i.client_id = p_client_id
      and (w.from_day is null or i.date_start >= w.from_day)
      and (w.to_day is null or i.date_start <= w.to_day)
      and not exists (
        select 1 from owners o
        where o.campaign_key = a.meta_campaign_id
      )
  ),
  l1_unattributed as (
    select
      coalesce(sum(v.amount), 0)::bigint as revenue,
      count(*)::bigint as cnt
    from v_payments_attributed v
    cross join win w
    where v.client_id = p_client_id
      and v.is_paid
      and (w.from_day is null or v.day_ist >= w.from_day)
      and (w.to_day is null or v.day_ist <= w.to_day)
      and (v.ad_key is null
           or not exists (
             select 1 from ads a
             where a.meta_ad_id = v.ad_key
               and a.client_id = v.client_id
           ))
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.product_id = any(p_product_ids))
  )
  select st.total, st.untracked, lu.revenue, lu.cnt, su.total
  from spend_totals st, l1_unattributed lu, spend_unassigned su;
$$;

-- ---------------------------------------------------------------------------
-- overview_spend_daily
--
-- Added: the gated `owners` CTE; on the spend arm the ownership predicate as
-- `i.ad_id in (ads of owned campaigns)` — the `ads` join exists ONLY inside
-- that filtered disjunct, so the unfiltered arm still never touches `ads`;
-- on the L1 arm P on product_id. Under one product, Σ spend_paise equals
-- ads_summary.spend_paise (same rows: ads.id is the key either way).
-- ---------------------------------------------------------------------------

drop function if exists public.overview_spend_daily(uuid, int, date, date);

create function public.overview_spend_daily(
  p_client_id uuid,
  p_days int default null,
  p_from date default null,
  p_to date default null,
  p_product_ids uuid[] default null
)
returns table (
  day date,
  spend_paise bigint,
  l1_paid_count bigint
)
language sql
stable
security invoker
set search_path = public
as $$
  with win as (
    select
      coalesce(p_from, case
        when p_days is null then null::date
        else (now() at time zone 'Asia/Kolkata')::date - (p_days - 1)
      end) as from_day,
      p_to as to_day
  ),
  -- Campaign -> owning product in the window. Filter ON only.
  owners as (
    select o.campaign_key, o.product_id
    from win w
    cross join lateral metric_campaign_owner(p_client_id, w.from_day, w.to_day) o
    where coalesce(cardinality(p_product_ids), 0) > 0
  ),
  united as (
    select i.date_start as d, i.spend_minor::bigint as spend, 0::bigint as paid
    from ad_insights_daily i
    cross join win w
    where i.client_id = p_client_id
      and (w.from_day is null or i.date_start >= w.from_day)
      and (w.to_day is null or i.date_start <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0
           or i.ad_id in (
             select a.id
             from ads a
             join owners o on o.campaign_key = a.meta_campaign_id
             where o.product_id = any(p_product_ids)
           ))
    union all
    select v.day_ist, 0, 1
    from v_payments_attributed v
    cross join win w
    where v.client_id = p_client_id
      and v.is_paid
      and (w.from_day is null or v.day_ist >= w.from_day)
      and (w.to_day is null or v.day_ist <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.product_id = any(p_product_ids))
  )
  select u.d as day,
         coalesce(sum(u.spend), 0)::bigint as spend_paise,
         coalesce(sum(u.paid), 0)::bigint as l1_paid_count
  from united u
  group by u.d
  order by u.d;
$$;

-- ---------------------------------------------------------------------------
-- customers_kpis — one returned column added, spend_unassigned_paise.
--
-- Ownership window: the cohort cutoff, no upper bound (this function has no
-- p_to), so for a preset it names the same owners as ads_summary and the CAC
-- denominator still equals the Ads section's spend.
--
-- Added: the gated `owners` CTE; P on l1_product_id in `cohort` (so repeat,
-- lifetime, median and immature all describe the filtered cohort); the
-- ownership predicate in `spend`; the gated spend_unassigned CTE (same rows
-- as `spend`, complement of its ownership predicate). `coverage` is NOT
-- product-filtered, as it is not range-filtered: it describes how much upsell
-- history has been imported for the client, a property of the data.
-- ---------------------------------------------------------------------------

drop function if exists public.customers_kpis(uuid, int);

create function public.customers_kpis(
  p_client_id uuid,
  p_days int default null,
  p_product_ids uuid[] default null
)
returns table (
  cohort_customers bigint,
  repeat_customers bigint,
  cohort_lifetime_paise bigint,
  spend_paise bigint,
  median_days_to_second numeric,
  immature_customers bigint,
  l2_rows bigint,
  l2_first_day date,
  l2_last_day date,
  spend_unassigned_paise bigint
)
language sql
stable
security invoker
set search_path = public
as $$
  with cutoff as (
    select case
      when p_days is null then null::date
      else (now() at time zone 'Asia/Kolkata')::date - (p_days - 1)
    end as from_day
  ),
  -- Campaign -> owning product from the cutoff on. Filter ON only.
  owners as (
    select o.campaign_key, o.product_id
    from cutoff c
    cross join lateral metric_campaign_owner(p_client_id, c.from_day, null::date) o
    where coalesce(cardinality(p_product_ids), 0) > 0
  ),
  cohort as (
    select v.*
    from v_customers_attributed v
    cross join cutoff c
    where v.client_id = p_client_id
      and (c.from_day is null or v.acquired_day_ist >= c.from_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.l1_product_id = any(p_product_ids))
  ),
  spend as (
    select coalesce(sum(i.spend_minor), 0)::bigint as total
    from ad_insights_daily i
    join ads a on a.id = i.ad_id
    cross join cutoff c
    where i.client_id = p_client_id
      and (c.from_day is null or i.date_start >= c.from_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0
           or a.meta_campaign_id in (
             select o.campaign_key from owners o
             where o.product_id = any(p_product_ids)
           ))
  ),
  -- Same rows as `spend`, filter ON only, campaigns with no owner at all.
  spend_unassigned as (
    select coalesce(sum(i.spend_minor), 0)::bigint as total
    from ad_insights_daily i
    join ads a on a.id = i.ad_id
    cross join cutoff c
    where coalesce(cardinality(p_product_ids), 0) > 0
      and i.client_id = p_client_id
      and (c.from_day is null or i.date_start >= c.from_day)
      and not exists (
        select 1 from owners o
        where o.campaign_key = a.meta_campaign_id
      )
  ),
  coverage as (
    select
      count(*)::bigint as rows_n,
      min((coalesce(ep.paid_at, ep.created_at) at time zone 'Asia/Kolkata')::date) as d0,
      max((coalesce(ep.paid_at, ep.created_at) at time zone 'Asia/Kolkata')::date) as d1
    from external_payments ep
    where ep.client_id = p_client_id
      and ep.status = 'captured'
  )
  select
    (select count(*) from cohort)::bigint,
    (select count(*) from cohort where is_repeat)::bigint,
    (select coalesce(sum(lifetime_paise), 0) from cohort)::bigint,
    (select total from spend),
    (select percentile_cont(0.5) within group (order by days_to_second::double precision)
       from cohort where days_to_second is not null)::numeric,
    -- Acquired inside the last 7 days: their upsell window (median ~3 days) has
    -- not closed, so their LTV is not yet meaningful. Counted, never hidden.
    (select count(*) from cohort
       where acquired_day_ist > (now() at time zone 'Asia/Kolkata')::date - 7)::bigint,
    (select rows_n from coverage),
    (select d0 from coverage),
    (select d1 from coverage),
    (select total from spend_unassigned);
$$;

-- ---------------------------------------------------------------------------
-- customers_by_ad — return shape unchanged.
--
-- Added: the gated `owners` CTE (cohort cutoff, no upper bound, as
-- customers_kpis); P on l1_product_id in `cohort`; the ownership predicate in
-- spend_by_ad. Under a filter, Σ spend_paise = customers_kpis.spend_paise
-- (identical predicates). The seed row still guarantees the Unattributed row.
-- ---------------------------------------------------------------------------

drop function if exists public.customers_by_ad(uuid, int);

create function public.customers_by_ad(
  p_client_id uuid,
  p_days int default null,
  p_product_ids uuid[] default null
)
returns table (
  ad_key text,
  ad_name text,
  campaign_name text,
  customers bigint,
  repeat_customers bigint,
  cohort_lifetime_paise bigint,
  spend_paise bigint
)
language sql
stable
security invoker
set search_path = public
as $$
  with cutoff as (
    select case
      when p_days is null then null::date
      else (now() at time zone 'Asia/Kolkata')::date - (p_days - 1)
    end as from_day
  ),
  -- Campaign -> owning product from the cutoff on. Filter ON only.
  owners as (
    select o.campaign_key, o.product_id
    from cutoff c
    cross join lateral metric_campaign_owner(p_client_id, c.from_day, null::date) o
    where coalesce(cardinality(p_product_ids), 0) > 0
  ),
  cohort as (
    select v.*
    from v_customers_attributed v
    cross join cutoff c
    where v.client_id = p_client_id
      and (c.from_day is null or v.acquired_day_ist >= c.from_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.l1_product_id = any(p_product_ids))
  ),
  by_ad as (
    select
      ad_key as ak,
      max(ad_name) as a_name,
      max(campaign_name) as c_name,
      count(*)::bigint as cust,
      count(*) filter (where is_repeat)::bigint as rep,
      coalesce(sum(lifetime_paise), 0)::bigint as ltv,
      0::bigint as sp
    from cohort
    group by ad_key
  ),
  spend_by_ad as (
    select
      a.meta_ad_id as ak,
      max(a.ad_name) as a_name,
      max(a.campaign_name) as c_name,
      0::bigint as cust,
      0::bigint as rep,
      0::bigint as ltv,
      sum(i.spend_minor)::bigint as sp
    from ad_insights_daily i
    join ads a on a.id = i.ad_id
    cross join cutoff c
    where i.client_id = p_client_id
      and (c.from_day is null or i.date_start >= c.from_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0
           or a.meta_campaign_id in (
             select o.campaign_key from owners o
             where o.product_id = any(p_product_ids)
           ))
    group by a.meta_ad_id
  ),
  seed as (
    select
      null::text as ak, null::text as a_name, null::text as c_name,
      0::bigint as cust, 0::bigint as rep, 0::bigint as ltv, 0::bigint as sp
  ),
  united as (
    select * from by_ad
    union all select * from spend_by_ad
    union all select * from seed
  )
  select
    u.ak as ad_key,
    max(u.a_name) as ad_name,
    max(u.c_name) as campaign_name,
    sum(u.cust)::bigint as customers,
    sum(u.rep)::bigint as repeat_customers,
    sum(u.ltv)::bigint as cohort_lifetime_paise,
    sum(u.sp)::bigint as spend_paise
  from united u
  group by u.ak
  order by cohort_lifetime_paise desc, spend_paise desc;
$$;

-- ---------------------------------------------------------------------------
-- Grants on the new argument lists (and on the new ownership function, which
-- the five run with the caller's rights, so authenticated needs execute).
-- ---------------------------------------------------------------------------

revoke execute on function public.metric_campaign_owner(uuid, date, date) from public;
revoke execute on function public.metric_campaign_owner(uuid, date, date) from anon;
grant  execute on function public.metric_campaign_owner(uuid, date, date) to authenticated;

revoke execute on function public.ads_breakdown(uuid, int, date, date, date, date, uuid[]) from public;
revoke execute on function public.ads_breakdown(uuid, int, date, date, date, date, uuid[]) from anon;
grant  execute on function public.ads_breakdown(uuid, int, date, date, date, date, uuid[]) to authenticated;

revoke execute on function public.ads_summary(uuid, int, date, date, uuid[]) from public;
revoke execute on function public.ads_summary(uuid, int, date, date, uuid[]) from anon;
grant  execute on function public.ads_summary(uuid, int, date, date, uuid[]) to authenticated;

revoke execute on function public.overview_spend_daily(uuid, int, date, date, uuid[]) from public;
revoke execute on function public.overview_spend_daily(uuid, int, date, date, uuid[]) from anon;
grant  execute on function public.overview_spend_daily(uuid, int, date, date, uuid[]) to authenticated;

revoke execute on function public.customers_kpis(uuid, int, uuid[]) from public;
revoke execute on function public.customers_kpis(uuid, int, uuid[]) from anon;
grant  execute on function public.customers_kpis(uuid, int, uuid[]) to authenticated;

revoke execute on function public.customers_by_ad(uuid, int, uuid[]) from public;
revoke execute on function public.customers_by_ad(uuid, int, uuid[]) from anon;
grant  execute on function public.customers_by_ad(uuid, int, uuid[]) to authenticated;
