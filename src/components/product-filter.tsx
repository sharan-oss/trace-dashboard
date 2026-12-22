"use client";

import { ChevronDown, Package } from "lucide-react";
import { usePathname, useSearchParams } from "next/navigation";
import { useState } from "react";
import { useDestination, usePendingRouter } from "@/components/navigation/pending-navigation";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  PRODUCTS_PARAM,
  applyProductSelection,
  parseProductFilter,
  productFilterLabel,
  type ProductOption,
} from "@/lib/product-filter";
import { cn } from "@/lib/utils";

/**
 * The L1 product filter: which of the client's products every number on the
 * page is scoped to. Sits left of the date picker on Overview, Ads, Customers
 * and Funnel; the selection lives in `?products=` so it is shareable and the
 * sidebar carries it between pages.
 *
 * Ticks are local while the menu is open — nothing reloads until Apply, so
 * picking three products costs one page load, not three. Ticking never closes
 * the menu; clicking outside closes it and discards the ticks. No ticks means
 * no filter, which is what Clear sets up.
 *
 * Renders nothing for a client with fewer than two products: there is nothing
 * to choose between.
 */
export function ProductFilter({
  products,
  selectedSlugs,
}: {
  products: ProductOption[];
  /** The applied selection, as the page parsed it (empty = all products). */
  selectedSlugs: string[];
}) {
  const router = usePendingRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const destination = useDestination();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string[]>(selectedSlugs);

  if (products.length < 2) return null;

  // While a change to this page is in flight, show the selection being loaded
  // rather than the one on screen — the button moves on Apply, not on arrival.
  const shown =
    destination.pending && destination.pathname === pathname
      ? parseProductFilter(destination.searchParams.get(PRODUCTS_PARAM) ?? undefined, products)
      : parseProductFilter(selectedSlugs.join(","), products);
  const active = shown.ids != null;

  function onOpenChange(next: boolean) {
    // Every opening starts from what the button says; ticks left behind by a
    // dismissed menu are thrown away here.
    if (next) setDraft(shown.slugs);
    setOpen(next);
  }

  function toggle(slug: string, checked: boolean) {
    setDraft((d) => (checked ? [...d.filter((s) => s !== slug), slug] : d.filter((s) => s !== slug)));
  }

  function apply() {
    setOpen(false);
    // Build on what is being loaded, not what is on screen, so a date picked a
    // moment ago survives. With nothing pending this is the current URL.
    const base =
      destination.pathname === pathname
        ? destination.searchParams
        : searchParams;
    const next = applyProductSelection(base.toString(), draft, products);
    if (next == null) return;
    router.replace(next === "" ? pathname : `${pathname}?${next}`, { scroll: false });
  }

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        aria-label={`Products: ${productFilterLabel(shown, products)}`}
        className={cn(
          "inline-flex max-w-64 items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:border-indigo-500",
          active
            ? "border-indigo-400/25 bg-indigo-400/10 text-indigo-200 hover:text-white"
            : "border-border bg-white/5 text-slate-400 hover:text-white",
        )}
      >
        <Package size={14} aria-hidden className="shrink-0" />
        <span className="truncate">{productFilterLabel(shown, products)}</span>
        <ChevronDown size={14} aria-hidden className="shrink-0 opacity-70" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={8} className="w-auto min-w-64 max-w-80">
        {products.map((p) => (
          <DropdownMenuCheckboxItem
            key={p.id}
            checked={draft.includes(p.slug)}
            onCheckedChange={(checked) => toggle(p.slug, checked)}
            className="text-slate-200"
          >
            <span className="truncate">{p.name}</span>
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <div className="flex items-center justify-between gap-2 px-0.5 pt-0.5">
          <DropdownMenuItem
            closeOnClick={false}
            disabled={draft.length === 0}
            onClick={() => setDraft([])}
            className="px-2.5 py-1.5 text-xs font-medium text-slate-400 focus:bg-white/5 focus:text-white"
          >
            Clear
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={apply}
            className="justify-center bg-indigo-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-400 focus:bg-indigo-400 focus:text-white"
          >
            Apply
          </DropdownMenuItem>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
