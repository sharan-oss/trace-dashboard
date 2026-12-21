# L1 Product Filter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A multi-select "Products" filter that scopes every number on Overview, Ads, Customers and Funnel to the ticked L1 products.

**Architecture:** The selection lives in the URL as `?products=<slug>,<slug>`. Each of 14 database functions gains one optional trailing input, `p_product_ids uuid[]` (null = all), and applies one shared rule per kind of number. Spend is assigned through a single new SQL function, `metric_campaign_owner`.

**Tech Stack:** Next.js 16 App Router (read `node_modules/next/dist/docs/` before writing page code), TypeScript strict, Supabase Postgres 17 via publishable key + RLS, Vitest against the live database, shadcn `dropdown-menu`.

**Spec:** `docs/superpowers/specs/2026-12-21-l1-product-filter-design.md` — read it first; this plan does not repeat its reasoning.

## Global Constraints

- **Three stop-gates need Sharan's explicit, fresh yes:** applying any migration, running any live test or timing script (`npm test` writes to the live DB — never run the whole suite; run only the files named here), and pushing/deploying. Without a yes, stop and report.
- Work on a branch `feat/l1-product-filter`. Do not touch Sharan's uncommitted files: `.gitignore`, `memory.md`, `src/proxy.ts`, `src/app/new/`, `docs/superpowers/research/2026-08-30-*`.
- Publishable key + RLS only. No service-role key anywhere. All new SQL is `security invoker`, `set search_path = public`.
- No writes to any table row. No change to a Trace-owned table definition.
- **Drop then create** every function whose argument list changes (a `create or replace` leaves a second overload and PostgREST fails with PGRST203). After each create: `revoke execute … from public; revoke execute … from anon; grant execute … to authenticated;` on the new signature.
- Filter predicate, everywhere, exactly this shape so the unfiltered path is today's SQL: `(coalesce(cardinality(p_product_ids), 0) = 0 or <product expr> = any(p_product_ids))`. Call this **FILTER_OFF-or-match** below.
- Keep L1 and L2 in separate CTEs; keep the `external_order_id` dedupe guard in every L2 arm; read attribution off the views only.
- UI: tokens from `globals.css` only, no shadows, indigo is the only highlight colour, icons ≤ 18 px.
- Order of release: migrations first, app second (the app always sends `p_product_ids`, which the old functions reject).
- Exact copy: button `All products` / `<product name>` / `N products`; notes `₹X of spend isn't tied to a product and is left out.` and `₹X of L2 isn't tied to a product and is left out.`

## Review Focus

1. A bookmarked `?products=` slug that belongs to another client or no longer exists → page loads showing all products, param ignored. (Task 1 test)
2. Every product ticked → identical to none ticked; the param is dropped from the URL. (Task 1 test)
3. Product filter combined with the L2 split window → both apply together; filtered split L2 is never more than unfiltered split L2. (Task 2 test)
4. A campaign with spend and no tracked session in the window → its spend is in no product view and equals `spend_unassigned_paise`. (Task 3 test)
5. A day opened from the revenue chart under a filter → the drill-down rows sum to that day's filtered bar. (Task 2 test)

## File Structure

| File | Responsibility |
|---|---|
| `src/lib/product-filter.ts` (new) | Parse/serialize the URL param; label; carry param onto an href |
| `tests/product-filter.test.ts` (new) | Pure unit tests for the above |
| `supabase/migrations/20261221090000_product_filter_core.sql` (new) | `v_customers_attributed.l1_product_id`; 9 functions with no spend |
| `supabase/migrations/20261221090100_product_filter_spend.sql` (new) | `metric_campaign_owner`; 5 spend-bearing functions |
| `tests/product-filter-rpcs.test.ts` (new) | Live read-only invariants |
| `scripts/product-filter-timing.ts` (new) | Read-only before/after timings |
| `src/lib/queries/{overview,ads,customers,funnel,hourly}.ts` | Pass `p_product_ids`; `getProducts` |
| `src/components/product-filter.tsx` (new) | The dropdown |
| `src/components/sidebar-nav.tsx`, four `page.tsx` files | Wiring, notes, card hiding |

