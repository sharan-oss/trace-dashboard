"use client";

import { Filter, LayoutDashboard, Megaphone, Users, UserCog } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { PendingLink, useDestination } from "@/components/navigation/pending-navigation";
import { isNavItemActive } from "@/lib/navigation/destination";
import { withProductsParam } from "@/lib/product-filter";
import { cn } from "@/lib/utils";

// The four dashboard pages share the product filter, so their links carry
// ?products= from the current URL; the admin Users page has no such filter.
const ITEMS = [
  { href: "/", label: "Overview", icon: LayoutDashboard },
  { href: "/ads", label: "Ads", icon: Megaphone },
  { href: "/customers", label: "Customers", icon: Users },
  { href: "/funnel", label: "Funnel", icon: Filter },
] as const;

// Client users have no rows visible in app_users, so the page would be an
// empty table for them — it is hidden rather than shown empty.
const ADMIN_ITEMS = [
  { href: "/settings/users", label: "Users", icon: UserCog },
] as const;

export function SidebarNav({ isAdmin }: { isAdmin: boolean }) {
  // The destination, not the rendered path: the highlight moves on click.
  const { pathname } = useDestination();
  const search = useSearchParams().toString();
  const items = [
    ...ITEMS.map((item) => ({ ...item, linkHref: withProductsParam(item.href, search) })),
    ...(isAdmin ? ADMIN_ITEMS.map((item) => ({ ...item, linkHref: item.href })) : []),
  ];

  return (
    <nav className="flex flex-row gap-1 overflow-x-auto sm:flex-col">
      {items.map(({ href, linkHref, label, icon: Icon }) => {
        const active = isNavItemActive(href, pathname);
        return (
          <PendingLink
            key={href}
            href={linkHref}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex shrink-0 items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
              active
                ? "bg-sidebar-accent text-sidebar-accent-foreground"
                : "text-slate-300 hover:bg-white/5 hover:text-white",
            )}
          >
            <Icon size={15} className="shrink-0" />
            {label}
          </PendingLink>
        );
      })}
    </nav>
  );
}
