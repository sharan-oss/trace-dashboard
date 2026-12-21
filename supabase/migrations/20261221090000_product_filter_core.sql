-- L1 product filter, part 1 of 2: every read that carries no ad spend
-- (2026-12-21).
--
-- Spec: docs/superpowers/specs/2026-12-21-l1-product-filter-design.md
-- Plan: docs/superpowers/plans/2026-12-21-l1-product-filter-implementation.md (Task 2)
-- Companion: 20261221090100_product_filter_spend.sql (the five spend-bearing
-- functions and campaign ownership).
--
-- WHY: a client can run several front-end products at once (Astro Arun Pandit
-- runs a numerology and an astrology webinar through three Trace products) and
-- the dashboard blends them. Picking one or more L1 products must scope EVERY
-- number to that funnel, with one rule per kind of number, defined here once:
--
--   sessions / funnel stages / visits  -> the session's own product_id
--   L1 payments                        -> v_payments_attributed.product_id
--   L2 payments                        -> the product of the customer's FIRST
--                                         purchase: customers.l1_payment_id ->
--                                         v_payments_attributed.product_id, the
--                                         same acquisition link that already
--                                         credits an upsell to an ad
--   customers (cohort, ladder, top)    -> the same first-purchase product,
--                                         exposed as v_customers_attributed.l1_product_id
--
-- Each of the nine functions below gains ONE trailing input,
-- `p_product_ids uuid[] default null`, and every predicate it adds has exactly
-- this shape:
--
--   (coalesce(cardinality(p_product_ids), 0) = 0 or <product expr> = any(p_product_ids))
--
-- DEFAULT PATH IS UNCHANGED. Null or an empty array makes the first disjunct
-- true, so each added predicate is vacuously true and the rows, sums and order
-- are byte-for-byte today's. The bodies below are the latest definitions
-- (20260817090000 overview trio, 20260915090000 overview_day_payments,
-- 20261006090000 sales_by_hour, 20260816100000 funnel, 20260816090200
-- customers, 20260816090100 the view) with ONLY the filter predicates added —
-- plus, in overview_kpis, one returned column:
--
--   l2_unassigned_paise — captured L2 in the window (same window and dedupe
--   predicates as the L2 arm) whose first-purchase product cannot be found: no
--   customer_id, or a customer with no l1_payment_id (a hand-recorded L2-only
--   customer, ADR 004). Under a filter such rows belong to no product, so they
--   would silently vanish; this column lets the page say so. 0 when the filter
--   is off, and its scan is skipped then (a parameter-only one-time filter).
--   Written as the exact complement of the filter's exists(), so for any
--   client Σ over its products of l2_revenue_paise + l2_unassigned_paise =
--   unfiltered l2_revenue_paise.
--
-- A product id the caller's RLS cannot see simply matches nothing: the filter
-- only ever narrows. security invoker stays on everywhere, so base-table RLS
-- is still the tenant guarantee and p_client_id is defence in depth.
--
-- DROP + CREATE, never `create or replace`, for every function: adding a
-- parameter via replace leaves the old signature as a second overload and
-- PostgREST then rejects every call with PGRST203 (same reason as
-- 20260817090000). overview_kpis also changes its RETURNS TABLE, which needs a
-- drop regardless. Grants are re-issued on each new argument list; Supabase's
-- default privileges hand execute to anon at creation, so both revokes stay
-- explicit.
--
-- Release order: this migration BEFORE the app. The parameter is optional and
-- last, so the live app keeps working between the two; the new app always
-- sends p_product_ids, which the old functions would reject.
--
-- Doctrine unchanged: L1 and L2 aggregated in separate CTEs; the
-- external_order_id dedupe guard in every L2 arm; attribution read off the
-- views, never re-derived. No table rows and no Trace-owned table definition
-- are touched.

-- ---------------------------------------------------------------------------
-- v_customers_attributed — one appended column, l1_product_id.
--
-- The product of the payment that acquired the customer (pa is already the
-- left join to that payment). Null for an L2-only customer. CREATE OR REPLACE
-- is allowed because every existing column keeps its name, type and position
-- and the new one is last. Body otherwise identical to 20260816090100.
-- ---------------------------------------------------------------------------

