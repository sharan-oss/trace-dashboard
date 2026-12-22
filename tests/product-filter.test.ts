import { describe, expect, it } from "vitest";
import {
  applyProductSelection,
  cpaUnderFilter,
  hasFilteredActivity,
  noTiedSpendCaption,
  parseProductFilter,
  productFilterLabel,
  serializeProductFilter,
  unassignedNote,
  withoutProductsParam,
  withProductFilter,
  withProductsParam,
  type ProductOption,
} from "@/lib/product-filter";

const P: ProductOption[] = [
  { id: "a", slug: "mnw-fb", name: "MNW FB" },
  { id: "b", slug: "mnw-ga", name: "MNW GA" },
  { id: "c", slug: "maw-fb", name: "MAW FB" },
];

describe("parseProductFilter", () => {
  it("is off when the param is absent", () => {
    expect(parseProductFilter(undefined, P)).toEqual({ ids: null, slugs: [] });
  });

  it("resolves slugs to ids", () => {
    expect(parseProductFilter("mnw-fb,mnw-ga", P)).toEqual({
      ids: ["a", "b"],
      slugs: ["mnw-fb", "mnw-ga"],
    });
  });

  it("drops unknown slugs; all-unknown or empty is off", () => {
    expect(parseProductFilter("mnw-fb,nope", P).ids).toEqual(["a"]);
    expect(parseProductFilter("nope", P).ids).toBeNull();
    expect(parseProductFilter("", P).ids).toBeNull();
  });

  it("dedupes and returns slugs in product order", () => {
    expect(parseProductFilter("mnw-fb,mnw-fb", P).ids).toEqual(["a"]);
    expect(parseProductFilter("maw-fb,mnw-fb", P).slugs).toEqual([
      "mnw-fb",
      "maw-fb",
    ]);
  });

  it("is off when every product is selected", () => {
    expect(parseProductFilter("mnw-fb,mnw-ga,maw-fb", P)).toEqual({
      ids: null,
      slugs: [],
    });
  });

  it("uses only the first element of an array param", () => {
    expect(parseProductFilter(["mnw-fb", "maw-fb"], P).ids).toEqual(["a"]);
  });

  it("never filters a client with fewer than two products", () => {
    expect(parseProductFilter("mnw-fb", [P[0]]).ids).toBeNull();
  });
});

describe("serializeProductFilter", () => {
  it("removes the param when empty or all", () => {
    expect(serializeProductFilter([], P)).toBeNull();
    expect(serializeProductFilter(["mnw-fb", "mnw-ga", "maw-fb"], P)).toBeNull();
  });

  it("writes slugs in product order", () => {
    expect(serializeProductFilter(["mnw-ga", "mnw-fb"], P)).toBe(
      "mnw-fb,mnw-ga",
    );
  });
});

describe("productFilterLabel", () => {
  it("labels off, one and many", () => {
    expect(productFilterLabel({ ids: null, slugs: [] }, P)).toBe("All products");
    expect(productFilterLabel({ ids: ["a"], slugs: ["mnw-fb"] }, P)).toBe(
      "MNW FB",
    );
    expect(
      productFilterLabel({ ids: ["a", "b"], slugs: ["mnw-fb", "mnw-ga"] }, P),
    ).toBe("2 products");
  });
});

describe("withProductsParam", () => {
  it("carries only the products key", () => {
    expect(withProductsParam("/ads", "range=7d&products=mnw-fb")).toBe(
      "/ads?products=mnw-fb",
    );
  });

  it("leaves href alone when there is no products param", () => {
    expect(withProductsParam("/ads", "range=7d")).toBe("/ads");
    expect(withProductsParam("/ads", "")).toBe("/ads");
  });

  it("appends to an existing query", () => {
    expect(withProductsParam("/ads?tab=ads", "products=mnw-fb")).toBe(
      "/ads?tab=ads&products=mnw-fb",
    );
  });
});

describe("withProductFilter", () => {
  const on = { ids: ["a", "b"], slugs: ["mnw-fb", "mnw-ga"] };

  it("leaves the href alone when the filter is off", () => {
    expect(withProductFilter("/ads?tab=ads", { ids: null, slugs: [] })).toBe("/ads?tab=ads");
  });

  it("appends to a bare path and to an existing query", () => {
    expect(withProductFilter("/ads", on)).toBe("/ads?products=mnw-fb,mnw-ga");
    expect(withProductFilter("/customers?tab=value&range=30d", on)).toBe(
      "/customers?tab=value&range=30d&products=mnw-fb,mnw-ga",
    );
  });

  it("encodes slugs that are not URL-safe", () => {
    expect(withProductFilter("/", { ids: ["x"], slugs: ["a&b"] })).toBe("/?products=a%26b");
  });
});

