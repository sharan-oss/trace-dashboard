import {
  CardSkeleton,
  KpiGridSkeleton,
  PageSkeleton,
  TableCardSkeleton,
} from "@/components/page-skeleton";

/** Overview's loading frame: KPI bento, revenue chart, sales by hour, top-ads table. */
export default function OverviewLoading() {
  return (
    <PageSkeleton title="Overview">
      <KpiGridSkeleton />
      <CardSkeleton className="h-80" />
      <CardSkeleton className="h-96" />
      <TableCardSkeleton rows={6} />
    </PageSkeleton>
  );
}
