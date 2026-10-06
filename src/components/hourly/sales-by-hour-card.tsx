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
  formatRateTick,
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
          // Band slots on BOTH panels: a ComposedChart holding only a Line
          // otherwise spreads its points edge to edge, and they drift off the
          // bar centres above (~21px at the ends, measured 2026-10-06).
          scale="band"
          hide={!showXAxis}
          interval={2}
          tickLine={false}
          axisLine={false}
          tickMargin={8}
          tickFormatter={hourTickLabel}
        />
        <YAxis
          width={Y_AXIS_WIDTH}
          // An all-zero series (visits but no sales) otherwise gets Recharts'
          // arbitrary empty-domain ticks — "3" sales, "200%" — which read as
          // data. Fall back to the smallest honest top instead.
          // Real data keeps "auto" so Recharts still rounds the top tick.
          domain={
            data.some((p) => (series === "sales" ? p.sales : (p.rate ?? 0)) > 0)
              ? [0, "auto"]
              : [0, series === "sales" ? 1 : 0.1]
          }
          tickLine={false}
          axisLine={false}
          tickCount={series === "sales" ? 4 : 3}
          allowDecimals={series === "rate"}
          tickFormatter={(v: number) =>
            series === "sales" ? formatCount(v) : formatRateTick(v)
          }
        />
        <ChartTooltip
          cursor={<HourCursor />}
          content={showTooltip ? <HourTooltip /> : () => null}
          // Recharts drops null-valued entries by default, and on Funnel the
          // tooltip panel's only values are rates, which are null in a 0-visit
          // hour — the box would vanish while the sales bar below still shows.
          filterNull={false}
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
        <span className="size-2.5 rounded-xs bg-chart-1" />
        Sales
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-0.5 w-3.5 rounded-full bg-foreground" />
        {CONVERSION_RATE_LABEL}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="size-2.5 rounded-xs bg-chart-1 opacity-30" />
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
