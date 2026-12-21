import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { presetState, type RangePreset, type RangeState } from "@/lib/range";
import { adminClient, clientClient } from "./helpers/supabase";
import {
  DAY_PAYMENTS_LIMIT,
  getClients,
  getDayPayments,
  getOverviewKpis,
  getProducts,
  getRevenueDaily,
  getTopAds,
  istToday,
  rangeStartDay,
  type DayPaymentRow,
  type OverviewKpis,
  type RevenueDailyRow,
  type TopAdRow,
} from "@/lib/queries/overview";
import { getSalesByHour } from "@/lib/queries/hourly";
import { getFunnelBreakdown, getFunnelOverview } from "@/lib/queries/funnel";
import {
  getCustomersByAd,
  getCustomersKpis,
  getCustomersPage,
  getTopCustomers,
  type CustomersKpis,
  type PeoplePageOpts,
} from "@/lib/queries/customers";
import {
  getAdsBreakdown,
  getAdsSummary,
  getSpendDaily,
  type AdsBreakdownRow,
  type AdsSummary,
  type SpendDailyRow,
} from "@/lib/queries/ads";

/**
 * Live tests for the L1 product filter, through the app's own query wrappers.
 * Read-only. The nine reads without ad spend are in
 * supabase/migrations/20261221090000_product_filter_core.sql; the five
 * spend-bearing reads and campaign ownership (`metric_campaign_owner`) in
 * 20261221090100_product_filter_spend.sql.
 *
 * Client under test: Astro Arun Pandit, the client that runs several products.
 * Relationships, never absolute counts: rows arrive while the suite runs, so
 * every cross-call comparison retries a few times before failing.
 *
 * The rules under test (design doc 2026-12-21):
 *   sessions -> the session's product; L1 -> the payment's product;
 *   L2 and customers -> the product of the customer's FIRST purchase;
 *   spend -> the product that OWNS the ad's campaign in the window.
 *
 * The database is a small instance near its 8 s statement timeout, so fans of
 * one RPC over every product run one call at a time (`eachProduct`), never in
 * a Promise.all, and the busiest product is computed once per window.
 */

const AAP = "Astro Arun Pandit";
const PRESETS: RangePreset[] = ["30d", "all"];
/** "all" on this client runs several heavy RPCs per test; Nano is slow. */
const SLOW = 180_000;

function anonClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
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

type Fixture = {
  clientId: string;
  /** Every product of the client, catalogue order. */
  ids: string[];
};

/** Loaded once per file (products are static); a failed load is not cached. */
let fixture: Promise<Fixture> | null = null;
function aapFixture(admin: SupabaseClient): Promise<Fixture> {
  fixture ??= loadFixture(admin).catch((error: unknown) => {
    fixture = null;
    throw error;
  });
  return fixture;
}

async function loadFixture(admin: SupabaseClient): Promise<Fixture> {
  const c = (await getClients(admin)).find((x) => x.name === AAP);
  if (!c) throw new Error(`${AAP} client not found`);
  const products = await getProducts(admin, c.id);
  if (products.length < 2) {
    throw new Error(`${AAP} needs at least two products for these tests`);
  }
  return { clientId: c.id, ids: products.map((p) => p.id) };
}

/** One call per product, one at a time (see the header: Nano). */
async function eachProduct<T>(
  ids: string[],
  call: (one: string[]) => Promise<T>,
): Promise<T[]> {
  const out: T[] = [];
  for (const id of ids) out.push(await call([id]));
  return out;
}

/** Memoised per key for the whole file; a failed load is not cached. */
const memo = new Map<string, Promise<string>>();
function cached(key: string, load: () => Promise<string>): Promise<string> {
  let found = memo.get(key);
  if (!found) {
    found = load().catch((error: unknown) => {
      memo.delete(key);
      throw error;
    });
    memo.set(key, found);
  }
  return found;
}

/** The product scoring highest on `measure`; throws if every product scores 0. */
async function argmaxProduct<T>(
  ids: string[],
  call: (one: string[]) => Promise<T>,
  measure: (row: T) => number,
  what: string,
): Promise<string> {
  const parts = await eachProduct(ids, call);
  let main = ids[0];
  let best = -1;
  parts.forEach((row, i) => {
    const m = measure(row);
    if (m > best) {
      best = m;
      main = ids[i];
    }
  });
  if (best <= 0) throw new Error(`no product has ${what} in this window`);
  return main;
}

/**
 * The product with the most paid L1 in this window, so the "one product"
 * tests are never vacuous (a webinar that stopped running would be).
 * Computed once per client and window, then shared by every test.
 */
