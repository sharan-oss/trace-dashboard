# Sales by Hour Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One card, on Overview and on Funnel, showing L1 sales and conversion rate for each of the 24 IST hours of the day. It uses two stacked charts on a shared hour axis (Option B).

**Architecture:** A new `security invoker` Postgres function, `sales_by_hour`, always returns 24 rows of `(hour_ist, visits, sales)` for a client and an L1 window. Its filters are copied from `overview_kpis`, so the hourly totals equal the L1 count and Sessions tiles. A thin TS read layer calls it. Pure helpers add each hour's conversion rate and its "thin" flag. A client component renders two synced Recharts panels whose order depends on a `lead` prop.

**Tech Stack:** Next.js 16 App Router (server pages, client chart component), Supabase Postgres + RLS, Recharts 3 through the shadcn `ChartContainer`, Vitest against the live DB.

**Spec:** `docs/superpowers/specs/2026-10-06-sales-by-hour-design.md` (commit `29a2a3d`). Read it before starting.

## Global Constraints

- L1 only. No `external_payments`, no L2 window. Overview's `?l2from/l2to` must not change any hourly number.
- Sales: `v_payments_attributed`, `is_paid`, windowed on `day_ist`, bucketed by `extract(hour from coalesce(paid_at, created_at) at time zone 'Asia/Kolkata')`. This is the same timestamp `day_ist` is cut from.
- Visits: sessions windowed on the IST day of `created_at`, bucketed by `extract(hour from created_at at time zone 'Asia/Kolkata')`.
- Visits are counted from `public.sessions`, not `v_sessions_attributed`. Measured 2026-10-06 for Love School, all time, warm cache: view 361 ms vs table 46 ms, both 25,009 rows. The view is 1:1 with `sessions` (its only join is a LEFT JOIN to a subquery unique on its join key), so the counts are identical. The reconciliation test in Task 2 is the guard.
- Window resolution is identical to `overview_kpis`: `p_from` wins over `p_days`; `p_days` null with no `p_from` means all time; `p_to` null means unbounded.
- Ratios are computed in TS with `conversionRate()` from `src/lib/metrics/definitions.ts`. Never label a metric just "conversion"; the label is `CONVERSION_RATE_LABEL` ("Conversion rate").
- A rate is null when an hour has 0 visits, and is never capped at 100%.
- `THIN_HOUR_SALES = 10`: an hour is thin when `sales < 10`. Show the noise note when more than 12 of the 24 hours are thin.
- No callouts, peak labels or recommendations (Sharan, 2026-10-06).
- Design system v2: tokens only (`--chart-1` for bars, `--foreground` for the rate line), never shadows, Lucide icons ≤ 18px.
- Copy, verbatim from the spec:
  - Overview title "Sales by hour", subtitle "When L1 sales were paid · IST · {range}".
  - Funnel title "Conversion rate by hour", subtitle "Paid sales ÷ visits in each hour · IST · {range}".
  - Funnel footnote "Sales here come from payments, so they can read higher than Payment complete above."
  - Empty state "No visits or sales in this range".
  - Noise note "Most hours have fewer than 10 sales, so hour-to-hour differences here are mostly noise."
  - Thin tooltip line "Fewer than 10 sales: rate moves a lot".
  - Legend "Sales · Conversion rate · Fewer than 10 sales".
- Live-DB gates, each needing Sharan's fresh explicit OK at the time: applying the migration, every run of a test file that touches the live DB (anything importing `tests/helpers/supabase.ts`) and any `git push`. Pure test files (Task 1, Task 3) may run freely.
- The working tree has unrelated uncommitted work (`src/proxy.ts`, `.gitignore`, `src/app/new/`, `docs/superpowers/research/`). Never stage it: always `git add` explicit paths.

## Review Focus

1. **A payment just before midnight IST** (23:59 IST is 18:29 UTC) must land in hour 23 of its own IST day, never hour 18 or the next day. Pinned by the per-hour oracle test in Task 2 Step 1.
2. **Overview with a split L2 window** must show exactly the same hourly numbers as without one. Pinned by the "ignores the L2 window" test in Task 2 Step 1.
3. **A client with no data** (Batra, Ai Ad Machine) must show the empty state, not 24 zero bars plus a noise note. Pinned by `isEmptyDay` tests in Task 1 and the empty-window shape test in Task 2.
4. **A tiny custom window where an hour has more sales than visits** must read "200.0%", not be capped, NaN or "Infinity%". Pinned by the `withRates` and `formatPercent` tests in Task 1.
5. **Touch devices.** A tap on either panel must show the tooltip and the dashed cursor in both panels. No automated test is possible (Node-only Vitest); it is an explicit item in the Task 5 manual pass.

---

## File Structure

| File | Status | Responsibility |
|---|---|---|
| `src/lib/metrics/hourly.ts` | create | Pure: types, thin and empty rules, rate per hour, hour labels |
| `tests/metrics-hourly.test.ts` | create | Pure tests for the above |
| `supabase/migrations/20261006090000_sales_by_hour.sql` | create | The `sales_by_hour` function and its grants |
| `src/lib/queries/hourly.ts` | create | `getSalesByHour()`, the RPC read layer |
| `tests/sales-by-hour-rpc.test.ts` | create | Live: shape, reconciliation, IST bucketing oracle, L2 independence, tenancy, anon |
| `src/lib/range.ts` | modify | Gains `l1WindowLabel(state)`, moved out of the date picker |
| `src/components/date-range-picker.tsx` | modify | Uses `l1WindowLabel` instead of its private `rangeLabel` |
| `tests/range-state.test.ts` | modify | Tests for `l1WindowLabel` |
| `src/components/hourly/sales-by-hour-card.tsx` | create | The Option B card (client component) |
| `src/app/(dashboard)/(overview)/page.tsx` | modify | Fetch and render with `lead="sales"` |
| `src/app/(dashboard)/funnel/page.tsx` | modify | Fetch and render with `lead="rate"` and the footnote |
| `src/app/(dashboard)/(overview)/loading.tsx` | modify | Reserve the card's height |
| `src/app/(dashboard)/funnel/loading.tsx` | modify | Reserve the card's height |
| `docs/STATUS.md` | modify | Ship entry and the two open questions |