create or replace view public.v_customers_attributed
with (security_invoker = true) as
with second_purchase as (
  -- The second purchase in time, per customer. row_id breaks ties so the pick
  -- is deterministic when two purchases share a timestamp.
  select customer_id, paid_at
  from (
    select
      customer_id,
      paid_at,
      row_number() over (partition by customer_id order by paid_at, row_id) as rn
    from public.customer_payments_unified
  ) ranked
  where rn = 2
)
select
  cs.customer_id,
  cs.client_id,
  cs.name,
  cs.email_norm,
  cs.phone_norm,
  cs.l1_payment_id,

  -- Acquisition timing. first_paid_at is the cohort key: a customer belongs to
  -- the range in which they FIRST paid, never a later one. Verified 2026-08-16
  -- to agree byte-for-byte with min(paid_at) over their purchases on all 1,148
  -- live rows, and tests/customers-rpcs.test.ts keeps asserting it.
  cs.first_paid_at,
  cs.last_paid_at,
  (cs.first_paid_at at time zone 'Asia/Kolkata')::date as acquired_day_ist,

  -- Value. lifetime_amount is every purchase they have ever made, from both
  -- worlds — lifetime-to-date, deliberately not a bounded window (design doc
  -- 2026-08-16, decision 3).
  cs.purchase_count,
  cs.lifetime_amount as lifetime_paise,
  (cs.purchase_count >= 2) as is_repeat,

  sp.paid_at as second_paid_at,
  case
    when sp.paid_at is not null and cs.first_paid_at is not null
    then extract(epoch from (sp.paid_at - cs.first_paid_at)) / 86400.0
  end as days_to_second,

  -- The acquiring ad, straight off the already-attributed L1 payment.
  pa.ad_key,
  pa.ad_name,
  pa.adset_key,
  pa.adset_name,
  pa.campaign_key,
  pa.campaign_name,
  pa.attribution_tier,

  -- Test marking rides along so the UI can badge rather than silently filter,
  -- matching how the Ads section treats test rows.
  (coalesce(pa.is_test_payment, false) or coalesce(pa.is_test_client, false)) as has_test,

  -- The product filter's customer key (2026-12-21): the product of the first
  -- purchase. Appended last so CREATE OR REPLACE keeps every existing column.
  pa.product_id as l1_product_id
from public.customer_spend cs
left join second_purchase sp on sp.customer_id = cs.customer_id
left join public.v_payments_attributed pa on pa.id = cs.l1_payment_id;

revoke select on public.v_customers_attributed from public;
revoke select on public.v_customers_attributed from anon;
grant  select on public.v_customers_attributed to authenticated;

-- ---------------------------------------------------------------------------
-- overview_kpis
--
-- L2's product test is an exists() on the first-purchase product, applied as
-- its own conjunct so it holds in both split and default modes.
-- l2_unassigned is a separate CTE (not folded into l2) so the l2 arm is
-- today's text plus one predicate, and so its scan is gated off entirely when
-- no filter is on.
-- ---------------------------------------------------------------------------

drop function if exists public.overview_kpis(uuid, int, date, date, date, date);