function busiest(
  admin: SupabaseClient,
  { clientId, ids }: Fixture,
  state: RangeState,
): Promise<string> {
  return cached(`l1|${clientId}|${JSON.stringify(state)}`, () =>
    argmaxProduct(
      ids,
      (one) => getOverviewKpis(admin, clientId, state, one),
      (k) => k.l1_paid_count,
      "paid L1",
    ),
  );
}

/**
 * The product owning the most spend in this window, so the spend agreement
 * tests compare real money, never 0 = 0. Once per client and window.
 */
function busiestBySpend(
  admin: SupabaseClient,
  { clientId, ids }: Fixture,
  state: RangeState,
): Promise<string> {
  return cached(`spend|${clientId}|${JSON.stringify(state)}`, () =>
    argmaxProduct(
      ids,
      (one) => getAdsSummary(admin, clientId, state, one),
      (s) => s.spend_paise,
      "owned ad spend",
    ),
  );
}

const sum = <T>(rows: T[], f: (r: T) => number) =>
  rows.reduce((s, r) => s + f(r), 0);

const sessionsAndL1 = (k: OverviewKpis) => ({
  l1_revenue_paise: k.l1_revenue_paise,
  l1_paid_count: k.l1_paid_count,
  sessions_count: k.sessions_count,
});

const tierSum = (
  rows: AdsBreakdownRow[],
  tier: AdsBreakdownRow["tier"],
  f: (r: AdsBreakdownRow) => number,
) => sum(rows.filter((r) => r.tier === tier), f);

