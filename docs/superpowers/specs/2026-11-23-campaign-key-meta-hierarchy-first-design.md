# Campaign key: Meta's hierarchy first, URL as fallback

Short design (a small change). Decided with Sharan on 2026-11-23.

## Why

Astro Arun Pandit's agency (TeamPumpkin) tags ads with `utm_id=<adset id>_v2_s04_i97938890_af2` and sends no `campaign_id`. Both attribution views read the URL's `utm_id`/`campaign_id` as the campaign before they look at the ad's real campaign in `ads`. So the one live campaign (`120246787295620187`) splits into 763 campaign keys across sessions and 88 across payments, and the Ads page shows one row per fragment.

The corrected template has gone to the team (2026-11-23), but that only fixes future clicks. The 2,864 sessions and 196 payments already recorded each carry a clean ad id (`h_ad_id`/`ad_id`), and that ad's campaign is already synced in `ads`, so the history can be attributed exactly without touching Trace's rows.

## Evidence (live, 2026-11-23)

Rows where the URL campaign id and `ads.meta_campaign_id` are both known:

| Client | Agree | Disagree |
|---|---|---|
| Love School | 40,976 sessions, 3,116 payments | 0 |
| Occultyogis Vastu | 9,682 sessions, 936 payments | 0 |
| Astro Arun Pandit | 0 | 2,864 sessions, 196 payments |

All 2,864 Astro Arun Pandit values are `<digits>_…`, and in every one the digits equal that row's ad set id. No other client has that shape.

## Goals

- One campaign key per real Meta campaign for Astro Arun Pandit, history included.
- Zero change for every other client. The table above proves "Meta first" is a no-op wherever the two sources agree.
- A future agency that puts a non-campaign id into `utm_id` cannot fragment campaigns again whenever the ad resolves.

## Non-goals and anti-goals

- No writes to `sessions`/`payments`. The stored `campaign_id` columns stay null for these rows.
- No change to ad set or ad keys. The ad set source has 21 Love School sessions (of 41,250) that disagree with `ads`; that is a separate question and is out of scope.
- Anti-goal: changing any number for Love School or Occultyogis. If before/after counts differ for them, the change is wrong.

## Approaches

1. **Meta's hierarchy first, plus a guard on the URL fallback (chosen).** `campaign_key = coalesce(ads.meta_campaign_id, <URL campaign id>)` in both views, and `metric_campaign_id_from_url`/`_from_params` reject the `<digits>_…` shape, so the fallback skips it and takes a later `campaign_id` if one exists.
2. **Guard only.** Reject the suffix shape and let today's fallback reach `ads`. It is smaller, but a template that puts a clean ad set id in `utm_id` would still win silently.
3. **Template fix only.** It does not repair recorded rows. It has been done anyway, alongside approach 1.

## Design

- One migration, `create or replace`, column lists unchanged so dependent views and RPCs keep working:
  - `v_sessions_attributed` and `v_payments_attributed`: in the outer select, `campaign_key` becomes `COALESCE(a.meta_campaign_id, k.campaign_id_resolved)`. `attribution_tier` keeps its current order (ad, then ad set, then campaign), and its campaign branch uses the same flipped coalesce.
  - `metric_campaign_id_from_url` and `metric_campaign_id_from_params`: the `where` clause also requires `value !~ '^[0-9]{6,}_'`. Placing it in the `where` (not on the result) makes `limit 1` move on to the next matching parameter. The test client's `june-test-01` still passes.
- The name-resolution join (`v_ad_name_resolution`, scoped by `campaign_id_resolved`) is unchanged. It runs only when there is no ad id. With the guard, a suffix-shaped `utm_id` now yields null there instead of a key that never matches, so behaviour is identical.
- `security_invoker` stays on for both views.

## Verification

- Live tests (read-only, relationships not counts): for Astro Arun Pandit, every ad-tier row's `campaign_key` equals its ad's `ads.meta_campaign_id`. For each other client, per-campaign session and paid-payment counts are identical before and after (via `expectStableEqualCounts`). The guard functions get unit cases: the suffix shape gives null, a plain numeric id passes, `june-test-01` passes, and a URL with a suffix `utm_id` then a clean `campaign_id` returns the clean one.
- After applying: the Ads page for Astro Arun Pandit shows the ABO and CBO campaigns as two rows, with spend ₹55,141.29 and ₹3,852.52 (2026-11-06 to 2026-11-22).

## Left to the builder

The exact regex anchoring, test file placement, and whether the before/after comparison runs as a test or a one-off check during apply.