create function public.overview_kpis(
  p_client_id uuid,
  p_days int default null,
  p_from date default null,
  p_to date default null,
  p_l2_from date default null,
  p_l2_to date default null,
  p_product_ids uuid[] default null
)
returns table (
  l1_revenue_paise bigint,
  l1_paid_count bigint,
  l2_revenue_paise bigint,
  l2_count bigint,
  sessions_count bigint,
  l2_unassigned_paise bigint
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
  l1 as (
    select coalesce(sum(v.amount), 0)::bigint as revenue,
           count(*)::bigint as cnt
    from v_payments_attributed v
    cross join win w
    where v.client_id = p_client_id
      and v.is_paid
      and (w.from_day is null or v.day_ist >= w.from_day)
      and (w.to_day is null or v.day_ist <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.product_id = any(p_product_ids))
  ),
  l2 as (
    select coalesce(sum(ep.amount), 0)::bigint as revenue,
           count(*)::bigint as cnt
    from external_payments ep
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
          and exists (
            select 1
            from customers cu
            join v_payments_attributed va on va.id = cu.l1_payment_id
            where cu.id = ep.customer_id
              and (w.from_day is null or va.day_ist >= w.from_day)
              and (w.to_day is null or va.day_ist <= w.to_day)
          ))
      )
      and (coalesce(cardinality(p_product_ids), 0) = 0
           or exists (
             select 1
             from customers cu_f
             join v_payments_attributed va_f on va_f.id = cu_f.l1_payment_id
             where cu_f.id = ep.customer_id
               and va_f.product_id = any(p_product_ids)
           ))
  ),
  -- Same window and dedupe predicates as l2, filter ON only, and the exact
  -- complement of l2's product exists(): no first-purchase product at all.
  l2_unassigned as (
    select coalesce(sum(ep.amount), 0)::bigint as revenue
    from external_payments ep
    cross join win w
    where coalesce(cardinality(p_product_ids), 0) > 0
      and ep.client_id = p_client_id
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
          and exists (
            select 1
            from customers cu
            join v_payments_attributed va on va.id = cu.l1_payment_id
            where cu.id = ep.customer_id
              and (w.from_day is null or va.day_ist >= w.from_day)
              and (w.to_day is null or va.day_ist <= w.to_day)
          ))
      )
      and not exists (
        select 1
        from customers cu_f
        join v_payments_attributed va_f on va_f.id = cu_f.l1_payment_id
        where cu_f.id = ep.customer_id
      )
  ),
  s as (
    select count(*)::bigint as cnt
    from v_sessions_attributed v
    cross join win w
    where v.client_id = p_client_id
      and (w.from_day is null or v.day_ist >= w.from_day)
      and (w.to_day is null or v.day_ist <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.product_id = any(p_product_ids))
  )
  select l1.revenue, l1.cnt, l2.revenue, l2.cnt, s.cnt, l2u.revenue
  from l1, l2, s, l2_unassigned l2u;
$$;

-- ---------------------------------------------------------------------------
-- overview_revenue_daily — same product predicates as overview_kpis, text for
-- text, so Σ(daily) = kpis under every selection.
-- ---------------------------------------------------------------------------

drop function if exists public.overview_revenue_daily(uuid, int, date, date, date, date);

create function public.overview_revenue_daily(
  p_client_id uuid,
  p_days int default null,
  p_from date default null,
  p_to date default null,
  p_l2_from date default null,
  p_l2_to date default null,
  p_product_ids uuid[] default null
)
returns table (
  day date,
  l1_revenue_paise bigint,
  l2_revenue_paise bigint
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
  l1 as (
    select v.day_ist as d, sum(v.amount)::bigint as revenue
    from v_payments_attributed v
    cross join win w
    where v.client_id = p_client_id
      and v.is_paid
      and (w.from_day is null or v.day_ist >= w.from_day)
      and (w.to_day is null or v.day_ist <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.product_id = any(p_product_ids))
    group by v.day_ist
  ),
  l2 as (
    select (coalesce(ep.paid_at, ep.created_at) at time zone 'Asia/Kolkata')::date as d,
           sum(ep.amount)::bigint as revenue
    from external_payments ep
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
          and exists (
            select 1
            from customers cu
            join v_payments_attributed va on va.id = cu.l1_payment_id
            where cu.id = ep.customer_id
              and (w.from_day is null or va.day_ist >= w.from_day)
              and (w.to_day is null or va.day_ist <= w.to_day)
          ))
      )
      and (coalesce(cardinality(p_product_ids), 0) = 0
           or exists (
             select 1
             from customers cu_f
             join v_payments_attributed va_f on va_f.id = cu_f.l1_payment_id
             where cu_f.id = ep.customer_id
               and va_f.product_id = any(p_product_ids)
           ))
    group by 1
  )
  select coalesce(l1.d, l2.d) as day,
         coalesce(l1.revenue, 0)::bigint as l1_revenue_paise,
         coalesce(l2.revenue, 0)::bigint as l2_revenue_paise
  from l1
  full outer join l2 on l1.d = l2.d
  order by 1;