---

### Task 1: Pure hourly helpers

**Files:**
- Create: `src/lib/metrics/hourly.ts`
- Test: `tests/metrics-hourly.test.ts`

**Interfaces:**
- Consumes: `conversionRate(paid: number, sessions: number): number | null` from `@/lib/metrics/definitions`; `formatPercent(ratio, digits?)` from `@/lib/format` (tests only).
- Produces:
  - `type HourCounts = { hour_ist: number; visits: number; sales: number }`
  - `type HourPoint = HourCounts & { rate: number | null; thin: boolean }`
  - `const THIN_HOUR_SALES = 10`
  - `const MOSTLY_THIN_HOURS = 12`
  - `withRates(rows: HourCounts[]): HourPoint[]`
  - `isMostlyThin(points: Pick<HourPoint, "thin">[]): boolean`
  - `isEmptyDay(rows: HourCounts[]): boolean`
  - `hourLabel(h: number): string`
  - `hourTickLabel(h: number): string`
  - `hourRangeLabel(h: number): string`

- [ ] **Step 1: Write the failing test**

Create `tests/metrics-hourly.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { formatPercent } from "@/lib/format";
import {
  MOSTLY_THIN_HOURS,
  THIN_HOUR_SALES,
  hourLabel,
  hourRangeLabel,
  hourTickLabel,
  isEmptyDay,
  isMostlyThin,
  withRates,
  type HourCounts,
} from "@/lib/metrics/hourly";

/**
 * Pure tests for the sales-by-hour helpers (spec
 * docs/superpowers/specs/2026-10-06-sales-by-hour-design.md §3 and §5).
 * No database.
 */

const day = (fill: (h: number) => Omit<HourCounts, "hour_ist">): HourCounts[] =>
  Array.from({ length: 24 }, (_, h) => ({ hour_ist: h, ...fill(h) }));

describe("withRates", () => {
  it("computes the rate with conversionRate, as a 0..n ratio", () => {
    const [p] = withRates([{ hour_ist: 9, visits: 1430, sales: 86 }]);
    expect(p.rate).toBeCloseTo(86 / 1430, 10);
  });

  it("returns a null rate for an hour with no visits — never 0, NaN or Infinity", () => {
    // Catches: dividing by zero visits, which would draw a fake 0% or crash the line.
    const [p] = withRates([{ hour_ist: 4, visits: 0, sales: 0 }]);
    expect(p.rate).toBeNull();
    const [q] = withRates([{ hour_ist: 4, visits: 0, sales: 2 }]);
    expect(q.rate).toBeNull();
  });

  it("does not cap a rate above 100% (sales by pay hour, visits by start hour)", () => {
    // Catches: a Math.min(1, …) "fix" that would hide real data (spec §5).
    const [p] = withRates([{ hour_ist: 4, visits: 1, sales: 2 }]);
    expect(p.rate).toBe(2);
    expect(formatPercent(p.rate)).toBe("200.0%");
  });

  it("flags thin hours strictly below the threshold", () => {
    expect(THIN_HOUR_SALES).toBe(10);
    const [nine, ten] = withRates([
      { hour_ist: 1, visits: 100, sales: 9 },
      { hour_ist: 2, visits: 100, sales: 10 },
    ]);
    expect(nine.thin).toBe(true);
    expect(ten.thin).toBe(false);
  });

  it("keeps the input counts and order untouched", () => {
    const rows = day((h) => ({ visits: h * 10, sales: h }));
    const points = withRates(rows);
    expect(points.map((p) => p.hour_ist)).toEqual(rows.map((r) => r.hour_ist));
    expect(points.map((p) => p.sales)).toEqual(rows.map((r) => r.sales));
  });
});

describe("isMostlyThin", () => {
  it("is false at exactly 12 thin hours and true at 13", () => {
    expect(MOSTLY_THIN_HOURS).toBe(12);
    const twelve = Array.from({ length: 24 }, (_, i) => ({ thin: i < 12 }));
    const thirteen = Array.from({ length: 24 }, (_, i) => ({ thin: i < 13 }));
    expect(isMostlyThin(twelve)).toBe(false);
    expect(isMostlyThin(thirteen)).toBe(true);
  });
});

describe("isEmptyDay", () => {
  it("is true only when every hour has zero visits and zero sales", () => {
    expect(isEmptyDay(day(() => ({ visits: 0, sales: 0 })))).toBe(true);
    expect(isEmptyDay(day((h) => ({ visits: h === 5 ? 1 : 0, sales: 0 })))).toBe(false);
    expect(isEmptyDay(day((h) => ({ visits: 0, sales: h === 5 ? 1 : 0 })))).toBe(false);
  });
});

describe("hour labels", () => {
  it("names midnight and noon correctly", () => {
    expect(hourLabel(0)).toBe("12am");
    expect(hourLabel(6)).toBe("6am");
    expect(hourLabel(12)).toBe("12pm");
    expect(hourLabel(21)).toBe("9pm");
  });

  it("wraps the last hour to midnight", () => {
    expect(hourRangeLabel(23)).toBe("11pm–12am");
    expect(hourRangeLabel(9)).toBe("9am–10am");
    expect(hourRangeLabel(11)).toBe("11am–12pm");
  });

  it("uses the short form for axis ticks", () => {
    expect(hourTickLabel(0)).toBe("12a");
    expect(hourTickLabel(3)).toBe("3a");
    expect(hourTickLabel(12)).toBe("12p");
    expect(hourTickLabel(21)).toBe("9p");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/metrics-hourly.test.ts`
Expected: FAIL, "Failed to resolve import "@/lib/metrics/hourly"".

- [ ] **Step 3: Write the implementation**

Create `src/lib/metrics/hourly.ts`:

