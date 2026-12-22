# L1 product filter: timings

Read-only runs against the live database on 2026-12-22, through the publishable key and RLS, one call at a time. Median of three calls, in milliseconds. Script: `scripts/product-filter-timing.ts`.

- **Before**: 04:48 UTC, before the migrations.
- **After**: ended 05:20 UTC, about 25 minutes after the migrations. "Filtered" uses the client's first product.

Gate from the plan: an unfiltered median may grow by 15% or 150 ms (whichever is larger); a filtered median must stay under 4,000 ms.

## Result

- Filtered: 56 of 56 under 4,000 ms.
- Unfiltered: 54 of 56 inside the limit. Two Occultyogis cells were just over it: `overview_kpis` 30d (605 against a limit of 571) and `funnel_breakdown` all-time (4,021 against 3,833).
- Both were then run old-versus-new, alternating in one session, with the old function body in a temporary function (run as the database owner, so without RLS cost on either side):

| Function | Old median | New median | Pairs |
|---|---|---|---|
| overview_kpis, Occultyogis 30d | 367 | 382 | 7 |
| funnel_breakdown campaign, Occultyogis all-time | 4177 | 4126 | 3 |

So the two misses are run-to-run noise, not a slowdown from the filter.

## All cells

| Client | Window | Function | Before | After | After, filtered |
|---|---|---|---|---|---|
| Astro Arun Pandit | 30d | overview_kpis | 1631 ¹ | 1204 | 1172 |
| Astro Arun Pandit | 30d | overview_revenue_daily | 146 | 104 | 204 |
| Astro Arun Pandit | 30d | overview_top_ads | 309 | 312 | 298 |
| Astro Arun Pandit | 30d | ads_breakdown | 1949 | 1996 | 2683 |
| Astro Arun Pandit | 30d | overview_day_payments | 99 | 84 | 103 |
| Astro Arun Pandit | 30d | ads_summary | 1206 | 1168 | 2050 |
| Astro Arun Pandit | 30d | overview_spend_daily | 94 | 106 | 1063 |
| Astro Arun Pandit | 30d | sales_by_hour | 261 | 288 | 281 |
| Astro Arun Pandit | 30d | customers_kpis | 407 | 413 | 1332 |
| Astro Arun Pandit | 30d | customers_by_ad | 360 | 410 | 1309 |
| Astro Arun Pandit | 30d | customers_ladder | 301 | 311 | 326 |
| Astro Arun Pandit | 30d | funnel_overview | 1064 | 993 | 921 |
| Astro Arun Pandit | 30d | customers_top | 299 | 312 | 307 |
| Astro Arun Pandit | 30d | funnel_breakdown | 3756 | 4041 | 3835 |
| Astro Arun Pandit | all-time | overview_kpis | 954 | 989 | 1126 |
| Astro Arun Pandit | all-time | overview_revenue_daily | 102 | 116 | 190 |
| Astro Arun Pandit | all-time | overview_top_ads | 285 | 327 | 307 |
| Astro Arun Pandit | all-time | ads_breakdown | 1899 | 2015 | 2712 |
| Astro Arun Pandit | all-time | overview_day_payments | 84 | 144 | 77 |
| Astro Arun Pandit | all-time | ads_summary | 1301 | 1230 | 2202 |
| Astro Arun Pandit | all-time | overview_spend_daily | 115 | 90 | 1169 |
| Astro Arun Pandit | all-time | sales_by_hour | 255 | 255 | 248 |
| Astro Arun Pandit | all-time | customers_kpis | 378 | 388 | 1570 |
| Astro Arun Pandit | all-time | customers_by_ad | 310 | 313 | 1392 |
| Astro Arun Pandit | all-time | customers_ladder | 307 | 307 | 306 |
| Astro Arun Pandit | all-time | funnel_overview | 929 | 971 | 843 |
| Astro Arun Pandit | all-time | customers_top | 313 | 312 | 299 |
| Astro Arun Pandit | all-time | funnel_breakdown | 3961 | 4244 | 3487 |
| Occultyogis Vastu | 30d | overview_kpis | 421 | 605 | 514 |
| Occultyogis Vastu | 30d | overview_revenue_daily | 97 | 110 | 156 |
| Occultyogis Vastu | 30d | overview_top_ads | 370 | 299 | 351 |
| Occultyogis Vastu | 30d | ads_breakdown | 1380 | 1402 | 1004 |
| Occultyogis Vastu | 30d | overview_day_payments | 68 | 102 | 83 |
| Occultyogis Vastu | 30d | ads_summary | 96 | 126 | 167 |
| Occultyogis Vastu | 30d | overview_spend_daily | 96 | 113 | 144 |
| Occultyogis Vastu | 30d | sales_by_hour | 131 | 150 | 120 |
| Occultyogis Vastu | 30d | customers_kpis | 370 | 376 | 410 |
| Occultyogis Vastu | 30d | customers_by_ad | 295 | 305 | 358 |
| Occultyogis Vastu | 30d | customers_ladder | 63 | 102 | 56 |
| Occultyogis Vastu | 30d | funnel_overview | 91 | 90 | 102 |
| Occultyogis Vastu | 30d | customers_top | 86 | 67 | 69 |
| Occultyogis Vastu | 30d | funnel_breakdown | 3312 | 3449 | 2522 |
| Occultyogis Vastu | all-time | overview_kpis | 421 | 457 | 500 |
| Occultyogis Vastu | all-time | overview_revenue_daily | 92 | 93 | 150 |
| Occultyogis Vastu | all-time | overview_top_ads | 284 | 309 | 309 |
| Occultyogis Vastu | all-time | ads_breakdown | 1545 | 1556 | 1549 |
| Occultyogis Vastu | all-time | overview_day_payments | 78 | 78 | 81 |
| Occultyogis Vastu | all-time | ads_summary | 629 | 653 | 1145 |
| Occultyogis Vastu | all-time | overview_spend_daily | 102 | 99 | 732 |
| Occultyogis Vastu | all-time | sales_by_hour | 114 | 130 | 111 |
| Occultyogis Vastu | all-time | customers_kpis | 377 | 365 | 1035 |
| Occultyogis Vastu | all-time | customers_by_ad | 357 | 361 | 976 |
| Occultyogis Vastu | all-time | customers_ladder | 249 | 254 | 256 |
| Occultyogis Vastu | all-time | funnel_overview | 240 | 276 | 167 |
| Occultyogis Vastu | all-time | customers_top | 307 | 303 | 312 |
| Occultyogis Vastu | all-time | funnel_breakdown | 3333 | 4021 | 3736 |

