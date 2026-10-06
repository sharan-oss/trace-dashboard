# Sales by hour — design

**Date:** 2026-10-06 · **Status:** draft for Sharan's review · **Scope:** one card, shown on Overview and Funnel. L1 only, descriptive only.

## Problem

The dashboard shows revenue by day but not by time of day, so nobody can see when buyers actually pay. Raw sale counts alone would mislead: they mostly follow traffic. Live data, all time, L1 only:

| Love School (test rows excluded) | Visits | Sales | Conversion rate |
|---|---|---|---|
| Midnight–1am | 1,421 | 55 | 3.9% |
| 6am–7am | 467 | 34 | 7.3% |
| 9am–10am | 1,423 | 86 | 6.0% |

Midnight and 9am get the same traffic and very different sales; 6am has few sales but the best rate. Occultyogis shows it harder: 5pm–6pm has the most visits (1,933) and a 1.4% rate, 7am–8am has 487 visits and 9.2%. So the card shows sales **and** conversion rate, each on its own scale.

Other facts measured while designing (2026-10-06):

- 99% of paid sales land less than an hour after their session starts. Hour of payment and hour of visit agree for 96% of sales (Love School: 50 of 1,290 differ).
- Funnel's "Payment complete" stage comes from page events and misses 18% of real payments for Love School (1,070 vs 1,302) and 13% for Occultyogis (528 vs 610).
- `v_payments_attributed.is_paid` does not exclude test payments, so the L1 tile counts them (11 for Love School).
- All 13 hand-recorded L2 rows sit at exactly 12:00 IST, the noon placeholder `record_manual_payment` writes.

## Goal and success criteria

1. Overview and Funnel each show sales and conversion rate for the 24 hours of the day, in IST, for the selected client and date range.
2. The 24 sales bars add up to Overview's L1 count tile. The 24 visit counts add up to the Sessions tile. Asserted by test, not hoped for.
3. Hours with too few sales to trust look different from hours that have enough.
4. No callouts, peak labels or recommendations. Numbers only (Sharan, 2026-10-06).

## Decisions (made with Sharan, 2026-10-06, from a live-data preview)

- **Layout: Option B, two stacked charts on one shared hour axis.** Bars for sales, a line for conversion rate, each with its own y-axis. Chosen over a dual-axis combo chart (A), a shaded 24-hour strip (C) and a day × hour grid (D). Dual axes invite comparing the line's height with the bars' as if they shared a scale. The preview is at https://claude.ai/artifact/4MFNUyxQzHx4S397jqb2td.
- **One definition on both pages.** An hour reads the same number wherever it appears.
- **Sales are counted in the hour they were paid.** That is the literal question ("when do we see sales") and the only choice whose total equals the L1 tile. The preview counted by visit hour; the difference is 4% of sales.
- **Visits are counted in the hour the session started.**
- **L1 only.** Upsells are out. Synced Razorpay upsells cluster at fixed times that look like follow-up broadcasts rather than buyer behaviour, and manual rows have no real time at all.
- **Sales come from payments on Funnel too.** That card says so in a footnote, because the event-based "Payment complete" stage under-counts.

## Design

### 1. Data definition

| Series | Source | Filter and window | Bucket |
|---|---|---|---|
| Sales | `v_payments_attributed` | `is_paid`, `day_ist` inside the window: exactly `overview_kpis`' `l1` CTE | `extract(hour from coalesce(paid_at, created_at) at time zone 'Asia/Kolkata')`, the same timestamp `day_ist` is cut from |
| Visits | `sessions` (1:1 with `v_sessions_attributed`, see §2 Speed) | IST day of `created_at` inside the window: the same rows as `overview_kpis`' `s` CTE | `extract(hour from created_at at time zone 'Asia/Kolkata')` |
| Conversion rate | computed in TS | `conversionRate(sales, visits)` from `src/lib/metrics/definitions.ts` | per hour |

Because the filters are copied from `overview_kpis`, the two cannot disagree. If either ever changes, both change together; the reconciliation test enforces it.

### 2. Database function

New migration `supabase/migrations/20261006090000_sales_by_hour.sql`:

```sql
public.sales_by_hour(
  p_client_id uuid,
  p_days int default null,
  p_from date default null,
  p_to date default null
) returns table (hour_ist int, visits bigint, sales bigint)
language sql stable security invoker set search_path = public
```

- Window resolution is identical to the other `overview_*` functions: `p_from` wins over `p_days`, `p_days` null with no `p_from` means all time, `p_to` null means unbounded.
- Left-joins both counts onto `generate_series(0, 23)`, so it always returns exactly 24 rows ordered by hour, zeros included.
- `security invoker`: base-table RLS scopes every row. `p_client_id` is defense-in-depth, as everywhere else.
- `grant execute ... to authenticated`, following the existing RPC migrations.
- Ratios are not computed in SQL.

**Speed.** The project is on the Free plan, close to its 8 s statement timeout. Measured 2026-10-06 (Love School, all time, warm): counting visits through `v_sessions_attributed` took 361 ms and counting from `sessions` took 46 ms, both 25,009 rows. The view is 1:1 with `sessions` (its only join is a LEFT JOIN to a subquery unique on the join key), so visits are counted from `sessions` directly. The reconciliation test is the guard that keeps the two equal.

### 3. App code

