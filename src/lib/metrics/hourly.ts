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

/**
 * A rate-axis tick: "5%", "0.45%". Uses the fewest decimals (max 2) that
 * show the tick exactly, so a low-converting axis never reads "0% 0% 1%".
 */
export function formatRateTick(ratio: number): string {
  const pct = Math.round(ratio * 100 * 1e6) / 1e6;
  for (let digits = 0; digits < 2; digits++) {
    if (Number(pct.toFixed(digits)) === pct) return `${pct.toFixed(digits)}%`;
  }
  return `${pct.toFixed(2)}%`;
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
