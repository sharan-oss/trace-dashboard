# L1 product filter — design

Date: 2026-12-21. Status: **draft, awaiting Sharan's approval.** Nothing is built.

## Why

A client can run several front-end products at once. Astro Arun Pandit runs two
webinar funnels through three Trace products:

| Product (slug) | Paid L1 | L2 from its buyers (2026-12-21) |
|---|---|---|
| `mega-numerology-webinar-fb` | 2,138 | 86 payments, ₹5,41,312 |
| `mega-numerology-webinar-ga` | 17 | none |
| `mega-astrology-webinar-fb` | 430 | 20 payments, ₹1,02,933 |

The dashboard blends them. Sharan cannot answer "what did the numerology webinar
(MNW) earn in L2, and what did it cost?" The goal is to pick one or more L1
products and have **every number on the dashboard** describe only that funnel,
so each webinar can be judged as its own business.

## Goals

1. A multi-select product filter on Overview, Ads, Customers and Funnel. "MNW" =
   tick the FB and GA products.
2. One rule per kind of number, defined once in the database, so pages cannot
   disagree.
3. With nothing selected, every number is exactly what it is today.
4. No measurable slowdown on the unfiltered path. The database is on Supabase's
   Nano tier with an 8 s statement timeout and several reads already near it.

## Non-goals

- Filtering by **what was sold in L2** (the product-name filter from the
  2026-12-04 investigation). Separate feature; this one filters by where the
  customer came from. So "L2 from astrology buyers" still includes numerology
  courses those people bought.
- Named product groups ("MNW"), saved default selections, per-user preferences.
- Any change to Trace (`sharan-oss/trace`) or to rows in any table.
- Fixing the existing query timeouts.
- The customer detail sheet, the record-payment flow, sync status. Unchanged.

## Anti-goals (would make this a failure even if it "works")

- Two pages showing different numbers for the same selection and dates.
- A filter that is on without the user seeing that it is on.
- Any change to an unfiltered number.
- Money disappearing: an amount that is in "All products" but in no product's
  view, with no explanation on screen.

## Approaches considered

**A. One optional filter input on every aggregate function (chosen).** The
selection lives in the URL; each database function takes `p_product_ids uuid[]`
(null = all). Touches 14 functions and one view in one migration. Chosen because
Sharan asked to see *results* by product, and it is the only option that keeps
every page in agreement.

**B. A "by product" table on Overview, no filter.** One new function, nothing
existing changes. Rejected: answers only the headline, cannot show one funnel's
ads, hours or customers, and does not grow into A.

**C. Filter in the app.** Rejected: pages would download raw rows, and the rules
would live outside the database, against the project's single-definition rule.

Sharan picked A on 2026-12-21, and picked multi-select over single-select and
named groups.

## The rules (the heart of the design)

`P` = the selected product ids. Null or empty = no filter.

| Number | Counts when |
|---|---|
| Sessions, funnel stages, visits by hour | `sessions.product_id` is in `P` |
| L1 payments (count, revenue, by ad, by hour) | `payments.product_id` is in `P` |
| L2 payments (count, revenue, by ad, by day) | the product of the customer's **first** purchase (`customers.l1_payment_id` → that payment's `product_id`) is in `P` |
| Customers (cohort, ladder, top, People list) | same: the customer's first-purchase product is in `P`. Their lifetime value is still counted in full, as the Customers section already does. |
| Ad spend | the ad's **campaign** is owned by a product in `P` (below) |

Decided with Sharan: a person who bought two webinars has their L2 counted under
the one they bought **first**. This is the acquisition link the dashboard already
uses to credit L2 to an ad, so no new concept is introduced. Their second ₹99
purchase still counts as an L1 sale of the second product.

### Campaign ownership (for spend)

Meta spend has no product on it. It is assigned through tracked visits:

- A campaign is **owned** by the single product that most of its sessions landed
  on **inside the selected L1 date window**. Ties break on the lower product id
  so the answer is deterministic.
- An ad's spend follows its campaign (`ads.meta_campaign_id`).
- A campaign with spend but **no** tracked session in the window has no owner.
  Its spend appears under "All products" only, and is reported as
  **unassigned spend** (see UI) whenever a filter is on.

Why single owner rather than "any visit": a mixed campaign would otherwise count
in full under both products and the parts would exceed the whole.
Why campaign and not ad: an ad with spend and zero tracked visits is common;
a campaign with none is rare.
Why inside the window: measured 2026-12-21 on this client (71,512 sessions),
grouping `v_sessions_attributed` by campaign and product takes ~2.6 s all-time
and ~0.9 s for 30 days. All-time on every call is not affordable.