---

### Task 1: URL state for the filter

**Files:**
- Create: `src/lib/product-filter.ts`
- Test: `tests/product-filter.test.ts`

**Interfaces — Produces:**
```ts
export type ProductOption = { id: string; slug: string; name: string };
export type ProductFilter = { ids: string[] | null; slugs: string[] }; // ids null = filter off
export const PRODUCTS_PARAM = "products";
export function parseProductFilter(param: string | string[] | undefined, products: ProductOption[]): ProductFilter;
export function serializeProductFilter(slugs: string[], products: ProductOption[]): string | null; // null = remove param
export function productFilterLabel(filter: ProductFilter, products: ProductOption[]): string;
export function withProductsParam(href: string, currentSearch: string): string;
```

- [ ] **Step 1: Write failing tests** in `tests/product-filter.test.ts` with `P = [{id:"a",slug:"mnw-fb",name:"MNW FB"},{id:"b",slug:"mnw-ga",name:"MNW GA"},{id:"c",slug:"maw-fb",name:"MAW FB"}]`:
  - `parseProductFilter(undefined, P)` → `{ids:null, slugs:[]}`
  - `"mnw-fb,mnw-ga"` → `ids ["a","b"]`, `slugs ["mnw-fb","mnw-ga"]`
  - `"mnw-fb,nope"` → `ids ["a"]`; `"nope"` → `ids null`; `""` → `ids null`
  - `"mnw-fb,mnw-fb"` → `ids ["a"]`; `"maw-fb,mnw-fb"` → slugs returned in `P` order
  - all three slugs → `ids null`, `slugs []`
  - array input `["mnw-fb","maw-fb"]` → uses the first element only
  - `parseProductFilter("mnw-fb", [P[0]])` (one-product client) → `ids null`
  - `serializeProductFilter([], P)` → `null`; all three → `null`; `["mnw-ga","mnw-fb"]` → `"mnw-fb,mnw-ga"`
  - label: off → `"All products"`; one → `"MNW FB"`; two → `"2 products"`
  - `withProductsParam("/ads", "range=7d&products=mnw-fb")` → `"/ads?products=mnw-fb"`; with no products in search → `"/ads"`; `"/ads?tab=ads"` + products → `"/ads?tab=ads&products=mnw-fb"`
- [ ] **Step 2:** `npx vitest run tests/product-filter.test.ts` → FAIL (module missing). This file is pure; no gate needed.
- [ ] **Step 3:** Implement the five exports.
- [ ] **Step 4:** Same command → PASS. `npm run typecheck` → clean.
- [ ] **Step 5:** Commit `feat(filter): product filter URL state`.

---

### Task 2: Core migration — everything without spend

**Files:**
- Create: `supabase/migrations/20261221090000_product_filter_core.sql`
- Create: `tests/product-filter-rpcs.test.ts`
- Modify: `src/lib/queries/overview.ts`, `hourly.ts`, `funnel.ts`, `customers.ts`

**Interfaces — Consumes:** `ProductOption` (Task 1).
**Produces:**
- SQL, each with trailing `p_product_ids uuid[] default null`: `overview_kpis`, `overview_revenue_daily`, `overview_top_ads`, `overview_day_payments`, `sales_by_hour`, `funnel_overview`, `funnel_breakdown`, `customers_ladder`, `customers_top`.
- `overview_kpis` returns one extra trailing column `l2_unassigned_paise bigint`.
- `v_customers_attributed` gains trailing column `l1_product_id uuid`.
- TS: `getProducts(supabase, clientId): Promise<ProductOption[]>` in `overview.ts` (reads `products`, `id, slug, name`, ordered by `created_at`). Every query helper for the nine functions takes a final optional `productIds: string[] | null = null` and sends it as `p_product_ids`. `OverviewKpis` gains `l2_unassigned_paise: number`. `getCustomersPage` takes the same final parameter and applies `.in("l1_product_id", productIds)` when non-null.