¹ Timed out on the first, cold call; this is the median of four calls made straight after (1096, 1809, 3468, 1452).

## Whole pages, queries fired together

Astro Arun Pandit. Each line is two runs, total ms; brackets name any single call over 3,000 ms. "MNW" ticks both numerology products.

```
30 overview off 2459 | 1988
30 overview MNW 2968 | 2918
30 ads off 3167 | 2947
30 ads MNW 3929 | 3866
30 customers off 989 | 884
30 customers MNW 2400 | 2199
all overview off 2048 | 1920
all overview MNW 3629 [ads_summary 3629] | 3880 [ads_summary 3880]
all ads off 4284 [ads_breakdown 3133] | 3240
all ads MNW 3913 | 4271
all customers off 654 | 699
all customers MNW 1846 | 1978
```

## Already slow before this change

- **Cold funnel.** After a quiet spell the session data is not in memory. The original funnel query, without the filter, took 10.2 s, of which 7.2 s was disk reads, so the first load can hit the 8 s timeout.
- **Funnel "page" lens on Astro Arun Pandit.** The original SQL takes 6.1 s even without RLS and times out intermittently through the app. About 2.3 s of that is a join to `v_sessions_attributed` that the page and product lenses do not use (3.8 s without it).
- **A separate L2 window over a long range.** The gate script never sets one. Old versus new for Astro Arun Pandit, same results from both:

| Call | Old | New | New, MNW ticked |
|---|---|---|---|
| overview_revenue_daily, all-time L1 + L2 window over every L2 day | 8076, 8075 | 7948, 7926 | not measured |
| overview_kpis, 30d L1 + L2 window 10-21 Dec | 3391, 3119 | 3214, 3215 | 2460, 2454 |

  The all-time case is at the 8 s timeout with or without the filter. The same 30d KPI call took 6.1 s (7.8 s with MNW) a minute earlier, while the database was busier, so there is little headroom.

## Live tests, 2026-12-22

Eight read-only files run in turn: 125 of 137 tests pass. Eleven failures are timeouts: `funnel_breakdown` page lens (3), `funnel_overview` (2), a separate L2 window (5), and one drill-down test that hit its own 30 s limit. The twelfth is the `customers-rpcs` cohort test already listed in STATUS. Because two of the new filter tests stop at the page lens, their later checks (product lens and day payments, "all ticked equals none ticked") have not run.

## Speed fix applied, 2026-12-22

Migration `20261222090000_speed_funnel_and_l2_window.sql`, live as `speed_funnel_and_l2_window`. The four replaced bodies match the file by md5; one signature each; anon still has no execute.

**Same results, old against new:** `overview_kpis` 6 of 6, `overview_revenue_daily` 6 of 6, `overview_day_payments` 8 of 8, `funnel_breakdown` 5 of 5, all compared before applying, for Astro Arun Pandit. The old all-time "page" lens was too slow to compare on every setting.

**Live, through RLS, Astro Arun Pandit, one call at a time (ms, two runs):**

| Call | No filter | MNW ticked |
|---|---|---|
| Funnel page, 30d | 7090, 3299 | 3222, 2569 |
| Funnel page, all-time | 2509, 2973 | 4143, 2364 |
| Funnel product, 30d | 860, 1941 | 3159, 717 |
| Funnel product, all-time | 810, 3481 | 2253, 1022 |
| Funnel campaign, 30d | 1840, 1730 | 1857, 1687 |
| Funnel campaign, all-time | 1795, 1742 | 1621, 1570 |
| Funnel ad drill, 30d | 1877, 1793 | |
| funnel_overview, all-time | 1021, 769 | |
| overview_kpis, 30d + full L2 window | 1281, 1134 | |
| overview_kpis, all-time + full L2 window | 1119, 1133 | |
| overview_revenue_daily, 30d + full L2 window | 262, 292 | |
| overview_revenue_daily, all-time + full L2 window | 263, 253 | |

The 7090 was the first funnel call of the run. A cold first load can still come close to the 8 s limit, because the session data has to be read from disk.

**Live tests:** `product-filter-rpcs` 35 of 35 (including the checks that had never run), `funnel-rpcs` 14 of 14, `overview-rpcs` 25 of 25, `overview-day-drilldown` 11 of 12. The one failure hit the test's own 30 s limit, not a database timeout; it makes one call per day with an L2 sale, passes in 37 s, and now has a 90 s limit.