Five functions carry spend and all five must apply ownership when a filter is
on: `ads_breakdown`, `ads_summary`, `overview_spend_daily`, `customers_kpis`,
`customers_by_ad`. Only the first two already scan sessions in the window; for
the other three ownership is a **new** scan, paid only when a filter is on
(the unfiltered path must skip it entirely). Customers is often viewed all-time,
so `customers_kpis`/`customers_by_ad` filtered all-time is the likeliest call to
fail the performance gate. If it does, stop and bring options to Sharan; do not
ship CAC computed from unfiltered spend, which would be badly wrong.

Evidence it is sound: in the last 40,000 sessions each of the 8 named campaigns
landed on exactly one product. One unrecognised campaign id (115 sessions) was
mixed 71/44.

Define ownership **once**, as one SQL function (suggested
`metric_campaign_owner(p_client_id, p_from_day, p_to_day)` returning
`campaign_key, product_id`), and have every spend-bearing function call it.

## Database changes (one migration)

Add `p_product_ids uuid[] default null` as the **last** parameter of:

- Overview: `overview_kpis`, `overview_revenue_daily`, `overview_top_ads`,
  `overview_day_payments`, `overview_spend_daily`
- Ads: `ads_breakdown`, `ads_summary`
- Hourly: `sales_by_hour`
- Customers: `customers_kpis`, `customers_by_ad`, `customers_ladder`,
  `customers_top`
- Funnel: `funnel_overview`, `funnel_breakdown`

Also:

- `v_customers_attributed` gains one appended column, `l1_product_id` (the
  product of `l1_payment_id`). The Customers functions and the People list
  (`getCustomersPage`, a direct read) filter on it.
- `ads_summary` and `customers_kpis` each gain one returned column,
  `spend_unassigned_paise`: spend in the window from campaigns with no owner.
  Returned as 0 when no filter is on.
- `overview_kpis` gains one returned column, `l2_unassigned_paise`: captured L2
  in the window that has no first product (no `customer_id`, or a customer with
  no `l1_payment_id`). Returned as 0 when no filter is on. Verified 2026-12-21:
  this is ₹0 for every client today, so it is a guard for the future.
- New `metric_campaign_owner` function as above.

Constraints the builder must respect (all are existing project doctrine):

- **Drop then create**, never `create or replace`, for any function whose
  argument list changes. A replace leaves the old signature as a second overload
  and PostgREST then rejects every call (PGRST203). Re-issue the
  `revoke … from public, anon` / `grant … to authenticated` lines for each new
  signature.
- `security invoker` everywhere; `p_client_id` stays as defence in depth. The
  product filter only ever narrows a result, so it cannot widen what RLS allows:
  another tenant's product id simply matches nothing.
- Every predicate takes the form `(p_product_ids is null or … = any(p_product_ids))`
  with an empty array treated as null, so the unfiltered path stays today's SQL.
- Keep L1 and L2 aggregated in separate CTEs; keep the `external_order_id`
  dedupe guard in every L2 arm.
- Read attribution off the views; never re-derive it.
- `sessions.product_id` and `payments.product_id` are both `NOT NULL` in the
  live schema (verified 2026-12-21, zero null rows for any client), so there is
  no "no product" residue for sessions or L1 and the parts-sum-to-whole tests
  hold exactly. Funnel's existing "No product" label is unreachable today.
- In filtered mode an L2 payment with no `customer_id`, or whose customer has no
  `l1_payment_id` (a hand-recorded L2-only customer), has no first product and
  is excluded. It still
  counts under "All products". This mirrors the existing cohort-mode rule.
- The migration touches no table rows and no Trace-owned table definition.

## App changes

- **URL state.** `?products=<slug>,<slug>` using `products.slug` (unique per
  client, readable, shareable). Absent = all. A new `src/lib/product-filter.ts`
  parses it against the selected client's products: unknown slugs are dropped;
  if nothing valid remains, or every product is ticked, the filter is off and
  the param is removed. Switching client therefore clears it by construction.
- **Queries.** Each query helper in `src/lib/queries/{overview,ads,customers,funnel,hourly}.ts`
  passes `p_product_ids` (null when off). One new read: the client's products
  (`id, slug, name`), under RLS.