SQL rules (start each function from its **latest** definition: `20260817090000` for the overview trio, `20260915090000` for `overview_day_payments`, `20261006090000` for `sales_by_hour`, `20260816100000` for funnel, `20260816090200` for customers; the view from `20260816090100`):
- Sessions arms: FILTER_OFF-or-match on `product_id` of the session (`v_sessions_attributed.product_id`, `sessions.product_id`, `v_funnel_by_session.product_id`).
- L1 arms: FILTER_OFF-or-match on `v_payments_attributed.product_id`.
- L2 arms: FILTER_OFF-or-match on the first-purchase product, `va.product_id` where `va` is `customers.l1_payment_id → v_payments_attributed`. `overview_top_ads` and `overview_day_payments` already join `va`; in `overview_kpis` and `overview_revenue_daily` add it as an `exists(...)` inside the L2 `where`, applied in both split and non-split modes.
- `l2_unassigned_paise`: 0 when the filter is off; otherwise the sum of L2 rows passing the same window and dedupe predicates whose first-purchase product is null (no `customer_id`, or `l1_payment_id` null).
- View: `create or replace view … with (security_invoker = true)`, identical select list plus `pa.product_id as l1_product_id` **last**; re-issue its `revoke … from public, anon`.
- Customers functions: FILTER_OFF-or-match on `v.l1_product_id` in the cohort CTE.

- [ ] **Step 1: Write the failing live tests.** Client under test: the client named `Astro Arun Pandit`; `ids` = its products via `getProducts`. Copy `attemptStable` from `tests/sales-by-hour-rpc.test.ts`. For `presetState("30d")` and `presetState("all")`:
  - *off = all*: for each helper, result with `null` deep-equals result with all `ids` for sessions and L1 fields.
  - *parts = whole*: calling `getOverviewKpis` once per single id, Σ `sessions_count`, Σ `l1_paid_count` and Σ `l1_revenue_paise` each equal the unfiltered value; `l2_unassigned_paise` is the same number in every single-id call; and Σ `l2_revenue_paise` + that `l2_unassigned_paise` equals the unfiltered `l2_revenue_paise`.
  - *pages agree* (one id): kpis L2 = Σ `getTopAds` L2; kpis L1 revenue = Σ `getRevenueDaily` L1; Σ `getSalesByHour` sales = kpis `l1_paid_count`; Σ visits = kpis `sessions_count`; `getFunnelOverview().sessions` = kpis `sessions_count`.
  - *drill-down* (Review Focus 5): pick the day with the highest filtered L1 from `getRevenueDaily`; Σ `getDayPayments` amounts for that day = that day's L1 + L2.
  - *split window* (Review Focus 3): state with L1 custom = last 30 days, L2 = last 7 days; filtered L2 ≤ unfiltered L2.
  - *customers*: `getCustomersPage` count with one id + count with the other ids = unfiltered count; `getTopCustomers` with one id returns only customers whose `l1_product_id` is that id.
  - *tenant safety*: `clientClient()` calling `getOverviewKpis` on its own client with Astro Arun Pandit's product ids → all zeros, no error.
  - *unfiltered shape*: `l2_unassigned_paise === 0` when `productIds` is null.
- [ ] **Step 2:** Update the TS helpers and types (so the tests compile). `npm run typecheck` → clean.
- [ ] **Step 3:** Write the migration. Header comment in the house style (why, default path unchanged, drop+create reason).
- [ ] **Step 4: STOP — ask Sharan** to approve applying `20261221090000` and running `npx vitest run tests/product-filter-rpcs.test.ts` (read-only). Before applying, run Task 5 Step 1 (baseline timings) under the same yes.
- [ ] **Step 5:** After the yes: apply, run the test file → PASS. A mass `fetch failed` is the known transient auth flake; re-run once before investigating.
- [ ] **Step 6:** Commit `feat(filter): product filter on overview, hourly, funnel and customer reads`.

---

### Task 3: Spend migration — campaign ownership

**Files:**
- Create: `supabase/migrations/20261221090100_product_filter_spend.sql`
- Modify: `tests/product-filter-rpcs.test.ts`, `src/lib/queries/ads.ts`, `src/lib/queries/customers.ts`

