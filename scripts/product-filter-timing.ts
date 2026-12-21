/**
 * Product-filter timing gate — read-only.
 *
 * Times the 14 filter-bearing RPCs for two clients at 30 days and all-time so
 * the product-filter migration can be proven not to slow the dashboard down.
 * Run once BEFORE the migration (unfiltered) and again AFTER (unfiltered, then
 * --filtered).
 *
 * Run: ./node_modules/.bin/tsx --env-file=.env.local scripts/product-filter-timing.ts [--filtered]
 *
 * Calls the RPCs directly (not via src/lib/queries) because the baseline runs
 * before the functions accept p_product_ids: without --filtered no
 * p_product_ids key is ever sent. Only .select reads and .rpc calls; calls are
 * sequential (small instance, 8 s statement timeout). Stdout is one header
 * line plus a markdown table; progress goes to stderr.
 */
import { adminClient } from "../tests/helpers/supabase";

const CLIENT_NAMES = ["Astro Arun Pandit", "Occultyogis Vastu"] as const;
const RUNS = 3;

type Args = Record<string, unknown>;

const RANGE5: Args = { p_from: null, p_to: null, p_l2_from: null, p_l2_to: null };
const RANGE3: Args = { p_from: null, p_to: null };

/** IST calendar day, YYYY-MM-DD. */
const todayIst = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

/** Function name → its arguments other than p_client_id and p_days. */
const FUNCTIONS: Array<[string, Args]> = [
  ["overview_kpis", RANGE5],
  ["overview_revenue_daily", RANGE5],
  ["overview_top_ads", RANGE5],
  ["ads_breakdown", RANGE5],
  ["overview_day_payments", { ...RANGE5, p_day: todayIst, p_limit: 500 }],
  ["ads_summary", RANGE3],
  ["overview_spend_daily", RANGE3],
  ["sales_by_hour", RANGE3],
  ["customers_kpis", {}],
  ["customers_by_ad", {}],
  ["customers_ladder", {}],
  ["funnel_overview", {}],
  ["customers_top", { p_limit: 8 }],
  ["funnel_breakdown", { p_dimension: "campaign", p_campaign: null }],
];

const WINDOWS: Array<[string, number | null]> = [
  ["30d", 30],
  ["all-time", null],
];

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

async function main() {
  const withFiltered = process.argv.includes("--filtered");
  const supabase = await adminClient();

  const clients: Array<{ id: string; name: string; productId: string | null }> = [];
  for (const name of CLIENT_NAMES) {
    const { data, error } = await supabase.from("clients").select("id, name").eq("name", name);
    if (error) throw new Error(`clients lookup failed for "${name}": ${error.message}`);
    if (!data || data.length !== 1) {
      throw new Error(`Expected exactly one client named "${name}", found ${data?.length ?? 0}`);
    }
    let productId: string | null = null;
    if (withFiltered) {
      const { data: products, error: pErr } = await supabase
        .from("products")
        .select("id")
        .eq("client_id", data[0].id)
        .order("created_at", { ascending: true })
        .limit(1);
      if (pErr) throw new Error(`products lookup failed for "${name}": ${pErr.message}`);
      if (!products?.length) throw new Error(`Client "${name}" has no products`);
      productId = products[0].id as string;
    }
    clients.push({ id: data[0].id as string, name, productId });
  }

  const rows: string[] = [];
  const modes: Array<"unfiltered" | "filtered"> = withFiltered
    ? ["unfiltered", "filtered"]
    : ["unfiltered"];

  for (const client of clients) {
    for (const [windowLabel, days] of WINDOWS) {
      for (const [fn, extra] of FUNCTIONS) {
        for (const mode of modes) {
          const args: Args = { p_client_id: client.id, p_days: days, ...extra };
          if (mode === "filtered") args.p_product_ids = [client.productId];
          const times: number[] = [];
          let failure: string | null = null;
          for (let i = 0; i < RUNS; i++) {
            const t0 = performance.now();
            const { error } = await supabase.rpc(fn, args);
            const ms = performance.now() - t0;
            if (error) {
              failure = error.message;
              break;
            }
            times.push(ms);
          }
          process.stderr.write(`${client.name} ${windowLabel} ${fn} ${mode}: ${failure ? "error" : "ok"}\n`);
          const result = failure
            ? cell(`ERROR: ${failure}`)
            : String(Math.round(median(times)));
          rows.push(
            `| ${client.name} | ${windowLabel} | ${fn} | ${mode} | ${result} | ${failure ? 0 : times.length} |`,
          );
        }
      }
    }
  }

  console.log(
    `Run at ${new Date().toISOString()} — unfiltered: yes, filtered: ${withFiltered ? "yes" : "no"}`,
  );
  console.log("");
  console.log("| client | window | function | mode | median ms | runs |");
  console.log("|---|---|---|---|---|---|");
  for (const r of rows) console.log(r);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