- **Carrying the filter between pages.** Sidebar links are bare paths today, so
  even the date range is lost on navigation. The sidebar must append the current
  `products` param to its links. (Carrying the date range too is out of scope.)
- **Tabs and pickers** already preserve unknown params (`DateRangePicker.commit`
  copies the existing query string); verify each link builder on the four pages
  does the same.

## What the user sees

Shown only when the selected client has two or more products. Sits to the left
of the date picker on all four pages.

```
[ Products: All ▾ ]  [ Last 30 days ▾ ]

open:
  ☑ Mega Numerology Webinar FB
  ☑ Mega Numerology Webinar GA
  ☐ Mega Astrology Webinar FB
  ─────────────────────────────
  Clear                 [ Apply ]
```

- Button label: "All products", the product's name when one is ticked,
  "N products" otherwise. When a filter is on the button uses the indigo
  highlight style, so the filter is never silently on.
- Changes apply together on **Apply** (one page load, not one per tick).
- When a filter is on and unassigned spend in the window is above zero, the
  spend figure on Overview, Ads and Customers shows a quiet note:
  "₹X of spend isn't tied to a product and is left out."
- Same pattern for L2 on Overview when `l2_unassigned_paise` is above zero:
  "₹X of L2 isn't tied to a product and is left out."
- Ads → Ads (cards) tab: the cards come from the full `ads` list overlaid with
  `ads_breakdown`. When a filter is on, hide cards with no spend, sessions or
  sales in the filtered result, so the other funnel's ads don't show as rows of
  zeros. Unfiltered behaviour is unchanged.
- Built from the existing `dropdown-menu` component and design tokens; no new
  colours, no shadows. Sharan signs off the look from a running preview before
  it ships.
- Funnel keeps its "by product" lens; with a filter on it simply lists the
  ticked products.

## How we know it is right (tests)

Read-only, against live data, asserting relationships, not absolute numbers:

1. **Nothing selected = every product selected** for sessions, L1 count and L1
   revenue, in every function.
2. **Parts sum to the whole.** Over the client's products taken one at a time:
   Σ sessions, Σ L1 count, Σ L1 revenue equal the unfiltered values;
   Σ spend + unassigned spend = unfiltered spend (in `ads_summary` and in
   `customers_kpis`); Σ L2 + unassigned L2 = unfiltered L2.
3. **Pages agree under a filter:** `overview_kpis` L2 = Σ `overview_top_ads` L2
   = Σ `ads_breakdown` ad-tier L2; `overview_kpis` L1 = Σ `overview_revenue_daily`
   L1; `sales_by_hour` totals = `overview_kpis` L1 count and sessions.
4. **Tenant safety:** a client-scoped login passing another client's product id
   gets empty results, never another tenant's rows.
5. **URL parsing** unit tests: unknown slug, all ticked, empty, duplicate,
   another client's slug.

Because rows arrive while tests run, comparisons use the suite's existing
retry helper pattern.

## Performance check (a gate, not a nice-to-have)

Before the migration: record timing of all 14 functions for Astro Arun Pandit
and Occultyogis at 30 days and all-time, unfiltered. After: same calls must be
within noise unfiltered, and every filtered call must finish under 4 s warm. If
`metric_campaign_owner` breaks that, stop and bring it back to Sharan rather
than ship a slow page.

## Rollout

1. Sharan approves this design, then the plan.
2. Migration applied **only on Sharan's explicit go** (it is a production
   change; DDL also makes first loads slow for a few minutes, so pick a quiet
   time). The new parameter is optional and last, so the live app keeps working
   between the migration and the deploy.
3. App deployed. Rollback = redeploy the previous app; the migration can stay.

## Left to the builder

- Exact SQL shape of each predicate and whether `metric_campaign_owner` is
  inlined as a CTE where a function already scans sessions.
- Component structure and file names beyond those named here.
- Whether `funnel_overview`/`funnel_breakdown`/Customers functions also need
  drop-and-create (yes if their argument list changes).

## Calls I made that Sharan did not explicitly decide

- Slugs in the URL, ids to the database.
- Filter hidden for single-product clients.
- Apply button rather than instant update.
- Ownership by campaign, single owner, inside the date window.
- L2-only hand-recorded customers are excluded when a filter is on.
- The sidebar carries the product filter but not the date range.
- Customers spend (CAC, LTV:CAC) is filtered by the same ownership rule.
- Unassigned L2 gets the same on-screen note as unassigned spend.
- Under a filter, zero-activity ad cards are hidden.
