import { beforeEach, describe, expect, it, vi } from "vitest";

type RefEntry = { id: string; data: { status: string } };
type RefPage = { entries: RefEntry[]; nextCursor?: string };

const pub = (id: string): RefEntry => ({ id, data: { status: "published" } });
const draft = (id: string): RefEntry => ({ id, data: { status: "draft" } });
const slug = (prefix: string, n: number) => `${prefix}-${String(n).padStart(2, "0")}`;

const state: {
  catalogFails: boolean;
  pagesFail: boolean;
  refsFail: "throw" | "error" | null;
  refPages: RefPage[];
  cyclic: boolean;
  runaway: boolean;
  refCalls: { limit?: number; cursor?: string }[];
} = { catalogFails: false, pagesFail: false, refsFail: null, refPages: [{ entries: [pub("kitchen")] }], cyclic: false, runaway: false, refCalls: [] };

const reset = () => {
  Object.assign(state, {
    catalogFails: false, pagesFail: false, refsFail: null,
    refPages: [{ entries: [pub("kitchen")] }], cyclic: false, runaway: false, refCalls: [],
  });
};

vi.mock("../../src/features/commerce-catalog/index.js", () => ({
  readCommerceCatalog: vi.fn(async () => {
    if (state.catalogFails) throw new Error("catalog down");
    return [{ id: "prod-mug", page: "page-mug", variants: [{ id: "mug" }] }];
  }),
}));
vi.mock("emdash", () => ({
  getEmDashCollection: vi.fn(async () => {
    if (state.pagesFail) throw new Error("pages down");
    return { entries: [{ id: "entry-mug", data: { id: "page-mug" } }] };
  }),
  getEmDashReferences: vi.fn(async (_type: string, _id: string, _field: string, options?: { limit?: number; cursor?: string }) => {
    state.refCalls.push({ ...options });
    if (state.refsFail === "throw") throw new Error("references down");
    if (state.refsFail === "error") return { entries: [], error: new Error("references down") };
    if (state.cyclic) return { entries: [pub("kitchen")], nextCursor: "same" };
    if (state.runaway) return { entries: [pub("kitchen")], nextCursor: `cursor-${state.refCalls.length}` };
    const index = options?.cursor ? Number(options.cursor.replace("cursor-", "")) : 0;
    return state.refPages[index] ?? { entries: [] };
  }),
}));

const { couponLines } = await import("../../src/features/coupons/lines.js");

const page = {
  result: { ok: true, cart: { lines: [{ catalogItemId: "mug", quantity: 2 }] } },
  snapshots: [{ id: "mug", found: true, price: { unitMinor: "1800", saleText: null } }],
} as never;

describe("coupon lines", () => {
  beforeEach(reset);

  it("name each line's product, quantity and categories", async () => {
    expect(await couponLines(page, {} as never)).toEqual([{ item: "mug", product: "prod-mug", price: "1800", quantity: 2, sale: false, categories: ["kitchen"] }]);
  });

  it("say a line is on sale only when Commerce flagged its price (commerce-sale-flag-20261124)", async () => {
    const onSale = { ...page as object, snapshots: [{ id: "mug", found: true, price: { unitMinor: "1500", saleText: null, onSale: true } }] } as never;
    expect((await couponLines(onSale, {} as never))?.map((line) => [line.price, line.sale])).toEqual([["1500", true]]);
    expect((await couponLines(page, {} as never))?.map((line) => line.sale)).toEqual([false]);
  });

  it("walks past a first page of drafts (and an empty page) to the published collections", async () => {
    state.refPages = [
      { entries: Array.from({ length: 50 }, (_, n) => draft(slug("draft", n))), nextCursor: "cursor-1" },
      { entries: [], nextCursor: "cursor-2" },
      { entries: [pub("kitchen"), pub("garden"), pub("kitchen"), draft("still-draft"), pub("Not A Slug")] },
    ];
    const lines = await couponLines(page, {} as never);
    expect(lines).toEqual([{ item: "mug", product: "prod-mug", price: "1800", quantity: 2, sale: false, categories: ["garden", "kitchen"] }]);
    expect(state.refCalls.map((call) => call.cursor)).toEqual([undefined, "cursor-1", "cursor-2"]);
    expect(state.refCalls.every((call) => call.limit === 100)).toBe(true);
  });

  it("sends every published collection when drafts pushed exactly 50 of them past the first page", async () => {
    const published = Array.from({ length: 50 }, (_, n) => slug("cat", n));
    state.refPages = [
      { entries: Array.from({ length: 50 }, (_, n) => draft(slug("draft", n))), nextCursor: "cursor-1" },
      { entries: published.map(pub) },
    ];
    const lines = await couponLines(page, {} as never);
    expect(lines?.[0]?.categories).toEqual(published);
    expect(lines?.[0]).not.toHaveProperty("truncatedCategories");
  });

  it("caps a line at Coupons' 50 slugs, sorted, and flags the truncation", async () => {
    const published = Array.from({ length: 60 }, (_, n) => slug("cat", n));
    state.refPages = [
      { entries: [...published.slice(30), published[0]!].map(pub), nextCursor: "cursor-1" },
      { entries: published.slice(0, 30).map(pub) },
    ];
    const lines = await couponLines(page, {} as never);
    expect(lines?.[0]?.categories).toEqual(published.slice(0, 50));
    expect(lines?.[0]?.categories).toHaveLength(50);
    expect(lines?.[0]?.truncatedCategories).toBe(true);
    expect(lines?.[0]).toMatchObject({ item: "mug", product: "prod-mug", price: "1800", quantity: 2, sale: false });
  });

  it("fails closed on a cyclic cursor instead of looping or sending a partial set", async () => {
    state.cyclic = true;
    expect(await couponLines(page, {} as never)).toBeNull();
    expect(state.refCalls.length).toBe(2);
  });

  it("fails closed on a runaway cursor after a bounded number of pages", async () => {
    state.runaway = true;
    expect(await couponLines(page, {} as never)).toBeNull();
    expect(state.refCalls.length).toBeGreaterThan(1);
    expect(state.refCalls.length).toBeLessThanOrEqual(20);
  });

  it("are not made when the catalog, the product pages or the category references can't be read", async () => {
    for (const failing of ["catalogFails", "pagesFail", "refsFail"] as const) {
      reset();
      if (failing === "refsFail") state.refsFail = "throw";
      else state[failing] = true;
      expect(await couponLines(page, {} as never)).toBeNull();
    }
    reset();
    state.refsFail = "error";
    expect(await couponLines(page, {} as never)).toBeNull();
  });
});