$$;

-- ---------------------------------------------------------------------------
-- overview_top_ads
--
-- The va left join already exists here (it credits the upsell to the acquiring
-- ad), so L2's product test reads va.product_id directly — the join form of
-- the same predicate overview_kpis writes as exists(). A null va (no customer,
-- or no l1_payment_id) makes the comparison null, so under a filter that row
-- is excluded exactly as the exists() excludes it; with the filter off the
-- first disjunct is true and the row stays in the Unattributed bucket.
-- ---------------------------------------------------------------------------

drop function if exists public.overview_top_ads(uuid, int, date, date, date, date);

create function public.overview_top_ads(
  p_client_id uuid,
  p_days int default null,
  p_from date default null,
  p_to date default null,
  p_l2_from date default null,
  p_l2_to date default null,
  p_product_ids uuid[] default null
)
returns table (
  ad_key text,
  ad_name text,
  campaign_name text,
  l1_revenue_paise bigint,
  l2_revenue_paise bigint,
  customers_count bigint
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
  l1 as (
    select v.ad_key as k,
           max(v.ad_name) as ad_name,
           max(v.campaign_name) as campaign_name,
           sum(v.amount)::bigint as revenue,
           count(distinct v.customer_id)::bigint as customers
    from v_payments_attributed v
    cross join win w
    where v.client_id = p_client_id
      and v.is_paid
      and (w.from_day is null or v.day_ist >= w.from_day)
      and (w.to_day is null or v.day_ist <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.product_id = any(p_product_ids))
    group by v.ad_key
  ),
  -- Left joins so an external payment with no linked customer (or a customer
  -- whose L1 payment resolves no ad) still lands in the null-key bucket
  -- instead of vanishing — Σ over all groups must equal overview_kpis' L2.
  l2 as (
    select va.ad_key as k, sum(ep.amount)::bigint as revenue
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
    group by va.ad_key
  )
  -- Postgres cannot FULL JOIN on `is not distinct from` (not hash-joinable);
  -- coalescing both sides to a sentinel makes the null groups pair up under
  -- plain equality. The sentinel never collides with real ad keys, which are
  -- Meta numeric ids.
  select coalesce(l1.k, l2.k) as ad_key,
         l1.ad_name,
         l1.campaign_name,
         coalesce(l1.revenue, 0)::bigint as l1_revenue_paise,
         coalesce(l2.revenue, 0)::bigint as l2_revenue_paise,
         coalesce(l1.customers, 0)::bigint as customers_count
  from l1
  full outer join l2
    on coalesce(l1.k, '__unattributed__') = coalesce(l2.k, '__unattributed__');
$$;

-- ---------------------------------------------------------------------------
-- overview_day_payments
--
-- Its contract (20260906090000) is to carry overview_revenue_daily's predicate
-- text and add only `= p_day`, and its cu/va left joins are for DISPLAY ONLY.
-- So the L2 product test here is overview_revenue_daily's exists() character
-- for character (aliases cu_f/va_f), not va.product_id — equivalent, but this
-- keeps "drill-down rows sum to the day's bar" true by construction under a
-- filter too.
-- ---------------------------------------------------------------------------

drop function if exists public.overview_day_payments(uuid, date, int, date, date, date, date, int);

create function public.overview_day_payments(
  p_client_id uuid,
  p_day date,
  p_days int default null,
  p_from date default null,
  p_to date default null,
  p_l2_from date default null,
  p_l2_to date default null,
  p_limit int default 500,
  p_product_ids uuid[] default null
)
returns table (
  arm text,
  row_id uuid,
  paid_at timestamptz,
  amount bigint,
  customer_id uuid,
  customer_name text,
  customer_email text,
  product_name text,
  source text,
  ad_key text,
  ad_name text,
  campaign_name text,
  acquired_day_ist date,
  has_test boolean,
  payment_method text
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
  l1 as (
    select
      'l1'::text                                           as arm,
      v.id                                                 as row_id,
      coalesce(v.paid_at, v.created_at)                    as paid_at,
      v.amount::bigint                                     as amount,
      v.customer_id                                        as customer_id,
      nullif(v.customer_name, '')                          as customer_name,
      nullif(v.customer_email, '')                         as customer_email,
      pr.name                                              as product_name,
      v.gateway                                            as source,
      v.ad_key                                             as ad_key,
      v.ad_name                                            as ad_name,
      v.campaign_name                                      as campaign_name,
      (cu.first_paid_at at time zone 'Asia/Kolkata')::date as acquired_day_ist,
      (v.is_test_payment or v.is_test_client)              as has_test,
      null::text                                           as payment_method
    from v_payments_attributed v
    cross join win w
    left join products pr on pr.id = v.product_id
    left join customers cu on cu.id = v.customer_id
    where v.client_id = p_client_id
      and v.is_paid
      and (w.from_day is null or v.day_ist >= w.from_day)
      and (w.to_day is null or v.day_ist <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.product_id = any(p_product_ids))
      and v.day_ist = p_day
  ),
  l2 as (
    select
      'l2'::text                                           as arm,
      ep.id                                                as row_id,
      coalesce(ep.paid_at, ep.created_at)                  as paid_at,
      ep.amount::bigint                                    as amount,
      ep.customer_id                                       as customer_id,
      coalesce(nullif(ep.customer_name, ''), cu.name)      as customer_name,
      coalesce(nullif(ep.email_norm, ''),
               nullif(ep.customer_email, ''),
               cu.email_norm)                              as customer_email,
      ep.product_name                                      as product_name,
      ep.source                                            as source,
      va.ad_key                                            as ad_key,
      va.ad_name                                           as ad_name,
      va.campaign_name                                     as campaign_name,
      (cu.first_paid_at at time zone 'Asia/Kolkata')::date as acquired_day_ist,
      (coalesce(va.is_test_payment, false)
        or coalesce(va.is_test_client, false))             as has_test,
      nullif(ep.raw_payload ->> 'method', '')              as payment_method
    from external_payments ep
    cross join win w
    left join customers cu on cu.id = ep.customer_id
    left join v_payments_attributed va on va.id = cu.l1_payment_id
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
          and exists (
            select 1
            from customers cu2
            join v_payments_attributed va2 on va2.id = cu2.l1_payment_id
            where cu2.id = ep.customer_id
              and (w.from_day is null or va2.day_ist >= w.from_day)
              and (w.to_day is null or va2.day_ist <= w.to_day)
          ))
      )
      and (coalesce(cardinality(p_product_ids), 0) = 0
           or exists (
             select 1
             from customers cu_f
             join v_payments_attributed va_f on va_f.id = cu_f.l1_payment_id
             where cu_f.id = ep.customer_id
               and va_f.product_id = any(p_product_ids)
           ))
      and (coalesce(ep.paid_at, ep.created_at) at time zone 'Asia/Kolkata')::date = p_day
  ),
  merged as (
    select * from l1
    union all
    select * from l2
  )
  -- Every reference qualified: arm/row_id/amount/source are also OUT parameter
  -- names, and an unqualified reference to one is ambiguous inside a SQL
  -- function. (overview_revenue_daily sidesteps the same hazard with `order by 1`.)
  select
    m.arm, m.row_id, m.paid_at, m.amount, m.customer_id,
    m.customer_name, m.customer_email, m.product_name, m.source,
    m.ad_key, m.ad_name, m.campaign_name, m.acquired_day_ist, m.has_test,
    m.payment_method
  from merged m
  order by m.arm, m.amount desc, m.row_id
  limit greatest(p_limit, 0);