```ts
import { conversionRate } from "@/lib/metrics/definitions";

/**
 * Sales by hour of day (spec docs/superpowers/specs/2026-10-06-sales-by-hour-design.md).
 *
 * Sales are bucketed by the IST hour they were PAID and visits by the IST hour
 * the session STARTED. So in a tiny window an hour can hold more sales than
 * visits: the rate is then above 100% and is shown as-is, never capped. Such
 * an hour is always thin, which is what the faded styling is for.
 */

/** One IST hour of the day exactly as `sales_by_hour` returns it. */
export type HourCounts = { hour_ist: number; visits: number; sales: number };

export type HourPoint = HourCounts & {
  /** Sales ÷ visits as a ratio (0.06 = 6%); null when the hour had no visits. */
  rate: number | null;
  /** Fewer than THIN_HOUR_SALES sales: one sale more or less swings the rate. */
  thin: boolean;
};

export const THIN_HOUR_SALES = 10;

/** More thin hours than this, and the card says the pattern is mostly noise. */
export const MOSTLY_THIN_HOURS = 12;

export function withRates(rows: HourCounts[]): HourPoint[] {
  return rows.map((r) => ({
    ...r,
    rate: conversionRate(r.sales, r.visits),
    thin: r.sales < THIN_HOUR_SALES,
  }));
}

export function isMostlyThin(points: Pick<HourPoint, "thin">[]): boolean {
  return points.filter((p) => p.thin).length > MOSTLY_THIN_HOURS;
}

/** No visits and no sales in any hour: the card shows its empty state. */
export function isEmptyDay(rows: HourCounts[]): boolean {
  return rows.every((r) => r.visits === 0 && r.sales === 0);
}

/** "12am", "6am", "12pm", "9pm". */
export function hourLabel(h: number): string {
  const n = ((h % 24) + 24) % 24;
  if (n === 0) return "12am";
  if (n === 12) return "12pm";
  return n < 12 ? `${n}am` : `${n - 12}pm`;
}

/** Axis ticks: "12a", "3a", "12p". */
export function hourTickLabel(h: number): string {
  return hourLabel(h).slice(0, -1);
}

/** "9am–10am"; the last hour wraps to "11pm–12am". */
export function hourRangeLabel(h: number): string {
  return `${hourLabel(h)}–${hourLabel(h + 1)}`;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run tests/metrics-hourly.test.ts`
Expected: PASS, all tests green.

- [ ] **Step 5: Commit**

```bash
git add src/lib/metrics/hourly.ts tests/metrics-hourly.test.ts
git commit -m "feat(hourly): pure helpers for sales by hour"
```

---

### Task 2: `sales_by_hour` function and read layer

**Files:**
- Create: `supabase/migrations/20261006090000_sales_by_hour.sql`
- Create: `src/lib/queries/hourly.ts`
- Test: `tests/sales-by-hour-rpc.test.ts`

**Interfaces:**
- Consumes: `HourCounts` from `@/lib/metrics/hourly` (Task 1); `rangeRpcArgs(state: RangeState): RangeRpcArgs` and `presetState(preset)` from `@/lib/range`; `getClients`, `getOverviewKpis` from `@/lib/queries/overview`; `adminClient`, `clientClient` from `tests/helpers/supabase`.
- Produces: `getSalesByHour(supabase: SupabaseClient, clientId: string, state: RangeState): Promise<HourCounts[]>`, which always returns 24 rows ordered by `hour_ist`. Also the SQL function `public.sales_by_hour(uuid, int, date, date)`.

- [ ] **Step 1: Write the failing test**

Create `tests/sales-by-hour-rpc.test.ts`:

