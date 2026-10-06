import { CardSkeleton, PageSkeleton, TableCardSkeleton } from "@/components/page-skeleton";

/** Funnel's loading frame: stage card, wasted-clicks strip, sales by hour, lens table. */
export default function FunnelLoading() {
  return (
    <PageSkeleton title="Funnel">
      <CardSkeleton className="h-56" />
      <CardSkeleton className="h-16" />
      <CardSkeleton className="h-96" />
      <TableCardSkeleton />
    </PageSkeleton>
  );
}
