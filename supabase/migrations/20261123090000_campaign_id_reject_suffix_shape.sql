-- Campaign-id extraction: skip the "<adset id>_v2_…" shape.
--
-- Spec: docs/superpowers/specs/2026-11-23-campaign-key-meta-hierarchy-first-design.md
--
-- Astro Arun Pandit's ads (agency TeamPumpkin, 2026-11) arrive with
-- utm_id=<adset id>_v2_s04_i97938890_af2. That value is never a campaign id:
-- on all 2,864 such sessions the digits before the first underscore equal
-- the row's own ad set id. Read as a campaign it split one real campaign
-- into 763 keys.
--
-- The guard sits in the WHERE clause rather than on the result, so
-- `limit 1` moves on to the next matching parameter. A URL carrying both the
-- bad utm_id and a clean campaign_id therefore still yields the clean one,
-- and so does jsonb, which always orders utm_id before campaign_id (keys sort
-- by length first).
--
-- Still accepted: plain numeric ids, and slugs such as the test client's
-- 'june-test-01' (this function deliberately has no numeric guard).
-- Signatures are unchanged, so both attribution views pick this up as-is.

create or replace function public.metric_campaign_id_from_url(url text)
returns text language sql immutable parallel safe as $$
  select public.metric_normalize_key(m[1])
  from regexp_matches(
    url,
    '[?&]' || public.metric_campaign_id_key_pattern() || '=([^&#]*)',
    'gi'
  ) as m
  where public.metric_normalize_key(m[1]) is not null
    and public.metric_normalize_key(m[1]) !~ '^[0-9]{6,}_'
  limit 1
$$;

create or replace function public.metric_campaign_id_from_params(params jsonb)
returns text language sql immutable parallel safe as $$
  select public.metric_normalize_key(e.value)
  from jsonb_each_text(
    case when jsonb_typeof(params) = 'object' then params else '{}'::jsonb end
  ) as e
  where e.key ~* ('^' || public.metric_campaign_id_key_pattern() || '$')
    and public.metric_normalize_key(e.value) is not null
    and public.metric_normalize_key(e.value) !~ '^[0-9]{6,}_'
  limit 1
$$;

grant execute on function
  public.metric_campaign_id_from_url(text),
  public.metric_campaign_id_from_params(jsonb)
to anon, authenticated;
