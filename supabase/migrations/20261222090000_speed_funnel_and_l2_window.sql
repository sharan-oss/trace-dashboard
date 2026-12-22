-- Speed: Funnel lenses and separate L2 windows (2026-12-22)
--
-- Same signatures, same results, less work. `create or replace` is safe here
-- because no argument list changes: no second overload, and grants are kept.
--
--   funnel_breakdown          (1) attributed every client's sessions for every
--                             lens, including page and product, which never
--                             read it; (2) fetched sessions one by one in id
--                             order, i.e. random disk reads (24 s of 31 s, all
--                             time, Astro Arun Pandit); (3) carried full landing
--                             urls through the whole query.
--   overview_kpis             with an L2 window, ran the whole payment
--   overview_revenue_daily    attribution view once PER L2 payment. Now once.
--   overview_day_payments     same per-payment lookup; the row it needs was
--                             already joined.
--
--   funnel_overview           same random disk reads (8.8 s stall, all time); body
--                             unchanged, only random_page_cost is set.
--
-- Settings:
--   plan_cache_mode = force_custom_plan   funnel_breakdown only: which branch runs depends on
--                             p_dimension; a cached generic plan cannot use it.
--   random_page_cost = 4      the project default (1.1) says random reads cost
--                             about the same as sequential ones. On this disk,
--                             with sessions larger than memory, they do not.
--
-- Function bodies are otherwise those of 20261221090000, where the comments
-- explaining each rule live.

create or replace function public.funnel_breakdown(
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
set plan_cache_mode = force_custom_plan
set random_page_cost = 4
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
  segs as materialized (
    -- One narrow (session, segment) row per session of this client. Only the
    -- branch the lens needs runs; product reads its key off the funnel row.
    -- Landing urls are cut down to the page here so ~700-byte urls are not
    -- carried through the join, the sort and the grouping.
    select sa.id,
           case p_dimension when 'campaign' then sa.campaign_key else sa.ad_key end as seg
    from v_sessions_attributed sa
    where p_dimension in ('campaign', 'ad')
      and sa.client_id = p_client_id
      and (p_dimension <> 'ad' or sa.campaign_key = p_campaign)
    union all
    select s.id, metric_normalize_landing_page(s.landing_url)
    from sessions s
    where p_dimension = 'page'
      and s.client_id = p_client_id
  ),
  base as (
    select
      f.reached_page_load as r1,
      f.reached_form_open as r2,
      f.reached_form_start as r3,
      f.reached_form_submit as r4,
      f.reached_payment_open as r5,
      f.reached_payment_complete as r6,
      case p_dimension when 'product' then f.product_id::text else g.seg end as seg
    from v_funnel_by_session f
    left join segs g on g.id = f.session_id
    cross join cutoff c
    where f.client_id = p_client_id
      and (c.from_day is null or f.day_ist >= c.from_day)
      and (p_dimension <> 'ad' or g.id is not null)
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

create or replace function public.overview_kpis(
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
  first_buy as materialized (
    -- Each customer's first purchase, looked up once. Skipped entirely (a
    -- one-time filter on parameters) when neither an L2 window nor a product
    -- filter is set, so the plain view pays nothing for it.
    select cu.id as customer_id, va.day_ist, va.product_id
    from customers cu
    join v_payments_attributed va on va.id = cu.l1_payment_id
    where cu.client_id = p_client_id
      and ((p_l2_from is not null and p_l2_to is not null)
           or coalesce(cardinality(p_product_ids), 0) > 0)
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
    left join first_buy fb on fb.customer_id = ep.customer_id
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
          and fb.customer_id is not null
          and (w.from_day is null or fb.day_ist >= w.from_day)
          and (w.to_day is null or fb.day_ist <= w.to_day))
      )
      and (coalesce(cardinality(p_product_ids), 0) = 0 or fb.product_id = any(p_product_ids))
  ),
  l2_unassigned as (
    select coalesce(sum(ep.amount), 0)::bigint as revenue
    from external_payments ep
    cross join win w
    left join first_buy fb on fb.customer_id = ep.customer_id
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
          and fb.customer_id is not null
          and (w.from_day is null or fb.day_ist >= w.from_day)
          and (w.to_day is null or fb.day_ist <= w.to_day))
      )
      and fb.customer_id is null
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

create or replace function public.overview_revenue_daily(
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
  first_buy as materialized (
    -- Each customer's first purchase, looked up once. Skipped entirely (a
    -- one-time filter on parameters) when neither an L2 window nor a product
    -- filter is set, so the plain view pays nothing for it.
    select cu.id as customer_id, va.day_ist, va.product_id
    from customers cu
    join v_payments_attributed va on va.id = cu.l1_payment_id
    where cu.client_id = p_client_id
      and ((p_l2_from is not null and p_l2_to is not null)
           or coalesce(cardinality(p_product_ids), 0) > 0)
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
    left join first_buy fb on fb.customer_id = ep.customer_id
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
          and fb.customer_id is not null
          and (w.from_day is null or fb.day_ist >= w.from_day)
          and (w.to_day is null or fb.day_ist <= w.to_day))
      )
      and (coalesce(cardinality(p_product_ids), 0) = 0 or fb.product_id = any(p_product_ids))
    group by 1
  )
  select coalesce(l1.d, l2.d) as day,
         coalesce(l1.revenue, 0)::bigint as l1_revenue_paise,
         coalesce(l2.revenue, 0)::bigint as l2_revenue_paise
  from l1
  full outer join l2 on l1.d = l2.d
  order by 1;
$$;

create or replace function public.overview_day_payments(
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
          and va.id is not null
          and (w.from_day is null or va.day_ist >= w.from_day)
          and (w.to_day is null or va.day_ist <= w.to_day))
      )
      and (coalesce(cardinality(p_product_ids), 0) = 0 or va.product_id = any(p_product_ids))
      and (coalesce(ep.paid_at, ep.created_at) at time zone 'Asia/Kolkata')::date = p_day
  ),
  merged as (
    select * from l1
    union all
    select * from l2
  )
  select
    m.arm, m.row_id, m.paid_at, m.amount, m.customer_id,
    m.customer_name, m.customer_email, m.product_name, m.source,
    m.ad_key, m.ad_name, m.campaign_name, m.acquired_day_ist, m.has_test,
    m.payment_method
  from merged m
  order by m.arm, m.amount desc, m.row_id
  limit greatest(p_limit, 0);
$$;

alter function public.funnel_overview(uuid, int, uuid[]) set random_page_cost = 4;
