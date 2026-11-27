-- campaign_key: take the campaign from Meta's hierarchy first, the URL second.
--
-- Spec: docs/superpowers/specs/2026-11-23-campaign-key-meta-hierarchy-first-design.md
-- Companion: 20261123090000_campaign_id_reject_suffix_shape.sql (the guard).
--
-- Why: Astro Arun Pandit's ads (agency TeamPumpkin, 2026-11) carry
-- utm_id=<adset id>_v2_…, which the URL extraction read as a campaign id and
-- which therefore outranked the real campaign in
-- coalesce(k.campaign_id_resolved, a.meta_campaign_id). One real campaign
-- split into hundreds of keys. Whenever the ad resolves, `ads` holds Meta's
-- own campaign → ad set → ad hierarchy, and that is authoritative; the URL
-- value is a fallback for rows whose ad does not resolve.
--
-- Evidence that the flip changes nothing for anyone else: measured
-- 2026-11-23, zero rows where a clean URL campaign id disagrees with
-- ads.meta_campaign_id for Love School and Occultyogis (and no other client
-- has a disagreement). The companion guard already regroups AAP's history;
-- this flip is defence-in-depth against a future clean-but-wrong utm_id.
--
-- Both views are rebuilt from their LIVE pg_get_viewdef (2026-11-27), with
-- exactly two expressions changed per view, both in the outer select:
--   campaign_key                      COALESCE(a.meta_campaign_id, k.campaign_id_resolved)
--   attribution_tier 'campaign' WHEN  COALESCE(a.meta_campaign_id, k.campaign_id_resolved)
-- Column names, types and order are unchanged. Ad set and ad expressions are
-- untouched. security_invoker stays on: without it the view leaks tenant data.

create or replace view public.v_sessions_attributed with (security_invoker = true) as
 WITH resolved AS (
         SELECT s.id,
            s.client_id,
            s.product_id,
            s.fingerprint,
            s.utm_source,
            s.utm_medium,
            s.utm_campaign,
            s.utm_content,
            s.utm_term,
            s.fbclid,
            s.gclid,
            s.referrer,
            s.landing_url,
            s.device_ram_gb,
            s.device_cpu_cores,
            s.device_brand,
            s.device_model,
            s.device_os,
            s.device_os_version,
            s.network_type,
            s.network_speed_kbps,
            s.fcp_ms,
            s.tti_ms,
            s.created_at,
            s.campaign_id,
            s.adset_id,
            s.ad_id,
            s.utm_params,
            COALESCE(metric_normalize_ad_id(s.ad_id), metric_ad_id_from_url(s.landing_url)) AS ad_id_resolved,
            COALESCE(metric_normalize_ad_id(s.adset_id), metric_adset_id_from_url(s.landing_url)) AS adset_id_resolved,
            COALESCE(metric_normalize_ad_id(s.campaign_id), metric_campaign_id_from_url(s.landing_url)) AS campaign_id_resolved,
            metric_normalize_key(s.utm_content) AS ad_name_raw
           FROM sessions s
        ), keyed AS (
         SELECT r.id,
            r.client_id,
            r.product_id,
            r.fingerprint,
            r.utm_source,
            r.utm_medium,
            r.utm_campaign,
            r.utm_content,
            r.utm_term,
            r.fbclid,
            r.gclid,
            r.referrer,
            r.landing_url,
            r.device_ram_gb,
            r.device_cpu_cores,
            r.device_brand,
            r.device_model,
            r.device_os,
            r.device_os_version,
            r.network_type,
            r.network_speed_kbps,
            r.fcp_ms,
            r.tti_ms,
            r.created_at,
            r.campaign_id,
            r.adset_id,
            r.ad_id,
            r.utm_params,
            r.ad_id_resolved,
            r.adset_id_resolved,
            r.campaign_id_resolved,
            r.ad_name_raw,
            nic.meta_ad_id AS ad_id_from_name
           FROM resolved r
             LEFT JOIN v_ad_name_resolution nic ON r.ad_id_resolved IS NULL AND nic.client_id = r.client_id AND nic.meta_campaign_id = r.campaign_id_resolved AND nic.ad_name = r.ad_name_raw
        )
 SELECT k.id,
    k.client_id,
    k.product_id,
    k.fingerprint,
    k.utm_source,
    k.utm_medium,
    k.utm_campaign,
    k.utm_content,
    k.utm_term,
    k.fbclid,
    k.gclid,
    k.utm_params,
    k.campaign_id,
    k.adset_id,
    k.ad_id,
    k.referrer,
    k.landing_url,
    k.device_ram_gb,
    k.device_cpu_cores,
    k.device_brand,
    k.device_model,
    k.device_os,
    k.device_os_version,
    k.network_type,
    k.network_speed_kbps,
    k.fcp_ms,
    k.tti_ms,
    k.created_at,
    metric_clean_utm_source(k.utm_source) AS utm_source_clean,
    COALESCE(k.ad_id_resolved, k.ad_id_from_name) AS ad_key,
        CASE
            WHEN k.ad_id_resolved IS NOT NULL THEN 'ad_id'::text
            WHEN k.ad_id_from_name IS NOT NULL THEN 'ad_name'::text
            ELSE 'none'::text
        END AS ad_key_type,
    COALESCE(k.adset_id_resolved, a.meta_adset_id) AS adset_key,
    COALESCE(a.meta_campaign_id, k.campaign_id_resolved) AS campaign_key,
        CASE
            WHEN COALESCE(k.ad_id_resolved, k.ad_id_from_name) IS NOT NULL THEN 'ad'::text
            WHEN COALESCE(k.adset_id_resolved, a.meta_adset_id) IS NOT NULL THEN 'adset'::text
            WHEN COALESCE(a.meta_campaign_id, k.campaign_id_resolved) IS NOT NULL THEN 'campaign'::text
            ELSE 'none'::text
        END AS attribution_tier,
    a.ad_name,
    a.adset_name,
    a.campaign_name,
    (k.created_at AT TIME ZONE 'Asia/Kolkata'::text)::date AS day_ist
   FROM keyed k
     LEFT JOIN ads a ON a.meta_ad_id = COALESCE(k.ad_id_resolved, k.ad_id_from_name) AND a.client_id = k.client_id;

