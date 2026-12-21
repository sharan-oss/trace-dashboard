import { describe, expect, it } from "vitest";
import {
  parseProductFilter,
  productFilterLabel,
  serializeProductFilter,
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