- `src/lib/queries/hourly.ts` — `getSalesByHour(supabase, clientId, state: RangeState): Promise<HourRow[]>`. Calls the RPC with `rangeRpcArgs(state)` (L1 window only, no L2 arm) and throws `sales_by_hour failed: …` on error, like the other read layers. Overview passes its parsed `RangeState`. Funnel passes `presetState(preset)`.
- `src/lib/metrics/hourly.ts` — pure helpers, no I/O:
  - `THIN_HOUR_SALES = 10`. An hour is thin when `sales < 10`.
  - `withRates(rows)` adds `rate: number | null` (via `conversionRate`) and `thin: boolean`.
  - `isMostlyThin(rows)`: true when more than 12 of the 24 hours are thin.
  - `hourLabel(h)` ("12am", "6am", "12pm") and `hourRangeLabel(h)` ("11pm–12am").
- `src/components/hourly/sales-by-hour-card.tsx` — client component built on Recharts and the existing `ChartContainer`/`ChartTooltip` primitives, with props `{ rows, lead: "sales" | "rate", rangeLabel, footnote? }`.
- Wiring: add `getSalesByHour` to each page's existing `Promise.all`, so it adds no sequential round trip, then render the card.
- Loading frames: add a `CardSkeleton` of the card's height to `(overview)/loading.tsx` and `funnel/loading.tsx`.

### 4. The card

| | Overview | Funnel |
|---|---|---|
| Placement | Below the revenue chart, above Top ads | Below the stages and wasted-clicks strip, above the segment table |
| Title | Sales by hour | Conversion rate by hour |
| Subtitle | When L1 sales were paid · IST · {range} | Paid sales ÷ visits in each hour · IST · {range} |
| Top panel (taller) | Sales bars | Conversion rate line |
| Bottom panel | Conversion rate line | Sales bars |
| Footnote | none | Sales here come from payments, so they can read higher than Payment complete above. |

Both pages:

- **Colours.** Sales bars use `--chart-1` (indigo). The conversion rate line uses the white `--foreground` token, as bright as in the preview, with a faint area fill under it. No shadows and no new palette values (design system v2).
- **Thin hours.** Bars at 30% opacity and hollow dots. The legend reads "Sales · Conversion rate · Fewer than 10 sales".
- **Hover or tap.** A dashed cursor line runs through both panels, the hovered bar brightens, and the tooltip reads `9am–10am IST · Visits 1,430 · Sales 86 · Conversion rate 6.0%`. Thin hours add "Fewer than 10 sales: rate moves a lot".
- **Axes.** X labels every 3 hours (12a, 3a, 6a, …). Each panel has its own y-axis with rounded ticks.
- **Range label.** Formatted with the existing helpers. Overview's L2 split window is ignored and not mentioned, because the card is L1 only.

### 5. States

- **No visits and no sales in the window.** The card frame stays, and the charts are replaced by "No visits or sales in this range", so the layout does not jump. The noise note below is suppressed here.
- **Visits but no sales.** The bars are flat and the line reads 0%. A real zero is shown as a zero.
- **An hour with 0 visits.** `rate` is null and the line breaks there, as the CPA line does. Never 0%, NaN or Infinity.
- **More than 12 thin hours.** One muted line above the charts: "Most hours have fewer than 10 sales, so hour-to-hour differences here are mostly noise." It describes data quality and makes no recommendation.
- **Rate over 100%.** Possible in tiny windows, because sales are bucketed by payment time and visits by session time (for example 2 sales and 1 visit at 4am on a single custom day). Show the true value, uncapped. Such an hour is always thin, so it is already faded, and the tooltip shows the raw counts.
- **RPC error.** Throws, and the existing dashboard `error.tsx` handles it with "Try again". No per-card error UI.
- **Timezone.** Hours are computed in IST in Postgres, independent of the viewer's machine.

## Testing

Live suite, read-only, relationships rather than absolute counts (project rules):

- `tests/sales-by-hour-rpc.test.ts`
  - Exactly 24 rows, `hour_ist` 0–23 in order, non-negative counts. This holds for an empty window too.
  - **Reconciliation:** `sum(sales) = overview_kpis.l1_paid_count` and `sum(visits) = overview_kpis.sessions_count` for 7d, 30d, all and one custom window, using `expectStableEqualCounts` because rows arrive mid-run.
  - **Tenant isolation:** a client JWT asking for another client's id gets 24 zero rows, while the admin gets non-zero rows for the same call.
- `tests/metrics-hourly.test.ts` (pure)
  - Rate via `conversionRate`.
  - 0 visits gives null.
  - 2 sales over 1 visit gives 2.0 (200%), uncapped.
  - Thin boundary: 9 is thin, 10 is not.
  - `isMostlyThin`: false at 12 thin hours, true at 13.
  - Hour labels, including the midnight and noon wrap.
- Performance numbers recorded before wiring (Design §2).
- `npm run typecheck`.
- Manual UI pass. Overview and Funnel × Love School and Occultyogis × 7d, 30d, all and custom. Check hover and tap, thin styling, the noise note (Occultyogis 7d), the empty state, phone width and the loading frame.

Applying the migration to the live project, every `npm test` run and any push each need Sharan's explicit OK at the time.

## Out of scope (v1)

- Clicking an hour to list its sales.
- The day-of-week × hour grid (Option D). It needs more history; most Love School cells hold 2–15 sales.
- L2 by hour.
- Meta spend and cost per sale by hour. This needs the hourly insights breakdown in the ads sync.
- Any callout, recommendation or highlighted "best hour".

## Open questions (separate from this feature)

- Funnel's "Payment complete" event is missing for 13–18% of real payments. Is that a Trace tracking gap, or a thank-you page that does not always load?
- Should the L1 tile and `is_paid` reads exclude `is_test_payment` rows? This card follows the tile either way.