```ts
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { presetState, type RangeState } from "@/lib/range";
import { adminClient, clientClient } from "./helpers/supabase";
import { getClients, getOverviewKpis } from "@/lib/queries/overview";
import { getSalesByHour } from "@/lib/queries/hourly";

/**
 * Live tests for public.sales_by_hour (migration 20261006090000) through the
 * app's own wrapper. Read-only. Relationships, never absolute counts: rows
 * arrive while the suite runs, so reconciliations retry a few times.
 */

function anonClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!
  );
}

async function attemptStable(check: () => Promise<void>, attempts = 3) {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      await check();
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function loveSchoolId(admin: SupabaseClient): Promise<string> {
  const ls = (await getClients(admin)).find((c) => c.name === "Love School");
  if (!ls) throw new Error("Love School client not found");
  return ls.id;
}

async function pageAll<T>(
  fetchPage: (from: number, to: number) => Promise<T[]>,
  pageSize = 1000
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const page = await fetchPage(from, from + pageSize - 1);
    all.push(...page);
    if (page.length < pageSize) return all;
  }
}

/** IST hour of an ISO timestamp, computed independently of Postgres. */
function istHour(iso: string): number {
  return new Date(Date.parse(iso) + 5.5 * 3600_000).getUTCHours();
}

const custom = (from: string, to: string): RangeState => ({
  l1: { kind: "custom", from, to },
  l2: null,
});

const WINDOWS: Array<[string, RangeState]> = [
  ["7d", presetState("7d")],
  ["30d", presetState("30d")],
  ["all", presetState("all")],
  ["custom Aug 2026", custom("2026-08-01", "2026-08-31")],
];

describe("sales_by_hour — shape", () => {
  it.each(WINDOWS)("returns exactly 24 ordered, non-negative rows (%s)", async (_label, state) => {
    const admin = await adminClient();
    const rows = await getSalesByHour(admin, await loveSchoolId(admin), state);
    expect(rows.map((r) => r.hour_ist)).toEqual(Array.from({ length: 24 }, (_, h) => h));
    for (const r of rows) {
      expect(r.visits).toBeGreaterThanOrEqual(0);
      expect(r.sales).toBeGreaterThanOrEqual(0);
    }
  });

  it("returns 24 zero rows for a window with no data", async () => {
    // Catches: an inner join that returns 0 rows instead of 24 zeros, which
    // would leave the card with nothing to draw its empty state from.
    const admin = await adminClient();
    const rows = await getSalesByHour(admin, await loveSchoolId(admin), custom("2020-01-01", "2020-01-02"));
    expect(rows).toHaveLength(24);
    expect(rows.every((r) => r.visits === 0 && r.sales === 0)).toBe(true);
  });
});

describe("sales_by_hour — reconciles with the Overview tiles", () => {
  it.each(WINDOWS)("sums to l1_paid_count and sessions_count (%s)", async (_label, state) => {
    // Catches: any drift between this function's filters and overview_kpis',
    // including the sessions-table shortcut no longer matching the view.
    const admin = await adminClient();
    const ls = await loveSchoolId(admin);
    await attemptStable(async () => {
      const [rows, kpis] = await Promise.all([
        getSalesByHour(admin, ls, state),
        getOverviewKpis(admin, ls, state),
      ]);
      expect(rows.reduce((s, r) => s + r.sales, 0)).toBe(kpis.l1_paid_count);
      expect(rows.reduce((s, r) => s + r.visits, 0)).toBe(kpis.sessions_count);
    });
  });

  it("ignores Overview's L2 window — L1 only", async () => {
    const admin = await adminClient();
    const ls = await loveSchoolId(admin);
    const base = custom("2026-08-01", "2026-08-31");
    const split: RangeState = { ...base, l2: { from: "2026-09-01", to: "2026-09-30" } };
    await attemptStable(async () => {
      const [a, b] = await Promise.all([
        getSalesByHour(admin, ls, base),
        getSalesByHour(admin, ls, split),
      ]);
      expect(b).toEqual(a);
    });
  });
});

describe("sales_by_hour — IST hour bucketing", () => {
  it("buckets each paid sale by the IST hour of coalesce(paid_at, created_at)", async () => {
    // Catches: bucketing in UTC (everything shifted 5h30m), bucketing by
    // created_at alone, or a timestamp other than the one day_ist uses —
    // which would put a 23:59 IST payment on a different day than the
    // daily chart. Oracle computed in JS from raw rows.
    const admin = await adminClient();
    const ls = await loveSchoolId(admin);
    await attemptStable(async () => {
      const rows = await getSalesByHour(admin, ls, custom("2026-08-01", "2026-08-31"));
      const paid = await pageAll(async (from, to) => {
        const { data, error } = await admin
          .from("v_payments_attributed")
          .select("paid_at, created_at")
          .eq("client_id", ls)
          .eq("is_paid", true)
          .gte("day_ist", "2026-08-01")
          .lte("day_ist", "2026-08-31")
          .range(from, to);
        if (error) throw new Error(error.message);
        return data ?? [];
      });
      const oracle = Array<number>(24).fill(0);
      for (const p of paid) oracle[istHour(p.paid_at ?? p.created_at)]++;
      expect(rows.map((r) => r.sales)).toEqual(oracle);
    });
  });

  it("buckets each visit by the IST hour its session started", async () => {
    const admin = await adminClient();
    const ls = await loveSchoolId(admin);
    await attemptStable(async () => {
      const rows = await getSalesByHour(admin, ls, custom("2026-08-10", "2026-08-12"));
      const sessions = await pageAll(async (from, to) => {
        const { data, error } = await admin
          .from("v_sessions_attributed")
          .select("created_at")
          .eq("client_id", ls)
          .gte("day_ist", "2026-08-10")
          .lte("day_ist", "2026-08-12")
          .range(from, to);
        if (error) throw new Error(error.message);
        return data ?? [];
      });
      const oracle = Array<number>(24).fill(0);
      for (const s of sessions) oracle[istHour(s.created_at)]++;
      expect(rows.map((r) => r.visits)).toEqual(oracle);
    });
  });
});

describe("sales_by_hour — tenancy and grants", () => {
  it("returns 24 zero rows to a client identity asking about another tenant", async () => {
    // Catches: the function being created security definer — a cross-tenant leak.
    const [admin, client] = await Promise.all([adminClient(), clientClient()]);
    const { data: own, error } = await client.from("clients").select("id");
    if (error) throw new Error(error.message);
    const ownIds = new Set((own ?? []).map((r) => r.id));
    // The test client user is Love School, so the other tenant is pinned to
    // Occultyogis: it has real data, so the admin half proves non-zero.
    const other = (await getClients(admin)).find((c) => c.name === "Occultyogis Vastu");
    if (!other) throw new Error("Occultyogis client not found");
    expect(ownIds.has(other.id)).toBe(false);

    const asClient = await getSalesByHour(client, other.id, presetState("all"));
    expect(asClient).toHaveLength(24);
    expect(asClient.every((r) => r.visits === 0 && r.sales === 0)).toBe(true);

    const asAdmin = await getSalesByHour(admin, other.id, presetState("all"));
    expect(asAdmin.some((r) => r.visits > 0 || r.sales > 0)).toBe(true);
  });

  it("denies the anon role", async () => {
    const { error } = await anonClient().rpc("sales_by_hour", {
      p_client_id: "00000000-0000-0000-0000-000000000000",
      p_days: null,
    });
    expect(error).not.toBeNull();
  });
});
```

- [ ] **Step 2: Write the read layer so the test compiles**

Create `src/lib/queries/hourly.ts`:

```ts
import type { SupabaseClient } from "@supabase/supabase-js";
import type { HourCounts } from "@/lib/metrics/hourly";
import { rangeRpcArgs, type RangeState } from "@/lib/range";

/**
 * Sales by hour read layer. All counting happens in Postgres
 * (sales_by_hour, migration 20261006090000); this only forwards the L1
 * window. The L2 window is deliberately not sent: the card is L1 only.
 * p_client_id is defense-in-depth; RLS is the guarantee.
 */
export async function getSalesByHour(
  supabase: SupabaseClient,
  clientId: string,
  state: RangeState,
): Promise<HourCounts[]> {
  const { data, error } = await supabase.rpc("sales_by_hour", {
    p_client_id: clientId,
    ...rangeRpcArgs(state),
  });
  if (error) throw new Error(`sales_by_hour failed: ${error.message}`);
  return (data ?? []) as HourCounts[];
}
```

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 3: Write the migration**