describe("applyProductSelection", () => {
  it("sets products and keeps every other param", () => {
    const next = applyProductSelection("tab=ads&range=7d&campaign=123", ["mnw-ga", "mnw-fb"], P);
    const params = new URLSearchParams(next!);
    expect(params.get("products")).toBe("mnw-fb,mnw-ga");
    expect(params.get("tab")).toBe("ads");
    expect(params.get("range")).toBe("7d");
  });

  it("drops the campaign drill, which belongs to the old selection, and nothing else", () => {
    const next = applyProductSelection(
      "tab=ads&campaign=123&lens=ad&range=custom&from=2026-12-01&to=2026-12-07",
      ["maw-fb"],
      P,
    );
    expect(next).toBe("tab=ads&lens=ad&range=custom&from=2026-12-01&to=2026-12-07&products=maw-fb");
  });

  it("removes the param when nothing or everything is ticked", () => {
    expect(applyProductSelection("range=7d&products=mnw-fb", [], P)).toBe("range=7d");
    expect(
      applyProductSelection("range=7d&products=mnw-fb", ["mnw-fb", "mnw-ga", "maw-fb"], P),
    ).toBe("range=7d");
  });

  it("resets the People tab's page when the selection changes", () => {
    const next = applyProductSelection("tab=people&page=3&q=ram", ["maw-fb"], P);
    const params = new URLSearchParams(next!);
    expect(params.has("page")).toBe(false);
    expect(params.get("q")).toBe("ram");
    expect(params.get("products")).toBe("maw-fb");
  });

  it("is null when the selection is unchanged, whatever the tick order", () => {
    expect(applyProductSelection("tab=people&page=3&products=mnw-ga,mnw-fb", ["mnw-fb", "mnw-ga"], P)).toBeNull();
    expect(applyProductSelection("range=7d", [], P)).toBeNull();
    // Selecting everything is the same as the filter being off.
    expect(applyProductSelection("range=7d", ["mnw-fb", "mnw-ga", "maw-fb"], P)).toBeNull();
  });
});

describe("hasFilteredActivity", () => {
  const zero = {
    spend_paise: 0,
    sessions_count: 0,
    l1_paid_count: 0,
    l1_revenue_paise: 0,
    l2_count: 0,
    l2_revenue_paise: 0,
  };

  it("is false for an absent row or an all-zero row", () => {
    expect(hasFilteredActivity(undefined)).toBe(false);
    expect(hasFilteredActivity(zero)).toBe(false);
  });

  it("is true when any one of spend, sessions, L1 or L2 is non-zero", () => {
    for (const key of Object.keys(zero) as (keyof typeof zero)[]) {
      expect(hasFilteredActivity({ ...zero, [key]: 1 })).toBe(true);
    }
  });
});

describe("unassignedNote", () => {
  const on = { ids: ["a"], slugs: ["mnw-fb"] };

  it("is null when the filter is off or nothing was left out", () => {
    expect(unassignedNote("spend", 123_400, { ids: null, slugs: [] })).toBeNull();
    expect(unassignedNote("spend", 0, on)).toBeNull();
  });

  it("is null below ₹1, which would render as ₹0", () => {
    expect(unassignedNote("spend", 49, on)).toBeNull();
    expect(unassignedNote("spend", 50, on)).toBe("₹1 of spend isn't tied to a product and is left out.");
  });

  it("uses the exact copy, money from paise", () => {
    expect(unassignedNote("spend", 1_234_500, on)).toBe(
      "₹12,345 of spend isn't tied to a product and is left out.",
    );
    expect(unassignedNote("L2", 99_900, on)).toBe(
      "₹999 of L2 isn't tied to a product and is left out.",
    );
  });
});

describe("withoutProductsParam", () => {
  it("removes products and keeps every other param", () => {
    const next = withoutProductsParam("tab=ads&products=mnw-fb,mnw-ga&range=custom&from=2026-12-01&to=2026-12-07");
    const params = new URLSearchParams(next!);
    expect(params.has("products")).toBe(false);
    expect(params.get("tab")).toBe("ads");
    expect(params.get("range")).toBe("custom");
    expect(params.get("from")).toBe("2026-12-01");
    expect(params.get("to")).toBe("2026-12-07");
  });

  it("is an empty query when products was the only param", () => {
    expect(withoutProductsParam("products=mnw-fb")).toBe("");
  });

  it("is null when there is nothing to remove", () => {
    expect(withoutProductsParam("tab=people&page=2")).toBeNull();
    expect(withoutProductsParam("")).toBeNull();
  });
});

describe("noTiedSpendCaption", () => {
  const off = { ids: null, slugs: [] };
  const one = { ids: ["a"], slugs: ["mnw-fb"] };
  const two = { ids: ["a", "b"], slugs: ["mnw-fb", "mnw-ga"] };

  it("is null when the filter is off or the selection has spend", () => {
    expect(noTiedSpendCaption(0, off)).toBeNull();
    expect(noTiedSpendCaption(100, one)).toBeNull();
  });

  it("names one or several products when a filtered selection has no spend", () => {
    expect(noTiedSpendCaption(0, one)).toBe("No Meta spend tied to this product");
    expect(noTiedSpendCaption(0, two)).toBe("No Meta spend tied to these products");
  });
});

describe("cpaUnderFilter", () => {
  it("is n/a, not zero, for buyers with no spend under a filter", () => {
    expect(cpaUnderFilter(0, 5, true)).toBeNull();
  });

  it("is the plain CPA otherwise, including today's unfiltered zero", () => {
    expect(cpaUnderFilter(0, 5, false)).toBe(0);
    expect(cpaUnderFilter(1000, 5, true)).toBe(200);
    expect(cpaUnderFilter(1000, 0, true)).toBeNull();
  });
});
