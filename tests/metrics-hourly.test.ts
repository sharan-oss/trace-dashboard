import { describe, expect, it } from "vitest";
import { formatPercent } from "@/lib/format";
import {
  MOSTLY_THIN_HOURS,
  THIN_HOUR_SALES,
  formatRateTick,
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

describe("formatRateTick", () => {
  it("keeps whole percents short", () => {
    expect(formatRateTick(0)).toBe("0%");
    expect(formatRateTick(0.05)).toBe("5%");
    expect(formatRateTick(0.1)).toBe("10%");
  });

  it("shows the decimals a low-converting axis needs — never duplicate or wrong labels", () => {
    // Catches: formatPercent(v, 0) labelling Recharts' nice ticks for a
    // max of 0.9% as "0% 0% 1%" (final review, 2026-10-06).
    expect([0, 0.0045, 0.009].map(formatRateTick)).toEqual(["0%", "0.45%", "0.9%"]);
    expect([0, 0.0075, 0.015].map(formatRateTick)).toEqual(["0%", "0.75%", "1.5%"]);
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
