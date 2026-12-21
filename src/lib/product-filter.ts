/**
 * Product-filter state for the dashboard.
 *
 * The selection travels as `?products=slug1,slug2`. `ids: null` means the
 * filter is off, which is what every RPC receives as "no filter" — so the
 * unfiltered path stays today's SQL. A client with fewer than two products
 * never has a filter, and selecting every product is the same as none.
 */

export type ProductOption = { id: string; slug: string; name: string };
export type ProductFilter = { ids: string[] | null; slugs: string[] };

export const PRODUCTS_PARAM = "products";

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