create or replace view public.v_payments_attributed with (security_invoker = true) as
 WITH resolved AS (
         SELECT p.id,
            p.client_id,
            p.session_id,
            p.product_id,
            p.order_id,
            p.payment_id,
            p.gateway,
            p.status,
            p.amount,
            p.currency,
            p.customer_name,
            p.customer_email,
            p.customer_phone,
            p.utm_source,
            p.utm_medium,
            p.utm_campaign,
            p.fbclid,
            p.gclid,
            p.raw_payload,
            p.visit_count,
            p.minutes_to_convert,
            p.created_at,
            p.paid_at,
            p.utm_params,
            p.customer_data,
            p.campaign_id,
            p.adset_id,
            p.ad_id,
            p.landing_url,
            p.customer_id,
            COALESCE(metric_normalize_ad_id(p.ad_id), metric_ad_id_from_params(p.utm_params)) AS ad_id_resolved,
            COALESCE(metric_normalize_ad_id(p.adset_id), metric_adset_id_from_params(p.utm_params)) AS adset_id_resolved,
            COALESCE(metric_normalize_ad_id(p.campaign_id), metric_campaign_id_from_params(p.utm_params)) AS campaign_id_resolved,
            metric_normalize_key(p.utm_params ->> 'utm_content'::text) AS ad_name_raw
           FROM payments p
        ), keyed AS (
         SELECT r.id,
            r.client_id,
            r.session_id,
            r.product_id,
            r.order_id,
            r.payment_id,
            r.gateway,
            r.status,
            r.amount,
            r.currency,
            r.customer_name,
            r.customer_email,
            r.customer_phone,
            r.utm_source,
            r.utm_medium,
            r.utm_campaign,
            r.fbclid,
            r.gclid,
            r.raw_payload,
            r.visit_count,
            r.minutes_to_convert,
            r.created_at,
            r.paid_at,
            r.utm_params,
            r.customer_data,
            r.campaign_id,
            r.adset_id,
            r.ad_id,
            r.landing_url,
            r.customer_id,
            r.ad_id_resolved,
            r.adset_id_resolved,
            r.campaign_id_resolved,
            r.ad_name_raw,
            nic.meta_ad_id AS ad_id_from_name
           FROM resolved r
             LEFT JOIN v_ad_name_resolution nic ON r.ad_id_resolved IS NULL AND nic.client_id = r.client_id AND nic.meta_campaign_id = r.campaign_id_resolved AND nic.ad_name = r.ad_name_raw
        )
 SELECT k.id,
    k.client_id,
    k.session_id,
    k.product_id,
    k.order_id,
    k.payment_id,
    k.gateway,
    k.status,
    k.amount,
    k.currency,
    k.customer_name,
    k.customer_email,
    k.customer_phone,
    k.utm_source,
    k.utm_medium,
    k.utm_campaign,
    k.fbclid,
    k.gclid,
    k.utm_params,
    k.customer_data,
    k.raw_payload,
    k.campaign_id,
    k.adset_id,
    k.ad_id,
    k.landing_url,
    k.visit_count,
    k.minutes_to_convert,
    k.created_at,
    k.paid_at,
    metric_clean_utm_source(k.utm_source) AS utm_source_clean,
    COALESCE(k.ad_id_resolved, k.ad_id_from_name) AS ad_key,
        CASE
            WHEN k.ad_id_resolved IS NOT NULL THEN 'ad_id'::text
            WHEN k.ad_id_from_name IS NOT NULL THEN 'ad_name'::text
            ELSE 'none'::text
        END AS ad_key_type,
    COALESCE(k.adset_id_resolved, a.meta_adset_id) AS adset_key,
    COALESCE(a.meta_campaign_id, k.campaign_id_resolved) AS campaign_key,
        CASE
            WHEN COALESCE(k.ad_id_resolved, k.ad_id_from_name) IS NOT NULL THEN 'ad'::text
            WHEN COALESCE(k.adset_id_resolved, a.meta_adset_id) IS NOT NULL THEN 'adset'::text
            WHEN COALESCE(a.meta_campaign_id, k.campaign_id_resolved) IS NOT NULL THEN 'campaign'::text
            ELSE 'none'::text
        END AS attribution_tier,
    a.ad_name,
    a.adset_name,
    a.campaign_name,
    k.status = 'paid'::text OR k.paid_at IS NOT NULL AS is_paid,
    k.amount <= 500 AS is_test_payment,
    COALESCE(starts_with(c.razorpay_key_id, 'rzp_test'::text), false) AS is_test_client,
    (COALESCE(k.paid_at, k.created_at) AT TIME ZONE 'Asia/Kolkata'::text)::date AS day_ist,
    k.customer_id
   FROM keyed k
     LEFT JOIN ads a ON a.meta_ad_id = COALESCE(k.ad_id_resolved, k.ad_id_from_name) AND a.client_id = k.client_id
     LEFT JOIN clients c ON c.id = k.client_id;
