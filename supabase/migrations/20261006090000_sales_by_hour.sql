-- ---------------------------------------------------------------------------
-- sales_by_hour — L1 sales and visits per IST hour of day.
-- Spec: docs/superpowers/specs/2026-10-06-sales-by-hour-design.md
--
-- Always 24 rows (generate_series), zeros included, ordered by hour.
--
-- RECONCILES WITH overview_kpis BY CONSTRUCTION. The window CTE and both
-- filters are copied from overview_kpis (migration 20260817090000), so the
-- 24 sales sum to l1_paid_count and the 24 visit counts to sessions_count.
-- tests/sales-by-hour-rpc.test.ts asserts it. Change one, change both.
--
-- Sales are bucketed by coalesce(paid_at, created_at), the exact timestamp
-- v_payments_attributed.day_ist is cut from, so a payment's hour and its day
-- can never disagree with the daily chart.
--
-- Visits read public.sessions, not v_sessions_attributed. The view is 1:1
-- with sessions (its only join is a LEFT JOIN to a subquery unique on the
-- join key) but pays for attribution regexes this count never uses. Measured
-- 2026-10-06, Love School all time, warm: view 361 ms, table 46 ms, both
-- 25,009 rows. The day filter below recomputes the view's own day_ist.
--
-- L1 only and no L2 arguments: upsells are out of scope (spec, Decisions).
-- security invoker: base-table RLS scopes every row; p_client_id is
-- defense-in-depth. Ratios are computed in TS (conversionRate), never here.
-- ---------------------------------------------------------------------------
create or replace function public.sales_by_hour(
  p_client_id uuid,
  p_days int default null,
  p_from date default null,
  p_to date default null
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

revoke execute on function public.sales_by_hour(uuid, int, date, date) from public;
revoke execute on function public.sales_by_hour(uuid, int, date, date) from anon;
grant execute on function public.sales_by_hour(uuid, int, date, date) to authenticated;
