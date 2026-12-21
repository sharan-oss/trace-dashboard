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
  getCustomersPage,
  getTopCustomers,
  type PeoplePageOpts,
} from "@/lib/queries/customers";

/**
 * Live tests for the L1 product filter on the nine reads without ad spend
 * (supabase/migrations/20261221090000_product_filter_core.sql), through the
 * app's own query wrappers. Read-only.
 *
 * Client under test: Astro Arun Pandit, the client that runs several products.
 * Relationships, never absolute counts: rows arrive while the suite runs, so
 * every cross-call comparison retries a few times before failing.
 *
 * The rules under test (design doc 2026-12-21):
 *   sessions -> the session's product; L1 -> the payment's product;
 *   L2 and customers -> the product of the customer's FIRST purchase.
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

/**
 * The product with the most paid L1 in this window, so the "one product"
 * tests are never vacuous (a webinar that stopped running would be).
 */
async function busiest(
  admin: SupabaseClient,
  { clientId, ids }: Fixture,
  state: RangeState,
): Promise<string> {
  let main = ids[0];
  let best = -1;
  for (const id of ids) {
    const k = await getOverviewKpis(admin, clientId, state, [id]);
    if (k.l1_paid_count > best) {
      best = k.l1_paid_count;
      main = id;
    }
  }
  return main;
}

const sum = <T>(rows: T[], f: (r: T) => number) =>
  rows.reduce((s, r) => s + f(r), 0);

const sessionsAndL1 = (k: OverviewKpis) => ({
  l1_revenue_paise: k.l1_revenue_paise,
  l1_paid_count: k.l1_paid_count,
  sessions_count: k.sessions_count,
});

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
        const [offK, allK] = await Promise.all([
          getOverviewKpis(admin, clientId, state),
          getOverviewKpis(admin, clientId, state, ids),
        ]);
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
        if (!topDay || topDay.l1_revenue_paise === 0) return;
        const l1Rows = (rows: DayPaymentRow[]) =>
          rows.filter((r) => r.arm === "l1");
        const [off, all] = await Promise.all([
          getDayPayments(admin, clientId, topDay.day, state),
          getDayPayments(admin, clientId, topDay.day, state, ids),
        ]);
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
        const [whole, ...parts] = await Promise.all([
          getOverviewKpis(admin, clientId, state),
          ...ids.map((id) => getOverviewKpis(admin, clientId, state, [id])),
        ]);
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
        const [off, all] = await Promise.all([
          getOverviewKpis(admin, clientId, state),
          getOverviewKpis(admin, clientId, state, ids),
        ]);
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
        const [kpis, topAds, daily, hourly, funnel, byProduct] = await Promise.all([
          getOverviewKpis(admin, clientId, state, one),
          getTopAds(admin, clientId, state, one),
          getRevenueDaily(admin, clientId, state, one),
          getSalesByHour(admin, clientId, state, one),
          getFunnelOverview(admin, clientId, preset, one),
          getFunnelBreakdown(admin, clientId, preset, "product", undefined, one),
        ]);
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
      await attemptStable(async () => {
        const [whole, ...parts] = await Promise.all([
          getOverviewKpis(admin, clientId, state),
          ...ids.map((id) => getOverviewKpis(admin, clientId, state, [id])),
        ]);
        for (const k of parts) {
          expect(k.l2_revenue_paise).toBeLessThanOrEqual(whole.l2_revenue_paise);
          expect(k.l2_count).toBeLessThanOrEqual(whole.l2_count);
        }
        expect(
          sum(parts, (k) => k.l2_revenue_paise) + parts[0].l2_unassigned_paise,
        ).toBe(whole.l2_revenue_paise);
      });
      await attemptStable(async () => {
        const [kpis, daily, topAds] = await Promise.all([
          getOverviewKpis(admin, clientId, state, [ids[0]]),
          getRevenueDaily(admin, clientId, state, [ids[0]]),
          getTopAds(admin, clientId, state, [ids[0]]),
        ]);
        expect(sum(daily, (r) => r.l2_revenue_paise)).toBe(kpis.l2_revenue_paise);
        expect(sum(topAds, (r) => r.l2_revenue_paise)).toBe(kpis.l2_revenue_paise);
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

describe("product filter — unfiltered shape", () => {
  it.each(PRESETS)("l2_unassigned_paise is 0 when productIds is null (%s)", async (preset) => {
    const admin = await adminClient();
    const { clientId } = await aapFixture(admin);
    const [nullK, emptyK] = await Promise.all([
      getOverviewKpis(admin, clientId, presetState(preset)),
      getOverviewKpis(admin, clientId, presetState(preset), []),
    ]);
    expect(nullK.l2_unassigned_paise).toBe(0);
    // An empty array is "no filter" too, exactly like null.
    expect(emptyK.l2_unassigned_paise).toBe(0);
  }, SLOW);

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
    const [onOwn, onTheirs, adminOnOwn] = await Promise.all([
      getOverviewKpis(client, ownId, state, aapIds),
      getOverviewKpis(client, aapId, state, aapIds),
      getOverviewKpis(admin, ownId, state, aapIds),
    ]);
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
    ] as Array<[string, Record<string, unknown>]>) {
      const { error } = await anon.rpc(fn, args);
      expect(error, fn).not.toBeNull();
    }
  });
});