function addDays(day: string, n: number): string {
  const t = Date.parse(`${day}T00:00:00Z`) + n * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

const PEOPLE: PeoplePageOpts = {
  sort: "ltv",
  dir: "desc",
  repeatOnly: false,
  page: 0,
};

describe("product filter — nothing selected equals every product selected", () => {
  it.each(PRESETS)(
    "sessions and L1 agree across every helper (%s)",
    async (preset) => {
      // Catches: a predicate that drops rows when every product is ticked, or
      // a product expression read off the wrong row (e.g. the L2 customer's
      // product applied to an L1 arm).
      const admin = await adminClient();
      const { clientId, ids } = await aapFixture(admin);
      const state = presetState(preset);
      await attemptStable(async () => {
        const offK = await getOverviewKpis(admin, clientId, state);
        const allK = await getOverviewKpis(admin, clientId, state, ids);
        expect(sessionsAndL1(allK)).toEqual(sessionsAndL1(offK));
      });
      await attemptStable(async () => {
        const l1ByDay = (rows: RevenueDailyRow[]) =>
          rows
            .filter((r) => r.l1_revenue_paise !== 0)
            .map((r) => [r.day, r.l1_revenue_paise]);
        const [off, all] = await Promise.all([
          getRevenueDaily(admin, clientId, state),
          getRevenueDaily(admin, clientId, state, ids),
        ]);
        expect(l1ByDay(all)).toEqual(l1ByDay(off));
      });
      await attemptStable(async () => {
        const l1ByAd = (rows: TopAdRow[]) =>
          rows
            .filter((r) => r.l1_revenue_paise !== 0 || r.customers_count !== 0)
            .map((r) => [r.ad_key, r.l1_revenue_paise, r.customers_count])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
        const [off, all] = await Promise.all([
          getTopAds(admin, clientId, state),
          getTopAds(admin, clientId, state, ids),
        ]);
        expect(l1ByAd(all)).toEqual(l1ByAd(off));
      });
      await attemptStable(async () => {
        const [off, all] = await Promise.all([
          getSalesByHour(admin, clientId, state),
          getSalesByHour(admin, clientId, state, ids),
        ]);
        expect(all).toEqual(off);
      });
      await attemptStable(async () => {
        const [off, all] = await Promise.all([
          getFunnelOverview(admin, clientId, preset),
          getFunnelOverview(admin, clientId, preset, ids),
        ]);
        expect(all).toEqual(off);
      });
      for (const lens of ["campaign", "page", "product"] as const) {
        await attemptStable(async () => {
          const [off, all] = await Promise.all([
            getFunnelBreakdown(admin, clientId, preset, lens),
            getFunnelBreakdown(admin, clientId, preset, lens, undefined, ids),
          ]);
          expect(all).toEqual(off);
        });
      }
      await attemptStable(async () => {
        const daily = await getRevenueDaily(admin, clientId, state);
        const topDay = [...daily].sort((a, b) => b.l1_revenue_paise - a.l1_revenue_paise)[0];
        // A window with no L1 day would make this comparison vacuous: fail.
        expect(topDay?.l1_revenue_paise ?? 0).toBeGreaterThan(0);
        const l1Rows = (rows: DayPaymentRow[]) =>
          rows.filter((r) => r.arm === "l1");
        const [off, all] = await Promise.all([
          getDayPayments(admin, clientId, topDay.day, state),
          getDayPayments(admin, clientId, topDay.day, state, ids),
        ]);
        expect(l1Rows(off).length).toBeGreaterThan(0);
        expect(l1Rows(all)).toEqual(l1Rows(off));
      });
    },
    SLOW,
  );
});

describe("product filter — the parts sum to the whole", () => {
  it.each(PRESETS)(
    "Σ single-product kpis = unfiltered kpis, L2 via l2_unassigned_paise (%s)",
    async (preset) => {
      // Catches: a row counted under two products (parts exceed the whole) or
      // under none without being reported (money disappearing).
      const admin = await adminClient();
      const { clientId, ids } = await aapFixture(admin);
      const state = presetState(preset);
      await attemptStable(async () => {
        const whole = await getOverviewKpis(admin, clientId, state);
        const parts = await eachProduct(ids, (one) =>
          getOverviewKpis(admin, clientId, state, one),
        );
        expect(sum(parts, (k) => k.sessions_count)).toBe(whole.sessions_count);
        expect(sum(parts, (k) => k.l1_paid_count)).toBe(whole.l1_paid_count);
        expect(sum(parts, (k) => k.l1_revenue_paise)).toBe(whole.l1_revenue_paise);

        // Unassigned L2 depends only on the window, never on which product is
        // asked for: it is the L2 that belongs to no product at all.
        const unassigned = parts[0].l2_unassigned_paise;
        for (const k of parts) expect(k.l2_unassigned_paise).toBe(unassigned);
        expect(sum(parts, (k) => k.l2_revenue_paise) + unassigned).toBe(
          whole.l2_revenue_paise,
        );
      });
    },
    SLOW,
  );

  it.each(PRESETS)(
    "every product ticked: L2 + l2_unassigned_paise = unfiltered L2 (%s)",
    async (preset) => {
      const admin = await adminClient();
      const { clientId, ids } = await aapFixture(admin);
      const state = presetState(preset);
      await attemptStable(async () => {
        const off = await getOverviewKpis(admin, clientId, state);
        const all = await getOverviewKpis(admin, clientId, state, ids);
        expect(all.l2_revenue_paise + all.l2_unassigned_paise).toBe(off.l2_revenue_paise);
      });
    },
    SLOW,
  );
});

describe("product filter — pages agree under a filter", () => {
  it.each(PRESETS)(
    "kpis, top ads, daily, hourly and funnel reconcile for one product (%s)",
    async (preset) => {
      // Catches: one function filtering L2 by the payment's product and
      // another by the customer's first product, or sessions read off a
      // different product column in the hourly/funnel reads.
      const admin = await adminClient();
      const fx = await aapFixture(admin);
      const { clientId } = fx;
      const state = presetState(preset);
      const main = await busiest(admin, fx, state);
      const one = [main];
      await attemptStable(async () => {
        const kpis = await getOverviewKpis(admin, clientId, state, one);
        const topAds = await getTopAds(admin, clientId, state, one);
        const daily = await getRevenueDaily(admin, clientId, state, one);
        const hourly = await getSalesByHour(admin, clientId, state, one);
        const funnel = await getFunnelOverview(admin, clientId, preset, one);
        const byProduct = await getFunnelBreakdown(
          admin,
          clientId,
          preset,
          "product",
          undefined,
          one,
        );
        expect(kpis.l1_paid_count).toBeGreaterThan(0);

        expect(sum(topAds, (r) => r.l2_revenue_paise)).toBe(kpis.l2_revenue_paise);
        expect(sum(topAds, (r) => r.l1_revenue_paise)).toBe(kpis.l1_revenue_paise);

        expect(sum(daily, (r) => r.l1_revenue_paise)).toBe(kpis.l1_revenue_paise);
        expect(sum(daily, (r) => r.l2_revenue_paise)).toBe(kpis.l2_revenue_paise);

        expect(sum(hourly, (r) => r.sales)).toBe(kpis.l1_paid_count);
        expect(sum(hourly, (r) => r.visits)).toBe(kpis.sessions_count);

        expect(funnel.sessions).toBe(kpis.sessions_count);
        // The funnel's own "by product" lens lists only the ticked product.
        expect(byProduct.map((r) => r.segment_key)).toEqual([main]);
        expect(sum(byProduct, (r) => r.sessions)).toBe(funnel.sessions);
      });
    },
    SLOW,
  );

  it.each(PRESETS)(
    "the busiest filtered day's drill-down sums to that day's filtered bar (%s)",
    async (preset) => {
      // Review Focus 5: a day opened from the revenue chart under a filter.
      const admin = await adminClient();
      const fx = await aapFixture(admin);
      const { clientId } = fx;
      const state = presetState(preset);
      const main = await busiest(admin, fx, state);
      await attemptStable(async () => {
        const daily = await getRevenueDaily(admin, clientId, state, [main]);
        const day = [...daily].sort((a, b) => b.l1_revenue_paise - a.l1_revenue_paise)[0];
        expect(day?.l1_revenue_paise ?? 0).toBeGreaterThan(0);
        const rows = await getDayPayments(admin, clientId, day.day, state, [main]);
        if (rows.length >= DAY_PAYMENTS_LIMIT) {
          throw new Error(`${day.day} has ${rows.length} rows: drill-down limit reached`);
        }
        const l1 = sum(rows.filter((r) => r.arm === "l1"), (r) => r.amount);
        const l2 = sum(rows.filter((r) => r.arm === "l2"), (r) => r.amount);
        expect(l1).toBe(day.l1_revenue_paise);
        expect(l2).toBe(day.l2_revenue_paise);
        expect(l1 + l2).toBe(day.l1_revenue_paise + day.l2_revenue_paise);
      });
    },
    SLOW,
  );
});

describe("product filter — combined with the split L2 window", () => {
  it(
    "filtered split L2 never exceeds unfiltered split L2, and the parts still sum",
    async () => {
      // Review Focus 3: L1 = last 30 days, L2 = last 7 days, plus a product.
      const admin = await adminClient();
      const { clientId, ids } = await aapFixture(admin);
      const today = istToday();
      const state: RangeState = {
        l1: { kind: "custom", from: addDays(today, -29), to: today },
        l2: { from: addDays(today, -6), to: today },
      };
      // The product with the most split-window L2: the cross-page check below
      // must compare real money, never 0 = 0.
      let main = ids[0];
      await attemptStable(async () => {
        const whole = await getOverviewKpis(admin, clientId, state);
        const parts = await eachProduct(ids, (one) =>
          getOverviewKpis(admin, clientId, state, one),
        );
        for (const k of parts) {
          expect(k.l2_revenue_paise).toBeLessThanOrEqual(whole.l2_revenue_paise);
          expect(k.l2_count).toBeLessThanOrEqual(whole.l2_count);
        }
        expect(
          sum(parts, (k) => k.l2_revenue_paise) + parts[0].l2_unassigned_paise,
        ).toBe(whole.l2_revenue_paise);
        let best = -1;
        parts.forEach((k, i) => {
          if (k.l2_revenue_paise > best) {
            best = k.l2_revenue_paise;
            main = ids[i];
          }
        });
      });
      await attemptStable(async () => {
        const kpis = await getOverviewKpis(admin, clientId, state, [main]);
        const daily = await getRevenueDaily(admin, clientId, state, [main]);
        const topAds = await getTopAds(admin, clientId, state, [main]);
        const breakdown = await getAdsBreakdown(admin, clientId, state, [main]);
        expect(kpis.l2_revenue_paise).toBeGreaterThan(0);
        expect(sum(daily, (r) => r.l2_revenue_paise)).toBe(kpis.l2_revenue_paise);
        expect(sum(topAds, (r) => r.l2_revenue_paise)).toBe(kpis.l2_revenue_paise);
        // ads_breakdown's L2 arm takes the same rule in split mode too.
        expect(tierSum(breakdown, "ad", (r) => r.l2_revenue_paise)).toBe(
          kpis.l2_revenue_paise,
        );
      });
    },
    SLOW,
  );
});

describe("product filter — customers", () => {
  it.each(PRESETS)(
    "People: one product + the others + no-product customers = everyone (%s)",
    async (preset) => {
      // Catches: the People list and the RPCs disagreeing on the customer key,
      // or a customer counted under two products. Customers with no first
      // product (L2-only, hand-recorded) are in "all products" only, so they
      // are counted separately rather than assumed to be zero.
      const admin = await adminClient();
      const fx = await aapFixture(admin);
      const { clientId, ids } = fx;
      const main = await busiest(admin, fx, presetState(preset));
      const others = ids.filter((id) => id !== main);
      const fromDay = rangeStartDay(preset, istToday());
      await attemptStable(async () => {
        let noProduct = admin
          .from("v_customers_attributed")
          .select("customer_id", { count: "exact", head: true })
          .eq("client_id", clientId)
          .is("l1_product_id", null);
        if (fromDay != null) noProduct = noProduct.gte("acquired_day_ist", fromDay);
        const [whole, mine, rest, orphans] = await Promise.all([
          getCustomersPage(admin, clientId, preset, PEOPLE),
          getCustomersPage(admin, clientId, preset, PEOPLE, [main]),
          getCustomersPage(admin, clientId, preset, PEOPLE, others),
          noProduct,
        ]);
        if (orphans.error) throw new Error(orphans.error.message);
        expect(mine.total).toBeGreaterThan(0);
        expect(mine.total + rest.total + (orphans.count ?? 0)).toBe(whole.total);
      });
    },
    SLOW,
  );

  it.each(PRESETS)(
    "top customers under one product all acquired through that product (%s)",
    async (preset) => {
      const admin = await adminClient();
      const fx = await aapFixture(admin);
      const { clientId } = fx;
      const main = await busiest(admin, fx, presetState(preset));
      const top = await getTopCustomers(admin, clientId, preset, 8, [main]);
      expect(top.length).toBeGreaterThan(0);
      const { data, error } = await admin
        .from("v_customers_attributed")
        .select("customer_id, l1_product_id")
        .in(
          "customer_id",
          top.map((r) => r.customer_id),
        );
      if (error) throw new Error(error.message);
      expect(data ?? []).toHaveLength(top.length);
      for (const row of data ?? []) expect(row.l1_product_id).toBe(main);
    },
    SLOW,
  );
});

describe("product filter — ad spend through campaign ownership", () => {
  it.each(PRESETS)(
    "metric_campaign_owner names at most one owner per campaign, always one of the client's products (%s)",
    async (preset) => {
      // The premise of "spend parts sum to the whole": a campaign has one
      // owner, and that owner is in the product list the parts are taken over.
      const admin = await adminClient();
      const { clientId, ids } = await aapFixture(admin);
      const { data, error } = await admin.rpc("metric_campaign_owner", {
        p_client_id: clientId,
        p_from_day: rangeStartDay(preset, istToday()),
        p_to_day: null,
      });
      if (error) throw new Error(error.message);
      const rows = (data ?? []) as Array<{ campaign_key: string | null; product_id: string }>;
      expect(rows.length).toBeGreaterThan(0);
      const keys = rows.map((r) => r.campaign_key);
      expect(new Set(keys).size).toBe(keys.length);
      for (const r of rows) {
        expect(r.campaign_key).not.toBeNull();
        expect(ids).toContain(r.product_id);
      }
    },
    SLOW,
  );

  it.each(PRESETS)(
    "Σ single-product spend + spend_unassigned_paise = unfiltered spend, in ads_summary and customers_kpis (%s)",
    async (preset) => {
      // Review Focus 4 and the "money disappearing" anti-goal: every rupee of
      // spend is in exactly one product's view or in the unassigned figure.
      const admin = await adminClient();
      const { clientId, ids } = await aapFixture(admin);
      const state = presetState(preset);
      await attemptStable(async () => {
        const whole = await getAdsSummary(admin, clientId, state);
        const parts = await eachProduct(ids, (one) =>
          getAdsSummary(admin, clientId, state, one),
        );
        const all = await getAdsSummary(admin, clientId, state, ids);
        expect(whole.spend_paise).toBeGreaterThan(0);
        // Unassigned spend depends only on the window, never on the product.
        const unassigned = parts[0].spend_unassigned_paise;
        for (const s of parts) expect(s.spend_unassigned_paise).toBe(unassigned);
        expect(sum(parts, (s) => s.spend_paise) + unassigned).toBe(whole.spend_paise);
        // Every product ticked: all owned spend, plus the unowned remainder.
        expect(all.spend_unassigned_paise).toBe(unassigned);
        expect(all.spend_paise + all.spend_unassigned_paise).toBe(whole.spend_paise);
      });
      await attemptStable(async () => {
        const whole = await getCustomersKpis(admin, clientId, preset);
        const parts: CustomersKpis[] = await eachProduct(ids, (one) =>
          getCustomersKpis(admin, clientId, preset, one),
        );
        expect(whole.spend_paise).toBeGreaterThan(0);
        const unassigned = parts[0].spend_unassigned_paise;
        for (const k of parts) expect(k.spend_unassigned_paise).toBe(unassigned);
        expect(sum(parts, (k) => k.spend_paise) + unassigned).toBe(whole.spend_paise);
      });
    },
    SLOW,
  );

  it.each(PRESETS)(
    "unassigned spend = spend of campaigns with no tracked session in the window (%s)",
    async (preset) => {
      // Review Focus 4 against an independent oracle: in the UNFILTERED
      // breakdown, a campaign row with zero sessions is exactly a campaign no
      // product owns (same view, same window), so its spend is in no
      // product's view. unassigned is product-independent, so any id serves.
      const admin = await adminClient();
      const { clientId, ids } = await aapFixture(admin);
      const state = presetState(preset);
      await attemptStable(async () => {
        const rows = await getAdsBreakdown(admin, clientId, state);
        const summary = await getAdsSummary(admin, clientId, state, [ids[0]]);
        const kpis = await getCustomersKpis(admin, clientId, preset, [ids[0]]);
        const unowned = sum(
          rows.filter((r) => r.tier === "campaign" && r.sessions_count === 0),
          (r) => r.spend_paise,
        );
        expect(summary.spend_unassigned_paise).toBe(unowned);
        expect(kpis.spend_unassigned_paise).toBe(unowned);
      });
    },
    SLOW,
  );

  it.each(PRESETS)(
    "one product: Ads summary, daily spend, Ads breakdown and Customers agree on spend (%s)",
    async (preset) => {
      // Catches: one spend-bearing function applying ownership on a different
      // window or key than another, so CAC and the Ads spend tile disagree.
      const admin = await adminClient();
      const fx = await aapFixture(admin);
      const { clientId } = fx;
      const state = presetState(preset);
      const one = [await busiestBySpend(admin, fx, state)];
      await attemptStable(async () => {
        const summary: AdsSummary = await getAdsSummary(admin, clientId, state, one);
        const daily = await getSpendDaily(admin, clientId, state, one);
        const rows = await getAdsBreakdown(admin, clientId, state, one);
        const custKpis = await getCustomersKpis(admin, clientId, preset, one);
        const custByAd = await getCustomersByAd(admin, clientId, preset, one);
        const kpis = await getOverviewKpis(admin, clientId, state, one);

        expect(summary.spend_paise).toBeGreaterThan(0);
        expect(sum(daily, (r) => r.spend_paise)).toBe(summary.spend_paise);
        expect(tierSum(rows, "campaign", (r) => r.spend_paise)).toBe(summary.spend_paise);
        expect(tierSum(rows, "ad", (r) => r.spend_paise)).toBe(summary.spend_paise);
        expect(custKpis.spend_paise).toBe(summary.spend_paise);
        expect(sum(custByAd, (r) => r.spend_paise)).toBe(summary.spend_paise);

        // The spend chart's L1 counts take the L1 rule.
        expect(sum(daily, (r) => r.l1_paid_count)).toBe(kpis.l1_paid_count);
        // Untracked spend and unattributed L1 describe the filtered set.
        expect(summary.spend_untracked_paise).toBeLessThanOrEqual(summary.spend_paise);
        expect(summary.unattributed_l1_revenue_paise).toBeLessThanOrEqual(
          kpis.l1_revenue_paise,
        );
        expect(summary.unattributed_l1_count).toBeLessThanOrEqual(kpis.l1_paid_count);
      });
    },
    SLOW,
  );

  it.each(PRESETS)(
    "one product: Ads breakdown L1, L2 and sessions equal Overview's (%s)",
    async (preset) => {
      // The ad tier includes its null-key Unattributed rows, so Σ over it is
      // the whole; the campaign tier must agree too.
      const admin = await adminClient();
      const fx = await aapFixture(admin);
      const { clientId } = fx;
      const state = presetState(preset);
      const one = [await busiest(admin, fx, state)];
      await attemptStable(async () => {
        const rows = await getAdsBreakdown(admin, clientId, state, one);
        const kpis = await getOverviewKpis(admin, clientId, state, one);
        expect(kpis.l1_paid_count).toBeGreaterThan(0);
        for (const tier of ["ad", "campaign"] as const) {
          expect(tierSum(rows, tier, (r) => r.l2_revenue_paise), tier).toBe(
            kpis.l2_revenue_paise,
          );
          expect(tierSum(rows, tier, (r) => r.l2_count), tier).toBe(kpis.l2_count);
          expect(tierSum(rows, tier, (r) => r.l1_revenue_paise), tier).toBe(
            kpis.l1_revenue_paise,
          );
          expect(tierSum(rows, tier, (r) => r.l1_paid_count), tier).toBe(kpis.l1_paid_count);
          expect(tierSum(rows, tier, (r) => r.sessions_count), tier).toBe(kpis.sessions_count);
        }
      });
    },
    SLOW,
  );

  it.each(PRESETS)(
    "every product ticked leaves sessions and L1 in the spend-bearing reads unchanged (%s)",
    async (preset) => {
      // Spend legitimately differs (unowned spend drops out); sessions and L1
      // must not.
      const admin = await adminClient();
      const { clientId, ids } = await aapFixture(admin);
      const state = presetState(preset);
      await attemptStable(async () => {
        const proj = (rows: AdsBreakdownRow[]) =>
          rows
            .filter((r) => r.l1_paid_count !== 0 || r.sessions_count !== 0)
            .map((r) =>
              JSON.stringify([
                r.tier,
                r.campaign_key,
                r.adset_key,
                r.ad_key,
                r.l1_revenue_paise,
                r.l1_paid_count,
                r.sessions_count,
              ]),
            )
            .sort();
        const off = await getAdsBreakdown(admin, clientId, state);
        const all = await getAdsBreakdown(admin, clientId, state, ids);
        expect(proj(off).length).toBeGreaterThan(0);
        expect(proj(all)).toEqual(proj(off));
      });
      await attemptStable(async () => {
        const l1ByDay = (rows: SpendDailyRow[]) =>
          rows.filter((r) => r.l1_paid_count !== 0).map((r) => [r.day, r.l1_paid_count]);
        const off = await getSpendDaily(admin, clientId, state);
        const all = await getSpendDaily(admin, clientId, state, ids);
        expect(l1ByDay(all)).toEqual(l1ByDay(off));
      });
      await attemptStable(async () => {
        const off = await getAdsSummary(admin, clientId, state);
        const all = await getAdsSummary(admin, clientId, state, ids);
        expect([all.unattributed_l1_revenue_paise, all.unattributed_l1_count]).toEqual([
          off.unattributed_l1_revenue_paise,
          off.unattributed_l1_count,
        ]);
      });
    },
    SLOW,
  );
});

describe("product filter — unfiltered shape", () => {
  it.each(PRESETS)("l2_unassigned_paise is 0 when productIds is null (%s)", async (preset) => {
    const admin = await adminClient();
    const { clientId } = await aapFixture(admin);
    const nullK = await getOverviewKpis(admin, clientId, presetState(preset));
    const emptyK = await getOverviewKpis(admin, clientId, presetState(preset), []);
    expect(nullK.l2_unassigned_paise).toBe(0);
    // An empty array is "no filter" too, exactly like null.
    expect(emptyK.l2_unassigned_paise).toBe(0);
  }, SLOW);

  it.each(PRESETS)(
    "spend_unassigned_paise is 0 when productIds is null or empty (%s)",
    async (preset) => {
      const admin = await adminClient();
      const { clientId } = await aapFixture(admin);
      const state = presetState(preset);
      expect((await getAdsSummary(admin, clientId, state)).spend_unassigned_paise).toBe(0);
      expect((await getAdsSummary(admin, clientId, state, [])).spend_unassigned_paise).toBe(0);
      expect((await getCustomersKpis(admin, clientId, preset)).spend_unassigned_paise).toBe(0);
      expect(
        (await getCustomersKpis(admin, clientId, preset, [])).spend_unassigned_paise,
      ).toBe(0);
    },
    SLOW,
  );

  it("every new signature is the only overload (no PGRST203 without p_product_ids)", async () => {
    // Catches: a `create or replace` that left the old argument list behind,
    // which makes PostgREST refuse every call that omits the new parameter.
    const admin = await adminClient();
    const { clientId } = await aapFixture(admin);
    const base = { p_client_id: clientId, p_days: 7 };
    const calls: Array<[string, Record<string, unknown>]> = [
      ["overview_kpis", base],
      ["overview_revenue_daily", base],
      ["overview_top_ads", base],
      ["overview_day_payments", { ...base, p_day: istToday() }],
      ["sales_by_hour", base],
      ["funnel_overview", base],
      ["funnel_breakdown", { ...base, p_dimension: "product" }],
      ["customers_ladder", base],
      ["customers_top", base],
      ["ads_breakdown", base],
      ["ads_summary", base],
      ["overview_spend_daily", base],
      ["customers_kpis", base],
      ["customers_by_ad", base],
    ];
    for (const [fn, args] of calls) {
      const { error } = await admin.rpc(fn, args);
      expect(error, fn).toBeNull();
    }
  }, SLOW);
});

describe("product filter — tenancy and grants", () => {
  it("a client login passing another tenant's product ids gets zeros, never their rows", async () => {
    // Catches: the filter widening what RLS allows (it may only narrow).
    const [admin, client] = await Promise.all([adminClient(), clientClient()]);
    const { clientId: aapId, ids: aapIds } = await aapFixture(admin);
    const { data: own, error } = await client.from("clients").select("id");
    if (error) throw new Error(error.message);
    expect(own ?? []).toHaveLength(1);
    const ownId = own![0].id as string;
    expect(ownId).not.toBe(aapId);

    // The other tenant's catalogue is invisible to begin with.
    expect(await getProducts(client, aapId)).toEqual([]);

    const state = presetState("all");
    const onOwn = await getOverviewKpis(client, ownId, state, aapIds);
    const onTheirs = await getOverviewKpis(client, aapId, state, aapIds);
    const adminOnOwn = await getOverviewKpis(admin, ownId, state, aapIds);
    for (const k of [onOwn, onTheirs]) {
      expect(sessionsAndL1(k)).toEqual({
        l1_revenue_paise: 0,
        l1_paid_count: 0,
        sessions_count: 0,
      });
      expect(k.l2_revenue_paise).toBe(0);
      expect(k.l2_count).toBe(0);
    }
    expect(onTheirs.l2_unassigned_paise).toBe(0);
    // Unassigned L2 under a filter is the caller's OWN unlinked L2 — the same
    // number the admin sees for that tenant — never anything of the other one.
    expect(onOwn.l2_unassigned_paise).toBe(adminOnOwn.l2_unassigned_paise);
  }, SLOW);

  it("a client login passing another tenant's product ids gets zero spend, never theirs", async () => {
    // Catches: ownership computed over sessions the caller cannot see, or
    // spend of another tenant leaking through the filter.
    const [admin, client] = await Promise.all([adminClient(), clientClient()]);
    const { clientId: aapId, ids: aapIds } = await aapFixture(admin);
    const { data: own, error } = await client.from("clients").select("id");
    if (error) throw new Error(error.message);
    expect(own ?? []).toHaveLength(1);
    const ownId = own![0].id as string;
    const state = presetState("all");

    expect(await getAdsSummary(client, aapId, state, aapIds)).toEqual({
      spend_paise: 0,
      spend_untracked_paise: 0,
      unattributed_l1_revenue_paise: 0,
      unattributed_l1_count: 0,
      spend_unassigned_paise: 0,
    });
    const custTheirs = await getCustomersKpis(client, aapId, "all", aapIds);
    expect(custTheirs.spend_paise).toBe(0);
    expect(custTheirs.spend_unassigned_paise).toBe(0);

    await attemptStable(async () => {
      const onOwn = await getAdsSummary(client, ownId, state, aapIds);
      const adminOnOwn = await getAdsSummary(admin, ownId, state, aapIds);
      expect([
        onOwn.spend_paise,
        onOwn.spend_untracked_paise,
        onOwn.unattributed_l1_revenue_paise,
        onOwn.unattributed_l1_count,
      ]).toEqual([0, 0, 0, 0]);
      // Unassigned spend under a filter is the caller's OWN unowned spend —
      // the same number the admin sees for that tenant.
      expect(onOwn.spend_unassigned_paise).toBe(adminOnOwn.spend_unassigned_paise);
    });
  }, SLOW);

  it("denies the anon role on every new signature", async () => {
    const anon = anonClient();
    const zero = "00000000-0000-0000-0000-000000000000";
    const base = { p_client_id: zero, p_days: null, p_product_ids: [zero] };
    for (const [fn, args] of [
      ["overview_kpis", base],
      ["overview_revenue_daily", base],
      ["overview_top_ads", base],
      ["overview_day_payments", { ...base, p_day: istToday() }],
      ["sales_by_hour", base],
      ["funnel_overview", base],
      ["funnel_breakdown", { ...base, p_dimension: "product" }],
      ["customers_ladder", base],
      ["customers_top", base],
      ["ads_breakdown", base],
      ["ads_summary", base],
      ["overview_spend_daily", base],
      ["customers_kpis", base],
      ["customers_by_ad", base],
      ["metric_campaign_owner", { p_client_id: zero, p_from_day: null, p_to_day: null }],
    ] as Array<[string, Record<string, unknown>]>) {
      const { error } = await anon.rpc(fn, args);
      // The permission error specifically: any other error (a wrong argument
      // list, PGRST202/203) would mean the grant was never exercised.
      expect(error?.code, fn).toBe("42501");
    }
  }, SLOW);
});
