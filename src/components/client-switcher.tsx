"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useOptimistic } from "react";
import { usePendingRouter, useRunPending } from "@/components/navigation/pending-navigation";
import { Check, ChevronsUpDown } from "lucide-react";
import { selectClient } from "@/app/(dashboard)/actions";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { withoutProductsParam } from "@/lib/product-filter";
import type { ClientRow } from "@/lib/queries/overview";
import { cn } from "@/lib/utils";

/**
 * The sidebar's client dropdown — Meta ad-account-picker style: overline
 * label, name over a mono id subtitle, check on the active row. Selecting
 * writes the cookie via a server action; every page re-resolves it against
 * the caller's RLS-visible list.
 *
 * Selecting also drops `?products=`: product slugs are unique only within one
 * client, so a filter must never carry into another client's numbers.
 */
export function ClientSwitcher({
  clients,
  selectedId,
}: {
  clients: ClientRow[];
  selectedId: string | null;
}) {
  const runPending = useRunPending();
  const router = usePendingRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // The picked client shows at once; the page dims until its data arrives.
  const [shownId, setShownId] = useOptimistic(selectedId);
  const selected = clients.find((c) => c.id === shownId) ?? null;

  return (
    <div className="flex flex-col gap-1.5">
      <p className="px-1 text-xs font-semibold tracking-wider text-slate-400 uppercase">
        Client
      </p>
      <DropdownMenu>
        <DropdownMenuTrigger
          className={cn(
            "flex w-full items-center justify-between gap-2 rounded-lg border border-sidebar-border bg-white/5 px-3 py-2 text-left text-sm font-medium text-white transition-colors hover:bg-white/8 focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/50 focus:outline-none",
          )}
          disabled={clients.length === 0}
        >
          <span className="truncate">{selected?.name ?? "No clients"}</span>
          <ChevronsUpDown size={14} className="shrink-0 text-slate-500" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64">
          {clients.map((c) => (
            <DropdownMenuItem
              key={c.id}
              onClick={() =>
                runPending(async () => {
                  setShownId(c.id);
                  // Drop the filter BEFORE the cookie changes. Next's router
                  // queue runs actions in order (navigations go first, a server
                  // action waits behind them), so this replace — still on the
                  // old client's cookie — commits first, and selectClient's
                  // revalidated render is then for the URL without ?products=.
                  // The other order would render the new client under the old
                  // filter until a second navigation landed.
                  const next = withoutProductsParam(searchParams.toString());
                  if (next != null) {
                    router.replace(next === "" ? pathname : `${pathname}?${next}`, {
                      scroll: false,
                    });
                  }
                  await selectClient(c.id);
                })
              }
            >
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-sm text-slate-300">
                  {c.name}
                </span>
                <span className="truncate font-mono text-xs text-slate-500">
                  {c.id}
                </span>
              </span>
              {c.id === shownId && (
                <Check
                  size={15}
                  className="ml-auto shrink-0 text-accent-foreground"
                />
              )}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
