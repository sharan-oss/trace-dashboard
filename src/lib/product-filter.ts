/**
 * Product-filter state for the dashboard.
 *
 * The selection travels as `?products=slug1,slug2`. `ids: null` means the
 * filter is off, which is what every RPC receives as "no filter" — so the
 * unfiltered path stays today's SQL. A client with fewer than two products
 * never has a filter, and selecting every product is the same as none.
 */

import { formatINR } from "@/lib/format";

export type ProductOption = { id: string; slug: string; name: string };
export type ProductFilter = { ids: string[] | null; slugs: string[] };

export const PRODUCTS_PARAM = "products";

/** The page `searchParams` key the filter reads. */
export type ProductSearchParams = { products?: string | string[] };

const OFF: ProductFilter = { ids: null, slugs: [] };

/** Selected products in catalogue order; null when the filter should be off. */
function select(
  slugs: Iterable<string>,
  products: ProductOption[],
): ProductOption[] | null {
  if (products.length < 2) return null;
  const wanted = new Set(slugs);
  const picked = products.filter((p) => wanted.has(p.slug));
  return picked.length === 0 || picked.length === products.length
    ? null
    : picked;
}

export function parseProductFilter(
  param: string | string[] | undefined,
  products: ProductOption[],
): ProductFilter {
  const first = Array.isArray(param) ? param[0] : param;
  if (!first) return OFF;
  const picked = select(first.split(","), products);
  return picked
    ? { ids: picked.map((p) => p.id), slugs: picked.map((p) => p.slug) }
    : OFF;
}

/** Param value for the URL, or null when the param should be removed. */
export function serializeProductFilter(
  slugs: string[],
  products: ProductOption[],
): string | null {
  const picked = select(slugs, products);
  return picked ? picked.map((p) => p.slug).join(",") : null;
}

export function productFilterLabel(
  filter: ProductFilter,
  products: ProductOption[],
): string {
  if (filter.ids === null) return "All products";
  if (filter.ids.length === 1) {
    const match = products.find((p) => p.id === filter.ids![0]);
    if (match) return match.name;
  }
  return `${filter.ids.length} products`;
}

/** Carry only the `products` param from `currentSearch` (no leading `?`) onto `href`. */
export function withProductsParam(href: string, currentSearch: string): string {
  const value = new URLSearchParams(currentSearch).get(PRODUCTS_PARAM);
  if (!value) return href;
  const encoded = encodeURIComponent(value).replace(/%2C/gi, ",");
  return `${href}${href.includes("?") ? "&" : "?"}${PRODUCTS_PARAM}=${encoded}`;
}

/**
 * Carry an applied filter onto an href a server page builds from scratch
 * (tab strips, drill links) — the server twin of withProductsParam, which
 * reads the filter off the current URL instead. Unchanged when the filter is off.
 */
export function withProductFilter(href: string, filter: ProductFilter): string {
  if (filter.slugs.length === 0) return href;
  const search = new URLSearchParams([[PRODUCTS_PARAM, filter.slugs.join(",")]]);
  return withProductsParam(href, search.toString());
}

/** The People tab's pagination param; a new product selection restarts it. */
export const PEOPLE_PAGE_PARAM = "page";

/**
 * The query string (no leading `?`) to navigate to when the dropdown's Apply
 * is pressed, or null when the selection did not change and there is nowhere
 * to go. Rewrites only `products` and drops the People tab's page — a narrower
 * cohort can make the current page empty. Every other param is carried through.
 */
export function applyProductSelection(
  currentSearch: string,
  slugs: string[],
  products: ProductOption[],
): string | null {
  const params = new URLSearchParams(currentSearch);
  const current = parseProductFilter(params.get(PRODUCTS_PARAM) ?? undefined, products);
  const next = serializeProductFilter(slugs, products);
  if ((next ?? "") === current.slugs.join(",")) return null;
  if (next == null) params.delete(PRODUCTS_PARAM);
  else params.set(PRODUCTS_PARAM, next);
  params.delete(PEOPLE_PAGE_PARAM);
  return params.toString();
}

/** The figures an ad card shows under a filter. */
export type CardActivity = {
  spend_paise: number;
  sessions_count: number;
  l1_paid_count: number;
  l1_revenue_paise: number;
  l2_count: number;
  l2_revenue_paise: number;
};

/**
 * Under a product filter an ad card is kept only if the filtered result gives
 * it spend, sessions or a sale — otherwise the other funnel's ads would show as
 * rows of zeros. `undefined` (the ad is absent from the filtered breakdown)
 * counts as empty.
 */
export function hasFilteredActivity(row: CardActivity | undefined): boolean {
  if (row == null) return false;
  return (
    row.spend_paise > 0 ||
    row.sessions_count > 0 ||
    row.l1_paid_count > 0 ||
    row.l1_revenue_paise > 0 ||
    row.l2_count > 0 ||
    row.l2_revenue_paise > 0
  );
}

/**
 * The quiet note under a spend or L2 figure when a filter left money out
 * because no product could claim it. Null — render nothing — when the filter
 * is off or less than ₹1 was left out (formatINR shows whole rupees, so a few
 * paise would otherwise read "₹0 … left out").
 */
export function unassignedNote(
  what: "spend" | "L2",
  paise: number,
  filter: ProductFilter,
): string | null {
  if (filter.ids == null || !(Math.round(paise / 100) >= 1)) return null;
  return `${formatINR(paise)} of ${what} isn't tied to a product and is left out.`;
}

/**
 * The current query string (no leading `?`) with `products` removed, or null
 * when there is no `products` param to remove. Used on a client switch: product
 * slugs are unique only within one client, so a filter must never follow the
 * user into another client's data.
 */
export function withoutProductsParam(currentSearch: string): string | null {
  const params = new URLSearchParams(currentSearch);
  if (!params.has(PRODUCTS_PARAM)) return null;
  params.delete(PRODUCTS_PARAM);
  return params.toString();
}
