import { describe, expect, it, vi } from "vitest";
import { readStorefrontSearchPage } from "../../starter/src/features/store-shell/search-result-page.js";

type Search = (cursor?: string) => Promise<{ items: string[]; nextCursor?: string }>;
const visible = async (items: string[]) => items.filter(item => !item.startsWith("off-shop"));

describe("storefront search result pages", () => {
  it("keeps the original rank and cursor without another search when there are visible matches", async () => {
    const search = vi.fn<Search>().mockResolvedValue({
      items: ["category", "off-shop product", "priced product", "policy"], nextCursor: "next",
    });
    expect(await readStorefrontSearchPage(search, visible)).toEqual({
      items: ["category", "priced product", "policy"], nextCursor: "next",
    });
    expect(search.mock.calls).toEqual([[undefined]]);
  });

  it("finds visible results after an entire page of off-shop products", async () => {
    const search = vi.fn<Search>()
      .mockResolvedValueOnce({ items: ["off-shop product"], nextCursor: "second" })
      .mockResolvedValueOnce({ items: ["off-shop product", "priced product"], nextCursor: "third" });
    expect(await readStorefrontSearchPage(search, visible)).toEqual({ items: ["priced product"], nextCursor: "third" });
    expect(search.mock.calls).toEqual([[undefined], ["second"]]);
  });

  it("bounds look-ahead and leaves a cursor the shopper can follow past two hidden pages", async () => {
    const search = vi.fn<Search>()
      .mockResolvedValueOnce({ items: ["off-shop product"], nextCursor: "second" })
      .mockResolvedValueOnce({ items: ["off-shop product"], nextCursor: "third" })
      .mockResolvedValueOnce({ items: ["priced product"] });
    const empty = await readStorefrontSearchPage(search, visible);
    expect(empty).toEqual({ items: [], nextCursor: "third" });
    expect(search.mock.calls).toEqual([[undefined], ["second"]]);
    expect(await readStorefrontSearchPage(search, visible, empty.nextCursor)).toEqual({ items: ["priced product"], nextCursor: undefined });
    expect(search.mock.calls).toEqual([[undefined], ["second"], ["third"]]);
  });

  it("stops on a genuine no-match query or a cursor that does not advance", async () => {
    const search = vi.fn<Search>().mockResolvedValue({ items: [] });
    expect(await readStorefrontSearchPage(search, visible)).toEqual({ items: [], nextCursor: undefined });
    expect(search).toHaveBeenCalledTimes(1);
    search.mockClear().mockResolvedValue({ items: ["off-shop product"], nextCursor: "current" });
    expect(await readStorefrontSearchPage(search, visible, "current")).toEqual({ items: [], nextCursor: undefined });
    expect(search.mock.calls).toEqual([["current"]]);
  });

  it("disables look-ahead when lookAhead is false and preserves nextCursor on empty filtered pages", async () => {
    const search = vi.fn<Search>()
      .mockResolvedValueOnce({ items: ["off-shop product"], nextCursor: "second" })
      .mockResolvedValueOnce({ items: ["priced product"] });
    expect(await readStorefrontSearchPage(search, visible, undefined, { lookAhead: false })).toEqual({
      items: [],
      nextCursor: "second",
    });
    expect(search.mock.calls).toEqual([[undefined]]);
  });
});