$$;

-- ---------------------------------------------------------------------------
-- sales_by_hour — still reconciles with overview_kpis by construction: its
-- visits read sessions.product_id (the column v_sessions_attributed passes
-- through) and its sales read v_payments_attributed.product_id, the same two
-- product expressions overview_kpis filters on.
-- ---------------------------------------------------------------------------

drop function if exists public.sales_by_hour(uuid, int, date, date);

create function public.sales_by_hour(
  p_client_id uuid,
  p_days int default null,
  p_from date default null,
  p_to date default null,
  p_product_ids uuid[] default null
)
returns table (
  hour_ist int,
  visits bigint,
  sales bigint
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
  v as (
    select extract(hour from s.created_at at time zone 'Asia/Kolkata')::int as h,
           count(*)::bigint as n
    from sessions s
    cross join win w
    where s.client_id = p_client_id
      and (w.from_day is null
           or (s.created_at at time zone 'Asia/Kolkata')::date >= w.from_day)
      and (w.to_day is null
           or (s.created_at at time zone 'Asia/Kolkata')::date <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or s.product_id = any(p_product_ids))
    group by 1
  ),
  p as (
    select extract(hour from coalesce(pa.paid_at, pa.created_at) at time zone 'Asia/Kolkata')::int as h,
           count(*)::bigint as n
    from v_payments_attributed pa
    cross join win w
    where pa.client_id = p_client_id
      and pa.is_paid
      and (w.from_day is null or pa.day_ist >= w.from_day)
      and (w.to_day is null or pa.day_ist <= w.to_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or pa.product_id = any(p_product_ids))
    group by 1
  )
  select g.h as hour_ist,
         coalesce(v.n, 0)::bigint as visits,
         coalesce(p.n, 0)::bigint as sales
  from generate_series(0, 23) as g(h)
  left join v on v.h = g.h
  left join p on p.h = g.h
  order by g.h;
$$;

-- ---------------------------------------------------------------------------
-- funnel_overview / funnel_breakdown — sessions filter on
-- v_funnel_by_session.product_id (sessions.product_id passed through).
-- funnel_breakdown keeps plpgsql and its dimension switch; its "product" lens
-- simply lists the ticked products under a filter.
-- ---------------------------------------------------------------------------

drop function if exists public.funnel_overview(uuid, int);

create function public.funnel_overview(
  p_client_id uuid,
  p_days int default null,
  p_product_ids uuid[] default null
)
returns table (
  sessions bigint,
  reached_page_load bigint,
  reached_form_open bigint,
  reached_form_start bigint,
  reached_form_submit bigint,
  reached_payment_open bigint,
  reached_payment_complete bigint,
  never_loaded bigint,
  no_telemetry bigint,
  no_telemetry_converted bigint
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
  )
  select
    count(*)::bigint,
    count(*) filter (where f.reached_page_load)::bigint,
    count(*) filter (where f.reached_form_open)::bigint,
    count(*) filter (where f.reached_form_start)::bigint,
    count(*) filter (where f.reached_form_submit)::bigint,
    count(*) filter (where f.reached_payment_open)::bigint,
    count(*) filter (where f.reached_payment_complete)::bigint,
    count(*) filter (where not f.reached_page_load)::bigint,
    count(*) filter (where s.network_speed_kbps is null)::bigint,
    count(*) filter (where s.network_speed_kbps is null
                       and f.reached_payment_complete)::bigint
  from v_funnel_by_session f
  join sessions s on s.id = f.session_id
  cross join cutoff c
  where f.client_id = p_client_id
    and (c.from_day is null or f.day_ist >= c.from_day)
    and (coalesce(cardinality(p_product_ids), 0) = 0 or f.product_id = any(p_product_ids));
$$;

drop function if exists public.funnel_breakdown(uuid, int, text, text);

create function public.funnel_breakdown(
  p_client_id uuid,
  p_days int default null,
  p_dimension text default 'campaign',
  p_campaign text default null,
  p_product_ids uuid[] default null
)
returns table (
  segment_key text,
  segment_label text,
  sessions bigint,
  reached_page_load bigint,
  reached_form_open bigint,
  reached_form_start bigint,
  reached_form_submit bigint,
  reached_payment_open bigint,
  reached_payment_complete bigint
)
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  if p_dimension not in ('campaign', 'page', 'product', 'ad') then
    raise exception 'funnel_breakdown: unknown dimension %', p_dimension;
  end if;
  if p_dimension = 'ad' and p_campaign is null then
    raise exception 'funnel_breakdown: dimension ''ad'' requires p_campaign';
  end if;

  return query
  with cutoff as (
    select case
      when p_days is null then null::date
      else (now() at time zone 'Asia/Kolkata')::date - (p_days - 1)
    end as from_day
  ),
  base as (
    select
      f.reached_page_load as r1,
      f.reached_form_open as r2,
      f.reached_form_start as r3,
      f.reached_form_submit as r4,
      f.reached_payment_open as r5,
      f.reached_payment_complete as r6,
      case p_dimension
        when 'campaign' then sa.campaign_key
        when 'ad'       then sa.ad_key
        when 'page'     then metric_normalize_landing_page(s.landing_url)
        when 'product'  then f.product_id::text
      end as seg
    from v_funnel_by_session f
    join sessions s on s.id = f.session_id
    left join v_sessions_attributed sa on sa.id = f.session_id
    cross join cutoff c
    where f.client_id = p_client_id
      and (c.from_day is null or f.day_ist >= c.from_day)
      and (p_dimension <> 'ad' or sa.campaign_key = p_campaign)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or f.product_id = any(p_product_ids))
  )
  select
    b.seg as segment_key,
    case p_dimension
      when 'campaign' then coalesce(
        (select max(a.campaign_name) from ads a
          where a.meta_campaign_id = b.seg and a.client_id = p_client_id),
        b.seg)
      when 'ad' then coalesce(
        (select max(a.ad_name) from ads a
          where a.meta_ad_id = b.seg and a.client_id = p_client_id),
        b.seg)
      when 'page' then b.seg
      when 'product' then coalesce(
        (select max(p.name) from products p
          where p.id::text = b.seg and p.client_id = p_client_id),
        b.seg)
    end as segment_label,
    count(*)::bigint as sessions,
    count(*) filter (where b.r1)::bigint,
    count(*) filter (where b.r2)::bigint,
    count(*) filter (where b.r3)::bigint,
    count(*) filter (where b.r4)::bigint,
    count(*) filter (where b.r5)::bigint,
    count(*) filter (where b.r6)::bigint
  from base b
  group by b.seg
  order by sessions desc, segment_key nulls last;
