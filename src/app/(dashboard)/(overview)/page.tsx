import { cookies } from "next/headers";
import {
  IndianRupee,
  Megaphone,
  MousePointerClick,
  Percent,
  TrendingUp,
  Users,
} from "lucide-react";
import { BentoGrid } from "@/components/ui/bento-grid";
import { DateRangePicker } from "@/components/date-range-picker";
import { ProductFilter } from "@/components/product-filter";
import { SalesByHourCard } from "@/components/hourly/sales-by-hour-card";
import { DayDetailSheet } from "@/components/overview/day-detail-sheet";
import { KpiTile } from "@/components/overview/kpi-tile";
import { RevenueChartCard } from "@/components/overview/revenue-chart-card";
import { TopAdsTable } from "@/components/overview/top-ads-table";
import { CLIENT_COOKIE, resolveSelectedClient } from "@/lib/client-selection";
import {
  formatCount,
  formatDayRange,
  formatINR,
  formatPercent,
} from "@/lib/format";
import {
  CONVERSION_RATE_LABEL,
  CPA_LABEL,
  META_SPEND_LABEL,
  conversionRate,
  cpa,
} from "@/lib/metrics/definitions";
import { getAdsSummary, getSpendDaily } from "@/lib/queries/ads";
import { getSalesByHour } from "@/lib/queries/hourly";
import {
  DAY_PAYMENTS_LIMIT,
  chartSpan,
  fillDailyGaps,
  getClients,
  getDayPayments,
  getOverviewKpis,
  getProducts,
  getRevenueDaily,
  getTopAds,
  hasExternalPayments,
  istToday,
  rangeStartDay,
} from "@/lib/queries/overview";
import {
  noTiedSpendCaption,
  parseProductFilter,
  unassignedNote,
  type ProductSearchParams,
} from "@/lib/product-filter";
import {
  l1WindowLabel,
  parseDayParam,
  parseRangeState,
  type RangeSearchParams,
} from "@/lib/range";
import { createServerClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function OverviewPage({
  searchParams,
}: {
  searchParams: Promise<RangeSearchParams & ProductSearchParams>;
}) {
  const params = await searchParams;
  const state = parseRangeState(params);
  const day = parseDayParam(params.day);

  const supabase = await createServerClient();
  const clients = await getClients(supabase);
  const cookieStore = await cookies();
  const selected = resolveSelectedClient(
    clients,
    cookieStore.get(CLIENT_COOKIE)?.value,
  );

  if (selected == null) {
    return (
      <div className="flex flex-col gap-6 p-6 sm:p-8">
        <h1 className="text-2xl font-bold text-white">Overview</h1>
        <div className="rounded-2xl border border-border bg-card p-10 text-center backdrop-blur-md">
          <Users size={24} className="mx-auto mb-3 text-slate-600" />
          <p className="text-sm text-slate-400">
            No clients are visible to this account yet. Ask your Alttred Miinds
            contact to assign one.
          </p>
        </div>
      </div>
    );
  }

  // The filter resolves slugs against this client's own products, so it has
  // to be known before any number is fetched.
  const products = await getProducts(supabase, selected.id);
  const filter = parseProductFilter(params.products, products);

  const [kpis, daily, ads, adsSummary, spendDaily, hasL2, dayRows, hourly] =
    await Promise.all([
      getOverviewKpis(supabase, selected.id, state, filter.ids),
      getRevenueDaily(supabase, selected.id, state, filter.ids),
      getTopAds(supabase, selected.id, state, filter.ids),
      getAdsSummary(supabase, selected.id, state, filter.ids),
      getSpendDaily(supabase, selected.id, state, filter.ids),
      hasExternalPayments(supabase, selected.id),
      day != null
        ? getDayPayments(supabase, selected.id, day, state, filter.ids)
        : Promise.resolve(null),
      getSalesByHour(supabase, selected.id, state, filter.ids),
    ]);
  const noSpendCaption = noTiedSpendCaption(adsSummary.spend_paise, filter);
  const cpaValue =
    noSpendCaption != null ? null : cpa(adsSummary.spend_paise, kpis.l1_paid_count);

  // In split mode the L2 window is stamped onto every surface that shows L2,
  // so a screenshot always says which window produced the number.
  const l2WindowLabel =
    state.l2 == null ? null : formatDayRange(state.l2.from, state.l2.to);

  const today = istToday();
  const span = chartSpan(state, today);
  const fromDay =
    span.from ?? daily[0]?.day ?? spendDaily[0]?.day ?? span.to;
  const spendByDay = new Map(spendDaily.map((r) => [r.day, r]));
  const chartData = fillDailyGaps(daily, fromDay, span.to).map((r) => {
    const s = spendByDay.get(r.day);
    const spend = s?.spend_paise ?? 0;
    const paid = s?.l1_paid_count ?? 0;
    return {
      ...r,
      spend_paise: spend,
      // Null, not zero, when there are no buyers: a zero CPA reads as "free
      // customers"; the line simply breaks instead. Same when a filtered
      // selection has no spend at all.
      cpa_paise: noSpendCaption == null && paid > 0 ? Math.round(spend / paid) : null,
    };
  });

  return (
    <div className="flex flex-col gap-6 p-6 sm:p-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Overview</h1>
          <p className="mt-0.5 text-sm text-slate-400">{selected.name}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ProductFilter products={products} selectedSlugs={filter.slugs} />
          <DateRangePicker state={state} showCustom showL2Toggle={hasL2} />
        </div>
      </header>

      <BentoGrid className="auto-rows-[minmax(120px,auto)]">
        <KpiTile
          label={META_SPEND_LABEL}
          value={formatINR(adsSummary.spend_paise)}
          caption="Reported by Meta — never includes other channels"
          note={unassignedNote("spend", adsSummary.spend_unassigned_paise, filter)}
          icon={Megaphone}
        />
        <KpiTile
          label="L1 revenue"
          value={formatINR(kpis.l1_revenue_paise)}
          valueSuffix={`(${formatCount(kpis.l1_paid_count)})`}
          caption="Paid front-end transactions"
          icon={IndianRupee}
          hero
        />
        <KpiTile
          label="L2 revenue"
          value={formatINR(kpis.l2_revenue_paise)}
          valueSuffix={`(${formatCount(kpis.l2_count)})`}
          caption={
            l2WindowLabel == null
              ? "Partial import — backfill pending"
              : `Paid ${l2WindowLabel} · buyers acquired in the main range`
          }
          note={unassignedNote("L2", kpis.l2_unassigned_paise, filter)}
          icon={TrendingUp}
          hero
        />
        <KpiTile
          label={CPA_LABEL}
          value={cpaValue == null ? "n/a" : formatINR(Math.round(cpaValue))}
          caption={
            noSpendCaption ??
            (cpaValue == null
              ? "No L1 buyers in range"
              : "Meta spend per new L1 buyer")
          }
          icon={Percent}
        />
        <KpiTile
          label="Sessions"
          value={formatCount(kpis.sessions_count)}
          icon={Users}
        />
        <KpiTile
          label={CONVERSION_RATE_LABEL}
          value={formatPercent(
            conversionRate(kpis.l1_paid_count, kpis.sessions_count),
          )}
          caption="Sessions → paid"
          icon={MousePointerClick}
        />
      </BentoGrid>

      <RevenueChartCard data={chartData} l2WindowLabel={l2WindowLabel} />

      <SalesByHourCard
        rows={hourly}
        lead="sales"
        rangeLabel={l1WindowLabel(state)}
      />

      <TopAdsTable rows={ads} l2WindowLabel={l2WindowLabel} productFilter={filter} />

      {day != null && dayRows != null && (
        <DayDetailSheet
          day={day}
          // The graph's own point, so the header cannot contradict the chart.
          // A hand-typed day outside the span still opens, reading zero.
          totals={
            chartData.find((r) => r.day === day) ?? {
              day,
              l1_revenue_paise: 0,
              l2_revenue_paise: 0,
            }
          }
          rows={dayRows}
          // The L1 window as selected, NOT chartSpan — in split mode the span
          // is the union of both windows and reaches earlier than the range.
          l1Window={
            state.l1.kind === "custom"
              ? { from: state.l1.from, to: state.l1.to }
              : { from: rangeStartDay(state.l1.preset, today), to: null }
          }
          l2Window={state.l2}
          truncated={dayRows.length >= DAY_PAYMENTS_LIMIT}
        />
      )}
    </div>
  );
}
