import { LinkTabs } from "@/components/navigation/link-tabs";
import { withProductFilter, type ProductFilter } from "@/lib/product-filter";
import type { RangePreset } from "@/lib/range";

export type CustomersTab = "value" | "people";

/**
 * The Customers section's two sub-views. Value is the economics argument;
 * People is the individuals behind it. Links so tab state lives in the URL and
 * stays shareable — and switching tabs deliberately drops the People-only
 * params (search, sort, page, open customer), which mean nothing on the other
 * side. The product filter is the exception: it scopes both tabs alike.
 */
export function CustomersTabs({
  active,
  range,
  productFilter,
}: {
  active: CustomersTab;
  range: RangePreset;
  productFilter: ProductFilter;
}) {
  return (
    <LinkTabs
      label="Customers section views"
      active={active}
      basePath="/customers"
      param="tab"
      defaultKey="value"
      tabs={[
        { key: "value", label: "Value", href: withProductFilter(`/customers?tab=value&range=${range}`, productFilter) },
        { key: "people", label: "People", href: withProductFilter(`/customers?tab=people&range=${range}`, productFilter) },
      ]}
    />
  );
}