**Interfaces — Produces:**
- `metric_campaign_owner(p_client_id uuid, p_from_day date, p_to_day date) returns table (campaign_key text, product_id uuid)`, `language sql stable security invoker`. Null bounds mean unbounded.
- Trailing `p_product_ids uuid[] default null` on `ads_breakdown`, `ads_summary`, `overview_spend_daily`, `customers_kpis`, `customers_by_ad`.
- `ads_summary` and `customers_kpis` each return one extra trailing column `spend_unassigned_paise bigint`.
- TS: `getAdsBreakdown`, `getAdsSummary`, `getSpendDaily`, `getCustomersKpis`, `getCustomersByAd` take final `productIds: string[] | null = null`; `AdsSummary` and `CustomersKpis` gain `spend_unassigned_paise: number`.

Ownership algorithm (the one thing the signature does not determine):
```sql
select campaign_key, product_id from (
  select v.campaign_key, v.product_id,
         row_number() over (partition by v.campaign_key
                            order by count(*) desc, v.product_id) as rn
  from v_sessions_attributed v
  where v.client_id = p_client_id
    and v.campaign_key is not null
    and (p_from_day is null or v.day_ist >= p_from_day)
    and (p_to_day   is null or v.day_ist <= p_to_day)
  group by v.campaign_key, v.product_id
) r where rn = 1
```
Rules:
- A spend row counts under a filter when `ads.meta_campaign_id` has an owner in `p_product_ids`. `overview_spend_daily` does not join `ads` today; add the join **only inside the filtered branch**.
- The ownership scan must not run when the filter is off. Use the window each function already computes (`from_day`/`to_day`; Customers functions use their cutoff and no upper bound).
- `spend_unassigned_paise`: 0 when the filter is off; otherwise spend in the window whose campaign is null or has no owner.
- Sessions, L1 and L2 arms inside these five functions follow Task 2's rules.
- `ads_summary`'s existing `spend_untracked_paise` and unattributed-L1 figures are computed on the filtered set.

- [ ] **Step 1: Add failing tests** (same client, 30d and all):
  - *spend parts = whole* (Review Focus 4): Σ over single ids of `getAdsSummary().spend_paise` + `spend_unassigned_paise` (same for every single-id call) = unfiltered `spend_paise`. Same assertion on `getCustomersKpis`.
  - *pages agree*: with one id, `getAdsSummary().spend_paise` = Σ `getSpendDaily` = Σ campaign-tier spend in `getAdsBreakdown` = `getCustomersKpis().spend_paise` when both use the same preset.
  - *breakdown agrees with overview*: with one id, Σ ad-tier L2 in `getAdsBreakdown` (+ its unattributed rows) = `getOverviewKpis().l2_revenue_paise`; same for L1 and sessions.
  - *unfiltered shape*: `spend_unassigned_paise === 0` when `productIds` is null.
  - *tenant safety*: `clientClient()` + foreign product ids on `getAdsSummary` → zeros.
- [ ] **Step 2:** Update TS helpers/types; `npm run typecheck` → clean.
- [ ] **Step 3:** Write the migration.
- [ ] **Step 4: STOP — ask Sharan** to approve applying `20261221090100` and re-running the test file.
- [ ] **Step 5:** After the yes: apply, run → PASS.
- [ ] **Step 6:** Commit `feat(filter): product filter on spend via campaign ownership`.

---

### Task 4: The dropdown and page wiring

**Files:**
- Create: `src/components/product-filter.tsx`
- Modify: `src/components/sidebar-nav.tsx`, `src/app/(dashboard)/(overview)/page.tsx`, `src/app/(dashboard)/ads/page.tsx`, `src/app/(dashboard)/customers/page.tsx`, `src/app/(dashboard)/funnel/page.tsx`, `src/app/(dashboard)/actions.ts` and `customers/actions.ts` only if they call a changed helper
- Test: extend `tests/product-filter.test.ts` only if new pure helpers appear

**Interfaces — Consumes:** everything from Tasks 1–3.
**Produces:** `<ProductFilter products={ProductOption[]} selectedSlugs={string[]} />` (client component).

