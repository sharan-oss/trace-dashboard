import type { SupabaseClient } from "@supabase/supabase-js";
import type { HourCounts } from "@/lib/metrics/hourly";
import { rangeRpcArgs, type RangeState } from "@/lib/range";

/**
 * Sales by hour read layer. All counting happens in Postgres
 * (sales_by_hour, migration 20261006090000); this only forwards the L1
 * window. The L2 window is deliberately not sent: the card is L1 only.
 * p_client_id is defense-in-depth; RLS is the guarantee. `productIds` is the
 * L1 product filter (null = all products).
 */
export async function getSalesByHour(
  supabase: SupabaseClient,
  clientId: string,
  state: RangeState,
  productIds: string[] | null = null,
): Promise<HourCounts[]> {
  const { data, error } = await supabase.rpc("sales_by_hour", {
    p_client_id: clientId,
    ...rangeRpcArgs(state),
    p_product_ids: productIds,
  });
  if (error) throw new Error(`sales_by_hour failed: ${error.message}`);
  return (data ?? []) as HourCounts[];
}