end;
$$;

-- ---------------------------------------------------------------------------
-- customers_ladder / customers_top — the cohort narrows to customers whose
-- first purchase was a selected product (v_customers_attributed.l1_product_id).
-- Their value is still counted in full, as the Customers section always has.
-- An L2-only customer (l1_product_id null) is in no product's cohort.
-- customers_kpis and customers_by_ad carry spend and are redefined in the
-- companion migration.
-- ---------------------------------------------------------------------------

drop function if exists public.customers_ladder(uuid, int);

create function public.customers_ladder(
  p_client_id uuid,
  p_days int default null,
  p_product_ids uuid[] default null
)
returns table (
  ordinal int,
  customers bigint,
  purchases bigint,
  revenue_paise bigint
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
  cohort as (
    select v.customer_id
    from v_customers_attributed v
    cross join cutoff c
    where v.client_id = p_client_id
      and (c.from_day is null or v.acquired_day_ist >= c.from_day)
      and (coalesce(cardinality(p_product_ids), 0) = 0 or v.l1_product_id = any(p_product_ids))
  ),
  ranked as (
    select
      u.customer_id,
      u.amount,
      row_number() over (partition by u.customer_id order by u.paid_at, u.row_id) as rn
    from customer_payments_unified u
    join cohort ch on ch.customer_id = u.customer_id
    where u.client_id = p_client_id
  )
  select
    (case when rn >= 3 then 3 else rn end)::int as ordinal,
    count(distinct customer_id)::bigint as customers,
    count(*)::bigint as purchases,
    coalesce(sum(amount), 0)::bigint as revenue_paise
  from ranked
  group by 1
  order by 1;
$$;

drop function if exists public.customers_top(uuid, int, int);

create function public.customers_top(
  p_client_id uuid,
  p_days int default null,
  p_limit int default 8,
  p_product_ids uuid[] default null
)
returns table (
  customer_id uuid,
  name text,
  lifetime_paise bigint,
  purchase_count bigint,
  ad_key text,
  ad_name text,
  campaign_name text,
  days_to_second numeric,
  has_test boolean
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
  )
  select
    v.customer_id,
    v.name,
    v.lifetime_paise::bigint,
    v.purchase_count::bigint,
    v.ad_key,
    v.ad_name,
    v.campaign_name,
    v.days_to_second::numeric,
    v.has_test
  from v_customers_attributed v
  cross join cutoff c
  where v.client_id = p_client_id
    and (c.from_day is null or v.acquired_day_ist >= c.from_day)
    and (coalesce(cardinality(p_product_ids), 0) = 0 or v.l1_product_id = any(p_product_ids))
  order by v.lifetime_paise desc, v.customer_id
  limit greatest(p_limit, 0);
$$;

-- ---------------------------------------------------------------------------
-- Grants on the new argument lists.
-- ---------------------------------------------------------------------------

revoke execute on function public.overview_kpis(uuid, int, date, date, date, date, uuid[]) from public;
revoke execute on function public.overview_kpis(uuid, int, date, date, date, date, uuid[]) from anon;
grant  execute on function public.overview_kpis(uuid, int, date, date, date, date, uuid[]) to authenticated;

revoke execute on function public.overview_revenue_daily(uuid, int, date, date, date, date, uuid[]) from public;
revoke execute on function public.overview_revenue_daily(uuid, int, date, date, date, date, uuid[]) from anon;
grant  execute on function public.overview_revenue_daily(uuid, int, date, date, date, date, uuid[]) to authenticated;

revoke execute on function public.overview_top_ads(uuid, int, date, date, date, date, uuid[]) from public;
revoke execute on function public.overview_top_ads(uuid, int, date, date, date, date, uuid[]) from anon;
grant  execute on function public.overview_top_ads(uuid, int, date, date, date, date, uuid[]) to authenticated;

revoke execute on function public.overview_day_payments(uuid, date, int, date, date, date, date, int, uuid[]) from public;
revoke execute on function public.overview_day_payments(uuid, date, int, date, date, date, date, int, uuid[]) from anon;
grant  execute on function public.overview_day_payments(uuid, date, int, date, date, date, date, int, uuid[]) to authenticated;

revoke execute on function public.sales_by_hour(uuid, int, date, date, uuid[]) from public;
revoke execute on function public.sales_by_hour(uuid, int, date, date, uuid[]) from anon;
grant  execute on function public.sales_by_hour(uuid, int, date, date, uuid[]) to authenticated;

revoke execute on function public.funnel_overview(uuid, int, uuid[]) from public;
revoke execute on function public.funnel_overview(uuid, int, uuid[]) from anon;
grant  execute on function public.funnel_overview(uuid, int, uuid[]) to authenticated;

revoke execute on function public.funnel_breakdown(uuid, int, text, text, uuid[]) from public;
revoke execute on function public.funnel_breakdown(uuid, int, text, text, uuid[]) from anon;
grant  execute on function public.funnel_breakdown(uuid, int, text, text, uuid[]) to authenticated;

revoke execute on function public.customers_ladder(uuid, int, uuid[]) from public;
revoke execute on function public.customers_ladder(uuid, int, uuid[]) from anon;
grant  execute on function public.customers_ladder(uuid, int, uuid[]) to authenticated;

revoke execute on function public.customers_top(uuid, int, int, uuid[]) from public;
revoke execute on function public.customers_top(uuid, int, int, uuid[]) from anon;
grant  execute on function public.customers_top(uuid, int, int, uuid[]) to authenticated;