- [ ] **Step 1: `ProductFilter`.** Built on `src/components/ui/dropdown-menu.tsx` with checkbox items, a `Clear` action and an `Apply` button. Local ticked state while open; nothing navigates until Apply. Apply rewrites only `products` (via `serializeProductFilter`), keeps every other param, and removes the People-tab pagination param if one is set. Navigate with `usePendingRouter` and show the pending selection the way `DateRangePicker` does (`useDestination`). Renders nothing when `products.length < 2`. Button uses the indigo active style when a filter is on.
- [ ] **Step 2: Pages.** In each of the four pages: `getProducts` for the selected client (in the existing `Promise.all`), `parseProductFilter(params.products, products)`, pass `filter.ids` to every query helper, render `<ProductFilter>` immediately left of `<DateRangePicker>`. Check every link builder on the page (tabs, campaign drill links, pagination, day sheet) keeps `products`; fix any that rebuild the query from scratch. The Overview day drill-down server action must receive and forward `filter.ids`.
- [ ] **Step 3: Sidebar.** `SidebarNav` reads `useSearchParams()` and wraps each of the four dashboard hrefs with `withProductsParam` (not the admin Users link).
- [ ] **Step 4: Notes.** When `filter.ids` is non-null and the figure is > 0, render the exact spend note under the spend figure on Overview, Ads and Customers, and the exact L2 note under the L2 tile on Overview. Slate secondary text, no icon colour other than slate.
- [ ] **Step 5: Ads cards.** In `ads/page.tsx`, when `filter.ids` is non-null, drop cards from `mergeCards` output whose spend, sessions, L1 and L2 are all zero/absent. Unfiltered output unchanged.
- [ ] **Step 6:** `npm run typecheck` → clean; `npx vitest run tests/product-filter.test.ts tests/navigation-destination.test.ts tests/range-state.test.ts` → PASS (all pure).
- [ ] **Step 7: Preview for Sharan** (`npm run dev`; reads live data — covered by the Task 2/3 yes, otherwise ask). Walk: Astro Arun Pandit → tick both numerology products → Apply → Overview, Ads (both tabs), Customers (both tabs), Funnel via the sidebar, confirming the filter stays on; open a chart day; clear the filter; switch to a one-product client and confirm the dropdown is gone; load `/?products=bogus`. Screenshot each. **Sharan signs off the look before shipping.**
- [ ] **Step 8:** Commit `feat(filter): products dropdown across the dashboard`.

---

### Task 5: Performance gate, docs, release

**Files:**
- Create: `scripts/product-filter-timing.ts`
- Modify: `docs/STATUS.md`, `CLAUDE.md` (one line under Data Layer), `.claude/rules/data-model.md` (`v_customers_attributed.l1_product_id` is not a table column; add only if that file lists view columns — otherwise skip)

- [ ] **Step 1 (run before Task 2 Step 5): baseline.** `scripts/product-filter-timing.ts` signs in through `tests/helpers/supabase.ts` `adminClient()`, and for Astro Arun Pandit and Occultyogis Vastu, at 30d and all-time, calls each of the 14 functions three times and prints the median ms. Takes `--filtered` to add one run per function with the first product id. Read-only. Save the unfiltered output to `docs/superpowers/plans/2026-12-21-l1-product-filter-timings.md`.
- [ ] **Step 2 (after Task 3 Step 5): compare.** Re-run unfiltered and `--filtered`; append to the same file. Wait 10 minutes after the last migration first: DDL invalidates plans and first calls are slow.
- [ ] **Step 3: Gate.** Pass = every unfiltered median within 15% or 150 ms of baseline (whichever is larger), and every filtered median under 4,000 ms. On a fail: **stop and bring the numbers to Sharan**; do not tune silently and do not ship CAC from unfiltered spend.
- [ ] **Step 4:** Update `docs/STATUS.md` (feature shipped, timings file, the "filters by origin, not by what was sold" limit) and the `CLAUDE.md` Data Layer line naming `metric_campaign_owner` as the single ownership rule.
- [ ] **Step 5:** Commit `docs: product filter — STATUS, timings`.
- [ ] **Step 6: STOP — ask Sharan** before pushing/deploying. After deploy, repeat the Task 4 Step 7 walk on production.