Create `supabase/migrations/20261006090000_sales_by_hour.sql`:

```sql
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
```

- [ ] **Step 4: Apply the migration (GATE: Sharan's explicit OK)**

Ask Sharan: "Apply migration `20261006090000_sales_by_hour.sql` (one new read-only function, `sales_by_hour`) to the live project?" Proceed only on a clear yes.

Load the tool with `ToolSearch` query `select:mcp__claude_ai_Supabase__apply_migration`. Then call `mcp__claude_ai_Supabase__apply_migration` with `project_id` `ggfkbcdegkpqrjmqjfyw`, `name` `sales_by_hour`, and `query` set to the exact file contents.

- [ ] **Step 5: Record speed on live data**

Run via `mcp__claude_ai_Supabase__execute_sql` (read-only), once for each client name (`Love School`, `Occultyogis Vastu`):

```sql
explain (analyze, buffers off)
select * from public.sales_by_hour((select id from clients where name = 'Love School'), null, null, null);
```

Record both "Execution Time" values in the commit message. If either exceeds 2,000 ms on a second (warm) run, stop and tell Sharan before wiring the card into any page.

- [ ] **Step 6: Run the live tests (GATE: Sharan's explicit OK)**

Ask Sharan: "Run `tests/sales-by-hour-rpc.test.ts` against the live DB (read-only)?" On yes:

Run: `npx vitest run tests/sales-by-hour-rpc.test.ts`
Expected: PASS. If many tests fail with `AuthRetryableFetchError: fetch failed`, that is the known sign-in flake: re-run once before investigating.

- [ ] **Step 7: Commit**

```bash
git add supabase/migrations/20261006090000_sales_by_hour.sql src/lib/queries/hourly.ts tests/sales-by-hour-rpc.test.ts
git commit -m "feat(hourly): sales_by_hour RPC — 24 IST hours, reconciles with the L1 and Sessions tiles

Live timings (explain analyze, warm): Love School <N> ms, Occultyogis <N> ms."
```

(Replace each `<N>` with the measured value from Step 5 before committing.)

---

### Task 3: Shared L1 window label

**Files:**
- Modify: `src/lib/range.ts` (add an import at the top; append the function at the end)
- Modify: `src/components/date-range-picker.tsx:153` and `:174-178`
- Test: `tests/range-state.test.ts` (append)

**Interfaces:**
- Consumes: `formatDayRange(from, to)` from `@/lib/format`; `RANGE_OPTIONS`, `RangeState` from `@/lib/range`.
- Produces: `l1WindowLabel(state: RangeState): string`, which returns "Last 30 days" or "1 – 15 Aug".

- [ ] **Step 1: Write the failing test**

Append to `tests/range-state.test.ts` (add `l1WindowLabel` to its existing `@/lib/range` import):

```ts
describe("l1WindowLabel", () => {
  it("names presets by their picker label", () => {
    expect(l1WindowLabel(presetState("7d"))).toBe("Last 7 days");
    expect(l1WindowLabel(presetState("all"))).toBe("All time");
  });

  it("formats a custom window as a day range", () => {
    expect(
      l1WindowLabel({ l1: { kind: "custom", from: "2026-08-01", to: "2026-08-15" }, l2: null }),
    ).toBe("1 – 15 Aug");
  });

  it("ignores the L2 window", () => {
    expect(
      l1WindowLabel({ l1: { kind: "preset", preset: "30d" }, l2: { from: "2026-09-01", to: "2026-09-02" } }),
    ).toBe("Last 30 days");
  });
});
```

If `presetState` is not already imported in that file, add it to the same import.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/range-state.test.ts`
Expected: FAIL, "l1WindowLabel is not a function" (or an export error).

- [ ] **Step 3: Implement it and point the picker at it**

In `src/lib/range.ts`, add at the top:

```ts
import { formatDayRange } from "@/lib/format";
```

and append:

```ts
/** The L1 window for humans: "Last 30 days" or "1 – 15 Aug". Never mentions L2. */
export function l1WindowLabel(state: RangeState): string {
  const l1 = state.l1;
  if (l1.kind === "custom") return formatDayRange(l1.from, l1.to);
  return RANGE_OPTIONS.find((o) => o.value === l1.preset)?.label ?? "";
}
```

First confirm `src/lib/format.ts` does not import from `@/lib/range`, so this creates no cycle: `grep -n "range" src/lib/format.ts` should show no import.

In `src/components/date-range-picker.tsx`:
- Delete the private `function rangeLabel(state: RangeState): string { … }` (lines 174–178).
- Replace its one call site at line 153, `rangeLabel(state)`, with `l1WindowLabel(state)`.
- Add `l1WindowLabel` to the file's existing import from `@/lib/range`.
- Remove `RANGE_OPTIONS` or `formatDayRange` from its imports only if nothing else in the file still uses them; run `grep -n "RANGE_OPTIONS\|formatDayRange" src/components/date-range-picker.tsx` to check.

- [ ] **Step 4: Run the tests and typecheck**

Run: `npx vitest run tests/range-state.test.ts && npm run typecheck`
Expected: PASS, both.

- [ ] **Step 5: Commit**

```bash
git add src/lib/range.ts src/components/date-range-picker.tsx tests/range-state.test.ts
git commit -m "refactor(range): share l1WindowLabel between the picker and cards"
```

---

### Task 4: The card component

**Files:**
- Create: `src/components/hourly/sales-by-hour-card.tsx`

**Interfaces:**
- Consumes: from Task 1, `HourCounts`, `HourPoint`, `withRates`, `isMostlyThin`, `isEmptyDay`, `hourTickLabel`, `hourRangeLabel`; `CONVERSION_RATE_LABEL` from `@/lib/metrics/definitions`; `formatCount`, `formatPercent` from `@/lib/format`; `Card*` from `@/components/ui/card`; `ChartContainer`, `ChartTooltip`, `ChartConfig` from `@/components/ui/chart`.
- Produces: `SalesByHourCard({ rows, lead, rangeLabel, footnote? }: { rows: HourCounts[]; lead: "sales" | "rate"; rangeLabel: string; footnote?: string })`.

There is no component test harness (Vitest runs in Node). This task is verified by typecheck here and by the browser pass in Task 5.

- [ ] **Step 1: Write the component**

Create `src/components/hourly/sales-by-hour-card.tsx`:

```tsx
"use client";

import { Area, Bar, CartesianGrid, Cell, ComposedChart, Line, XAxis, YAxis } from "recharts";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { ChartContainer, ChartTooltip, type ChartConfig } from "@/components/ui/chart";
import { formatCount, formatPercent } from "@/lib/format";
import { CONVERSION_RATE_LABEL } from "@/lib/metrics/definitions";
import {
  hourRangeLabel,
  hourTickLabel,
  isEmptyDay,
  isMostlyThin,
  withRates,
  type HourCounts,
  type HourPoint,
} from "@/lib/metrics/hourly";

/**
 * Sales by hour — Option B from the 2026-10-06 preview: two charts stacked on
 * one shared hour axis, each with its own y-scale, so sales and conversion
 * rate are never read against each other's axis (the dual-axis trap).
 * `lead` puts Overview's sales or Funnel's rate on top; both panels share a
 * Recharts syncId, so hovering either moves the cursor in both.
 *
 * Descriptive only, by decision: no peak labels, no callouts.
 */

type Series = "sales" | "rate";

const SYNC_ID = "sales-by-hour";
const Y_AXIS_WIDTH = 40;

const config = {
  sales: { label: "Sales", color: "var(--chart-1)" },
  rate: { label: CONVERSION_RATE_LABEL, color: "var(--foreground)" },
} satisfies ChartConfig;

const COPY: Record<Series, { title: string; description: string }> = {
  sales: { title: "Sales by hour", description: "When L1 sales were paid · IST" },
  rate: {
    title: "Conversion rate by hour",
    description: "Paid sales ÷ visits in each hour · IST",
  },
};

/**
 * Dashed hairline through the hovered hour. In a ComposedChart with a Bar,
 * Recharts hands the cursor a rectangle (x, y, width, height); with only a
 * Line it hands two `points` (top and bottom). Both shapes are handled so
 * the two panels draw the same line.
 */
function HourCursor({
  points,
  x,
  y,
  width,
  height,
}: {
  points?: Array<{ x: number; y: number }>;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}) {
  let cx: number | undefined;
  let y1: number | undefined;
  let y2: number | undefined;
  if (points != null && points.length >= 2) {
    cx = points[0].x;
    y1 = points[0].y;
    y2 = points[1].y;
  } else if (x != null && y != null && width != null && height != null) {
    cx = x + width / 2;
    y1 = y;
    y2 = y + height;
  }
  if (cx == null || y1 == null || y2 == null) return null;
  return (
    <line
      x1={cx}
      x2={cx}
      y1={y1}
      y2={y2}
      stroke="var(--foreground)"
      strokeOpacity={0.35}
      strokeDasharray="3 3"
      pointerEvents="none"
    />
  );
}

function HourTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: HourPoint }>;
}) {
  const p = payload?.[0]?.payload;
  if (!active || p == null) return null;
  return (
    <div className="min-w-44 rounded-lg border border-border bg-popover px-3 py-2 text-xs">
      <p className="mb-1 font-semibold text-white">{hourRangeLabel(p.hour_ist)} IST</p>
      <Row label="Visits" value={formatCount(p.visits)} />
      <Row label="Sales" value={formatCount(p.sales)} />
      <Row label={CONVERSION_RATE_LABEL} value={formatPercent(p.rate)} />
      {p.thin && (
        <p className="mt-1 text-[11px] text-slate-500">Fewer than 10 sales: rate moves a lot</p>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-slate-400">{label}</span>
      <span className="font-mono tabular-nums text-white">{value}</span>
    </div>
  );
}

function renderRateDot(props: {
  cx?: number;
  cy?: number;
  index?: number;
  payload?: HourPoint;
}) {
  const { cx, cy, index, payload } = props;
  if (cx == null || cy == null || payload == null || payload.rate == null) {
    return <g key={`rate-dot-${index}`} />;
  }
  return (
    <circle
      key={`rate-dot-${index}`}
      cx={cx}
      cy={cy}
      r={2.6}
      fill={payload.thin ? "var(--background)" : "var(--color-rate)"}
      stroke="var(--color-rate)"
      strokeWidth={1.4}
    />
  );
}

function HourPanel({
  data,
  series,
  heightClass,
  showXAxis,
  showTooltip,
}: {
  data: HourPoint[];
  series: Series;
  heightClass: string;
  showXAxis: boolean;
  /** Only one panel renders the tooltip box; syncId still drives both cursors. */
  showTooltip: boolean;
}) {
  return (
    <ChartContainer config={config} className={`${heightClass} w-full`}>
      <ComposedChart
        data={data}
        syncId={SYNC_ID}
        margin={{ top: 4, right: 8, bottom: 0, left: 0 }}
      >
        <defs>
          <linearGradient id="sales-by-hour-rate-fill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="var(--color-rate)" stopOpacity={0.14} />
            <stop offset="1" stopColor="var(--color-rate)" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis
          dataKey="hour_ist"
          hide={!showXAxis}
          interval={2}
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          tickFormatter={hourTickLabel}
        />
        <YAxis
          width={Y_AXIS_WIDTH}
          tickLine={false}
          axisLine={false}
          tickCount={series === "sales" ? 4 : 3}
          allowDecimals={series === "rate"}
          tickFormatter={(v: number) =>
            series === "sales" ? formatCount(v) : formatPercent(v, 0)
          }
        />
        <ChartTooltip
          cursor={<HourCursor />}
          content={showTooltip ? <HourTooltip /> : () => null}
        />
        {series === "sales" ? (
          <Bar
            dataKey="sales"
            radius={[2, 2, 0, 0]}
            isAnimationActive={false}
            activeBar={{ fillOpacity: 1 }}
          >
            {data.map((p) => (
              <Cell
                key={p.hour_ist}
                fill="var(--color-sales)"
                fillOpacity={p.thin ? 0.3 : 0.85}
              />
            ))}
          </Bar>
        ) : (
          <>
            <Area
              dataKey="rate"
              type="linear"
              stroke="none"
              fill="url(#sales-by-hour-rate-fill)"
              connectNulls={false}
              isAnimationActive={false}
              activeDot={false}
            />
            <Line
              dataKey="rate"
              type="linear"
              stroke="var(--color-rate)"
              strokeWidth={1.75}
              connectNulls={false}
              isAnimationActive={false}
              dot={renderRateDot}
              activeDot={{ r: 4 }}
            />
          </>
        )}
      </ComposedChart>
    </ChartContainer>
  );
}

function Legend() {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
      <span className="inline-flex items-center gap-1.5">
        <span className="size-2.5 rounded-[2px] bg-chart-1" />
        Sales
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-0.5 w-3.5 rounded-full bg-foreground" />
        {CONVERSION_RATE_LABEL}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="size-2.5 rounded-[2px] bg-chart-1 opacity-30" />
        Fewer than 10 sales
      </span>
    </div>
  );
}

export function SalesByHourCard({
  rows,
  lead,
  rangeLabel,
  footnote,
}: {
  rows: HourCounts[];
  lead: Series;
  /** From l1WindowLabel(state): "Last 30 days" or "1 – 15 Aug". */
  rangeLabel: string;
  footnote?: string;
}) {
  const points = withRates(rows);
  const empty = isEmptyDay(rows);
  const order: [Series, Series] = lead === "sales" ? ["sales", "rate"] : ["rate", "sales"];
  const panelLabel = (s: Series) => (s === "sales" ? "Sales" : CONVERSION_RATE_LABEL);

  return (
    <Card>
      <CardHeader className="flex flex-col gap-1">
        <CardTitle className="text-base font-semibold text-white">{COPY[lead].title}</CardTitle>
        <CardDescription className="text-sm text-slate-400">
          {COPY[lead].description} · {rangeLabel}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {empty ? (
          <p className="rounded-xl border border-dashed border-border px-4 py-10 text-center text-sm text-slate-400">
            No visits or sales in this range
          </p>
        ) : (
          <>
            <Legend />
            {isMostlyThin(points) && (
              <p className="text-xs text-slate-500">
                Most hours have fewer than 10 sales, so hour-to-hour differences here are mostly
                noise.
              </p>
            )}
            <div className="flex flex-col gap-1">
              <p className="pl-10 text-xs text-slate-400">{panelLabel(order[0])}</p>
              <HourPanel
                data={points}
                series={order[0]}
                heightClass="h-36"
                showXAxis={false}
                showTooltip
              />
            </div>
            <div className="flex flex-col gap-1">
              <p className="pl-10 text-xs text-slate-400">{panelLabel(order[1])}</p>
              <HourPanel
                data={points}
                series={order[1]}
                heightClass="h-28"
                showXAxis
                showTooltip={false}
              />
            </div>
          </>
        )}
        {footnote != null && <p className="text-xs text-slate-500">{footnote}</p>}
      </CardContent>
    </Card>
  );
}
```

- [ ] **Step 2: Typecheck**

Run: `npm run typecheck`
Expected: PASS. Recharts 3's prop types are strict about `content`, `cursor` and `dot`. If any of those three lines errors, fix the type at that line by widening the helper's props type or casting the element (for example `content={showTooltip ? <HourTooltip /> : <></>}`). Keep the behaviour unchanged and do not restructure the component.

- [ ] **Step 3: Commit**

```bash
git add src/components/hourly/sales-by-hour-card.tsx
git commit -m "feat(hourly): SalesByHourCard — stacked sales bars and conversion rate line"
```

---

### Task 5: Wire into Overview and Funnel, and check in the browser

**Files:**
- Modify: `src/app/(dashboard)/(overview)/page.tsx` (imports, the `Promise.all`, and JSX between `<RevenueChartCard …/>` and `<TopAdsTable …/>`)
- Modify: `src/app/(dashboard)/funnel/page.tsx` (imports, the `Promise.all`, and JSX between `<WastedClicksStrip …/>` and `<FunnelSegments …/>`)
- Modify: `src/app/(dashboard)/(overview)/loading.tsx`
- Modify: `src/app/(dashboard)/funnel/loading.tsx`

**Interfaces:**
- Consumes: `getSalesByHour` (Task 2), `l1WindowLabel` (Task 3), `SalesByHourCard` (Task 4), `presetState` from `@/lib/range`.
- Produces: nothing new for later tasks.

- [ ] **Step 1: Overview page**

Add these imports:

```ts
import { SalesByHourCard } from "@/components/hourly/sales-by-hour-card";
import { getSalesByHour } from "@/lib/queries/hourly";
```

Add `l1WindowLabel` to the existing `@/lib/range` import.

Extend the `Promise.all`. The destructured name and the call go **last**, so no existing position changes:

```ts
  const [kpis, daily, ads, adsSummary, spendDaily, hasL2, dayRows, hourly] =
    await Promise.all([
      getOverviewKpis(supabase, selected.id, state),
      getRevenueDaily(supabase, selected.id, state),
      getTopAds(supabase, selected.id, state),
      getAdsSummary(supabase, selected.id, state),
      getSpendDaily(supabase, selected.id, state),
      hasExternalPayments(supabase, selected.id),
      day != null
        ? getDayPayments(supabase, selected.id, day, state)
        : Promise.resolve(null),
      getSalesByHour(supabase, selected.id, state),
    ]);
```

Between `<RevenueChartCard … />` and `<TopAdsTable … />`, add:

```tsx
      <SalesByHourCard
        rows={hourly}
        lead="sales"
        rangeLabel={l1WindowLabel(state)}
      />
```

- [ ] **Step 2: Funnel page**

Add these imports:

```ts
import { SalesByHourCard } from "@/components/hourly/sales-by-hour-card";
import { getSalesByHour } from "@/lib/queries/hourly";
```

Add `l1WindowLabel` to the existing `@/lib/range` import, which already has `parseRangeParam` and `presetState`.

After `const preset = parseRangeParam(params.range);` add:

```ts
  const rangeState = presetState(preset);
```

Then change the existing `<DateRangePicker state={presetState(preset)} />` to `<DateRangePicker state={rangeState} />`.

Extend the `Promise.all`:

```ts
  const [overview, segments, hourly] = await Promise.all([
    getFunnelOverview(supabase, selected.id, preset),
    getFunnelBreakdown(
      supabase,
      selected.id,
      preset,
      lens,
      lens === "ad" ? (campaignParam as string) : undefined,
    ),
    getSalesByHour(supabase, selected.id, rangeState),
  ]);
```

Between `<WastedClicksStrip overview={overview} />` and `<FunnelSegments … />`, add:

```tsx
      <SalesByHourCard
        rows={hourly}
        lead="rate"
        rangeLabel={l1WindowLabel(rangeState)}
        footnote="Sales here come from payments, so they can read higher than Payment complete above."
      />
```

- [ ] **Step 3: Loading frames**

In `src/app/(dashboard)/(overview)/loading.tsx`, change the children to:

```tsx
      <KpiGridSkeleton />
      <CardSkeleton className="h-80" />
      <CardSkeleton className="h-96" />
      <TableCardSkeleton rows={6} />
```

Update its doc comment to: `/** Overview's loading frame: KPI bento, revenue chart, sales by hour, top-ads table. */`

In `src/app/(dashboard)/funnel/loading.tsx`, change the children to:

```tsx
      <CardSkeleton className="h-56" />
      <CardSkeleton className="h-16" />
      <CardSkeleton className="h-96" />
      <TableCardSkeleton />
```

Update its doc comment to: `/** Funnel's loading frame: stage card, wasted-clicks strip, sales by hour, lens table. */`

- [ ] **Step 4: Typecheck**

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Browser pass**

Start from a clean build directory: `rm -rf .next && npm run dev`. Never run `npm run build` while dev is running. Sign in as admin and check each item:

- [ ] **Overview, Love School, All time.**
  - Sales bars on top, rate line below.
  - Bars add up to the L1 count tile.
  - 9am bar is the tallest or near it.
  - The 4am bar and its dot are faded and hollow.
  - No noise note.
- [ ] **Hover any bar.** The dashed line shows in both panels, and the tooltip reads e.g. "9am–10am IST · Visits … · Sales … · Conversion rate …%".
- [ ] **Hover the lower panel.** The tooltip still appears in the top panel, and the cursor moves in both.
- [ ] **Funnel, Love School, Last 30 days.**
  - Title "Conversion rate by hour".
  - Rate line on top.
  - Footnote present.
  - Subtitle ends "· Last 30 days".
- [ ] **Occultyogis, Last 7 days** (on both pages).
  - Either the empty state shows (no data in the last 7 days; its sales stop at 16 Aug), or the noise note shows.
  - Pick "All time" to confirm the noise note appears when more than 12 hours are thin.
- [ ] **A custom Overview range with an L2 split window.** The hourly card does not change when the L2 window is added or removed.
- [ ] **Batra or Ai Ad Machine.** "No visits or sales in this range" shows, with no legend and no noise note.
- [ ] **Phone width (about 400px) in devtools.**
  - No horizontal scroll.
  - X labels don't overlap.
  - A tap shows the tooltip and the cursor.
- [ ] **Throttled navigation between Overview and Funnel.** The loading frame has a card-height placeholder in the new position, and nothing jumps when data lands.

If any check fails, use the `superpowers:systematic-debugging` skill before changing code.

- [ ] **Step 6: Commit**

```bash
git add "src/app/(dashboard)/(overview)/page.tsx" "src/app/(dashboard)/funnel/page.tsx" "src/app/(dashboard)/(overview)/loading.tsx" "src/app/(dashboard)/funnel/loading.tsx"
git commit -m "feat(hourly): sales by hour on Overview (sales lead) and Funnel (rate lead)"
```

---

### Task 6: STATUS, full suite, wrap-up

**Files:**
- Modify: `docs/STATUS.md`

- [ ] **Step 1: STATUS entry**

In `docs/STATUS.md`, under the phase checklist after the Phase 3 entry, add one line:

```markdown
- [x] **Sales by hour** (2026-10-06): one card on Overview (sales on top) and Funnel (conversion rate on top), L1 sales by IST payment hour vs visits by session-start hour. `sales_by_hour` RPC (migration `20261006090000`) reconciles with the L1 count and Sessions tiles by test. Descriptive only, by decision. Design: `docs/superpowers/specs/2026-10-06-sales-by-hour-design.md`.
```

Under `## Open questions`, add:

```markdown
- **Funnel "Payment complete" under-counts real payments** by 13–18% (2026-10-06: Love School 1,070 sessions vs 1,302 paid payments; Occultyogis 528 vs 610). Trace event-tracking gap, or a thank-you page that doesn't always load? The sales-by-hour card counts payments, and its Funnel footnote says so.
- **The L1 tile counts test payments.** `v_payments_attributed.is_paid` does not exclude `is_test_payment` (11 Love School rows on 2026-10-06). Every L1 aggregate, the hourly card included, follows that definition today.
```

- [ ] **Step 2: Full verification (GATE: Sharan's explicit OK for the live suite)**

Run: `npm run typecheck`
Expected: PASS.

Ask Sharan: "Run the full live test suite (`npm test`)?" On yes:

Run: `npm test`
Expected: everything passes except the known pre-existing failure at `tests/v-sessions-attributed.test.ts:175`, if it is still there. A mass of `fetch failed` sign-in errors is the known flake: re-run once before believing it.

- [ ] **Step 3: Commit**

```bash
git add docs/STATUS.md
git commit -m "docs: STATUS — sales by hour shipped; payment-event gap and test-payment open questions"
```

Do not push. Pushing (and the Vercel deploy it triggers) needs Sharan's explicit OK.
