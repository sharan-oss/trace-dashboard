import { cookies } from "next/headers";
import { PendingLink } from "@/components/navigation/pending-navigation";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  IndianRupee,
  Megaphone,
  MousePointerClick,
  Percent,
  Target,
  TrendingUp,
} from "lucide-react";
import { AdCards } from "@/components/ads/ad-cards";
import type { AdCardData } from "@/components/ads/ad-card";
import { AdsTabs, type AdsTab } from "@/components/ads/ads-tabs";
import { CampaignsTable } from "@/components/ads/campaigns-table";
import { SyncNowButton } from "@/components/ads/sync-now-button";
import { SyncStatusNote } from "@/components/ads/sync-status-note";
import { DateRangePicker } from "@/components/date-range-picker";
import { ProductFilter } from "@/components/product-filter";
import { KpiTile } from "@/components/overview/kpi-tile";
import { BentoGrid } from "@/components/ui/bento-grid";
import { CLIENT_COOKIE, resolveSelectedClient } from "@/lib/client-selection";
import { signCreativePaths } from "@/lib/creatives";
import { withAdsManagerLinks } from "@/lib/meta/ads-manager";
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
  ROAS_LABEL,
  conversionRate,
  cpa,
  roas,
} from "@/lib/metrics/definitions";
import {
  getAdAccountsSyncStatus,
  getAdsBreakdown,
  getAdsDimension,
  getAdsSummary,
  type AdsBreakdownRow,
  type AdDimensionRow,
} from "@/lib/queries/ads";
import {
  getClients,
  getOverviewKpis,
  getProducts,
  hasExternalPayments,
} from "@/lib/queries/overview";
import {
  hasFilteredActivity,
  noTiedSpendCaption,
  parseProductFilter,
  unassignedNote,
  withProductFilter,
  type ProductSearchParams,
} from "@/lib/product-filter";
import {
  parseRangeState,
  serializeRangeState,
  type RangeSearchParams,
} from "@/lib/range";
import { createServerClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Signed URLs for every dimension thumbnail, keyed by meta_ad_id. The signing
 * itself lives in lib/creatives.ts, shared with the Customers section's ad
 * previews.
 */
async function signThumbnails(
  supabase: SupabaseClient,
  dimension: AdDimensionRow[],
): Promise<Map<string, string>> {
  const withPath = dimension.filter((d) => d.creative_thumbnail_path != null);
  const signed = await signCreativePaths(
    supabase,
    withPath.map((d) => d.creative_thumbnail_path as string),
  );
  const out = new Map<string, string>();
  for (const d of withPath) {
    const url = signed.get(d.creative_thumbnail_path as string);
    if (url != null) out.set(d.meta_ad_id, url);
  }
  return out;
}

/**
 * One card per ad: the dimension provides identity (every ad, including
 * paused/zero-activity ones), the breakdown provides in-range numbers. A
 * breakdown ad the dimension somehow lacks still gets a card — data is never
 * silently dropped. The Ads Manager link is added afterwards by
 * withAdsManagerLinks, once the accounts are known.
 */
type UnlinkedCard = Omit<AdCardData, "adsManagerUrl">;

/**
 * `filtered`: a product filter is on. The dimension lists every ad the client
 * has, across all products, so ads the filtered breakdown gives no spend,
 * sessions or sale are dropped — otherwise the other funnel's ads would show
 * as rows of zeros. Unfiltered output is unchanged.
 */
function mergeCards(
  dimension: AdDimensionRow[],
  breakdown: AdsBreakdownRow[],
  thumbnails: Map<string, string>,
  filtered: boolean,
): UnlinkedCard[] {
  const adRows = breakdown.filter(
    (r) => r.tier === "ad" && r.ad_key != null && (!filtered || hasFilteredActivity(r)),
  );
  const byKey = new Map(adRows.map((r) => [r.ad_key as string, r]));
  const shown = filtered ? dimension.filter((d) => byKey.has(d.meta_ad_id)) : dimension;
  const cards: UnlinkedCard[] = shown.map((d) => {
    const b = byKey.get(d.meta_ad_id);
    return {
      adKey: d.meta_ad_id,
      adName: d.ad_name ?? b?.ad_name ?? null,
      adsetKey: d.meta_adset_id ?? b?.adset_key ?? null,
      adsetName: d.adset_name ?? b?.adset_name ?? null,
      campaignKey: d.meta_campaign_id ?? b?.campaign_key ?? null,
      campaignName: d.campaign_name ?? b?.campaign_name ?? null,
      status: d.status,
      thumbnailUrl: thumbnails.get(d.meta_ad_id) ?? null,
      spendPaise: b?.spend_paise ?? 0,
      impressions: b?.impressions ?? 0,
      clicks: b?.clicks ?? 0,
      l1RevenuePaise: b?.l1_revenue_paise ?? 0,
      l1PaidCount: b?.l1_paid_count ?? 0,
      l2RevenuePaise: b?.l2_revenue_paise ?? 0,
      l2Count: b?.l2_count ?? 0,
      nameMatched: b?.name_matched ?? false,
      hasTest: b?.has_test ?? false,
      hasActivity: b != null,
      adAccountId: d.ad_account_id,
    };
  });
  const dimKeys = new Set(dimension.map((d) => d.meta_ad_id));
  for (const b of adRows) {
    if (dimKeys.has(b.ad_key as string)) continue;
    cards.push({
      adKey: b.ad_key as string,
      adName: b.ad_name,
      adsetKey: b.adset_key,
      adsetName: b.adset_name,
      campaignKey: b.campaign_key,
      campaignName: b.campaign_name,
      status: "unknown",
      thumbnailUrl: null,
      spendPaise: b.spend_paise,
      impressions: b.impressions,
      clicks: b.clicks,
      l1RevenuePaise: b.l1_revenue_paise,
      l1PaidCount: b.l1_paid_count,
      l2RevenuePaise: b.l2_revenue_paise,
      l2Count: b.l2_count,
      nameMatched: b.name_matched,
      hasTest: b.has_test,
      hasActivity: true,
      // No dimension row, so no owning account. The resolver decides whether
      // that is answerable; it must not be guessed here.
      adAccountId: null,
    });
  }
  return cards;
}

export default async function AdsPage({
  searchParams,
}: {
  searchParams: Promise<
    RangeSearchParams & ProductSearchParams & {
      tab?: string | string[];
      campaign?: string | string[];
    }
  >;
}) {
  const params = await searchParams;
  const state = parseRangeState(params);
  const l2WindowLabel =
    state.l2 == null ? null : formatDayRange(state.l2.from, state.l2.to);
  const tab: AdsTab = first(params.tab) === "ads" ? "ads" : "campaigns";
  const campaignParam = first(params.campaign) || null;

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
        <h1 className="text-2xl font-bold text-white">Ads</h1>
        <div className="rounded-2xl border border-border bg-card p-10 text-center backdrop-blur-md">
          <Megaphone size={24} className="mx-auto mb-3 text-slate-600" />
          <p className="text-sm text-slate-400">
            No clients are visible to this identity.
          </p>
        </div>
      </div>
    );
  }

  const [accounts, products] = await Promise.all([
    getAdAccountsSyncStatus(supabase, selected.id),
    getProducts(supabase, selected.id),
  ]);
  const filter = parseProductFilter(params.products, products);
  // Links built from scratch below would otherwise drop the window and the
  // product filter entirely. Always non-empty: the range key is always set.
  const rangeQuery = withProductFilter(`?${serializeRangeState(state)}`, filter).slice(1);

  // Empty state: no Meta ad account mapped for this client. Mapping is an
  // admin action via the sync API for now; self-serve Connect arrives after
  // Phase 2 login.
  if (accounts.length === 0) {
    return (
      <div className="flex flex-col gap-6 p-6 sm:p-8">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-white">Ads</h1>
            <p className="mt-0.5 text-sm text-slate-400">{selected.name}</p>
          </div>
        </header>
        <div className="rounded-2xl border border-border bg-card p-10 text-center backdrop-blur-md">
          <Megaphone size={24} className="mx-auto mb-3 text-slate-600" />
          <p className="text-sm text-slate-400">
            No Meta ad account is connected for {selected.name} yet.
          </p>
          <p className="mx-auto mt-2 max-w-md text-xs text-slate-500">
            Accounts are mapped by the admin through the sync API. A
            self-serve Connect flow ships with client login (Phase 2).
          </p>
        </div>
      </div>
    );
  }

  const [summary, breakdown, hasL2] = await Promise.all([
    getAdsSummary(supabase, selected.id, state, filter.ids),
    getAdsBreakdown(supabase, selected.id, state, filter.ids),
    hasExternalPayments(supabase, selected.id),
  ]);

  let view: React.ReactNode;
  if (tab === "campaigns") {
    const kpis = await getOverviewKpis(supabase, selected.id, state, filter.ids);
    const totalRevenue = kpis.l1_revenue_paise + kpis.l2_revenue_paise;
    const roasValue = roas(totalRevenue, summary.spend_paise);
    const noSpendCaption = noTiedSpendCaption(summary.spend_paise, filter);
    const cpaValue =
      noSpendCaption != null ? null : cpa(summary.spend_paise, kpis.l1_paid_count);
    const conv = conversionRate(kpis.l1_paid_count, kpis.sessions_count);
    view = (
      <>
        <BentoGrid className="auto-rows-[minmax(120px,auto)]">
          <KpiTile
            label={META_SPEND_LABEL}
            value={formatINR(summary.spend_paise)}
            caption="Reported by Meta — never includes other channels"
            note={unassignedNote("spend", summary.spend_unassigned_paise, filter)}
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
                ? "Credited to the acquiring ad"
                : `Paid ${l2WindowLabel} · credited to the acquiring ad`
            }
            note={unassignedNote("L2", kpis.l2_unassigned_paise, filter)}
            icon={TrendingUp}
            hero
          />
          <KpiTile
            label={ROAS_LABEL}
            value={roasValue == null ? "n/a" : `${roasValue.toFixed(2)}×`}
            caption={
              roasValue == null
                ? "No Meta spend in range"
                : l2WindowLabel == null
                  ? "Full customer value ÷ Meta spend"
                  : `L1 in range + L2 from ${l2WindowLabel} ÷ Meta spend`
            }
            icon={Target}
          />
          <KpiTile
            label={CPA_LABEL}
            value={cpaValue == null ? "n/a" : formatINR(Math.round(cpaValue))}
            caption={
              noSpendCaption ??
              (cpaValue == null ? "No L1 buyers in range" : "Meta spend per new L1 buyer")
            }
            icon={Percent}
          />
          <KpiTile
            label={CONVERSION_RATE_LABEL}
            value={formatPercent(conv)}
            caption="Sessions → paid"
            icon={MousePointerClick}
          />
        </BentoGrid>
        <CampaignsTable
          rows={breakdown}
          rangeQuery={rangeQuery}
          l2WindowLabel={l2WindowLabel}
          filtered={filter.ids != null}
          spendUntrackedPaise={summary.spend_untracked_paise}
          unattributedL1RevenuePaise={summary.unattributed_l1_revenue_paise}
          unattributedL1Count={summary.unattributed_l1_count}
        />
      </>
    );
  } else {
    const dimension = await getAdsDimension(supabase, selected.id);
    const thumbnails = await signThumbnails(supabase, dimension);
    // Links resolve here, on the server: AdCards is a client component and a
    // resolver function cannot cross that boundary (see withAdsManagerLinks).
    const cards = withAdsManagerLinks(
      mergeCards(dimension, breakdown, thumbnails, filter.ids != null),
      accounts,
    );
    const campaignNames = new Map<string, string>();
    for (const c of cards) {
      if (c.campaignKey != null && !campaignNames.has(c.campaignKey)) {
        campaignNames.set(c.campaignKey, c.campaignName ?? c.campaignKey);
      }
    }
    // Unattributed rows never appear as cards: their revenue has no ad to
    // claim it, so the banner inside AdCards carries it instead. L2's share
    // comes off the ad-tier null-key bucket — the exact complement of the
    // rows carded above, so strip + banner always total the L2 KPI.
    const unattributedL2 = breakdown
      .filter((r) => r.tier === "ad" && r.ad_key == null)
      .reduce(
        (t, r) => ({ paise: t.paise + r.l2_revenue_paise, count: t.count + r.l2_count }),
        { paise: 0, count: 0 },
      );
    const campaigns = [...campaignNames.entries()]
      .map(([key, name]) => ({ key, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    view = (
      <AdCards
        ads={cards}
        campaigns={campaigns}
        activeCampaign={campaignParam}
        filtered={filter.ids != null}
        spendUntrackedPaise={summary.spend_untracked_paise}
        unattributedL1RevenuePaise={summary.unattributed_l1_revenue_paise}
        unattributedL1Count={summary.unattributed_l1_count}
        unattributedL2RevenuePaise={unattributedL2.paise}
        unattributedL2Count={unattributedL2.count}
        l2WindowLabel={l2WindowLabel}
        spendNote={unassignedNote("spend", summary.spend_unassigned_paise, filter)}
      />
    );
  }

  return (
    <div className="flex flex-col gap-6 p-6 sm:p-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Ads</h1>
          <p className="mt-0.5 text-sm text-slate-400">{selected.name}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ProductFilter products={products} selectedSlugs={filter.slugs} />
          <DateRangePicker state={state} showCustom showL2Toggle={hasL2} />
        </div>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
          <SyncStatusNote accounts={accounts} />
          <PendingLink
            href="/ads/sync-log"
            className="text-xs text-slate-500 underline decoration-white/15 underline-offset-2 transition-colors hover:text-slate-300"
          >
            Sync log
          </PendingLink>
        </div>
        <SyncNowButton
          accounts={accounts.map((a) => ({
            meta_ad_account_id: a.meta_ad_account_id,
            name: a.name,
          }))}
          anyRunning={accounts.some((a) => a.running_now)}
        />
      </div>

      <AdsTabs active={tab} rangeQuery={rangeQuery} />

      {view}
    </div>
  );
}
