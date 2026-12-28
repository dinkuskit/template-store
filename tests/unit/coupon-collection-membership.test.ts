import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CouponAnswer, CouponAsk } from "../../starter/src/features/coupons/index.js";

type RefEntry = { id: string; data: { status: string } };
type RefPage = { entries: RefEntry[]; nextCursor?: string };

const pub = (id: string): RefEntry => ({ id, data: { status: "published" } });
const slug = (prefix: string, n: number) => `${prefix}-${String(n).padStart(2, "0")}`;
const DOES_NOT_APPLY = "This code doesn't apply to anything in your cart.";

const state: { refPages: RefPage[]; asks: CouponAsk[]; answer: CouponAnswer | null } = {
  refPages: [{ entries: [pub("kitchen")] }],
  asks: [],
  answer: null,
};

vi.mock("../../starter/src/features/commerce-catalog/index.js", () => ({
  readCommerceCatalog: vi.fn(async () => [{ id: "prod-mug", page: "page-mug", variants: [{ id: "mug" }] }]),
}));
vi.mock("emdash", () => ({
  getEmDashCollection: vi.fn(async () => ({ entries: [{ id: "entry-mug", data: { id: "page-mug" } }] })),
  getEmDashReferences: vi.fn(async (_type: string, _id: string, _field: string, options?: { limit?: number; cursor?: string }) => {
    const index = options?.cursor ? Number(options.cursor.replace("cursor-", "")) : 0;
    return state.refPages[index] ?? { entries: [] };
  }),
}));
vi.mock("../../starter/src/features/coupons/index.js", async (original) => {
  const actual = await original<typeof import("../../starter/src/features/coupons/index.js")>();
  return {
    ...actual,
    askCoupons: vi.fn(async (_origin: string, ask: CouponAsk) => {
      state.asks.push(ask);
      return state.answer;
    }),
    releaseCoupons: vi.fn(async () => {}),
  };
});

const { getEmDashCollection } = await import("emdash");
const { checkCoupons, INCOMPLETE_COLLECTION_MEMBERSHIP, INCOMPLETE_COLLECTION_MESSAGE } = await import("../../starter/src/features/coupons/checkout.js");

const ctx = {
  locals: {},
  request: new Request("https://store.example/checkout", { method: "POST" }),
  url: new URL("https://store.example/checkout"),
  cookies: { get: (name: string) => (name === "dk_cart" ? { value: "cap-mine." + "s".repeat(64) } : undefined) },
} as never;
const page = {
  result: { ok: true, cart: { lines: [{ catalogItemId: "mug", quantity: 1 }] } },
  snapshots: [{ id: "mug", found: true, price: { unitMinor: "1800", saleText: null } }],
} as never;

const priced = (code: string): CouponAnswer => ({
  codes: [{ code, ok: true, off: "100", freeShipping: false }],
  answer: { from: "dinkus-coupons", ref: "h_1.c_2", codes: [code], lines: [{ item: "mug", price: "1800", qty: 1, off: "100" }] },
});
const missed = (code: string): CouponAnswer => ({
  codes: [{ code, ok: false, reason: "no_items", message: DOES_NOT_APPLY }],
  answer: null,
});

/** Page 1 holds z-sale with cat-00..cat-48. Page 2 holds cat-49. Sorting all 51 would drop z-sale. */
function fiftyOneCollections(): void {
  const pageOne = [...Array.from({ length: 49 }, (_, n) => slug("cat", n)), "z-sale"];
  state.refPages = [
    { entries: pageOne.map(pub), nextCursor: "cursor-1" },
    { entries: [pub("cat-49")] },
  ];
}

describe("collection membership at checkout", () => {
  beforeEach(() => {
    state.refPages = [{ entries: [pub("kitchen")] }];
    state.asks = [];
    state.answer = null;
  });

  it("keeps the code for retry when EmDash returns a product page query error", async () => {
    vi.mocked(getEmDashCollection).mockResolvedValueOnce({ entries: [], error: new Error("read failed"), cacheHint: {} });
    state.answer = missed("KITCHEN");
    const stopped = await checkCoupons(ctx, page, ["KITCHEN"], undefined, true);
    expect(state.asks).toHaveLength(0);
    expect(stopped).toMatchObject({ ok: false, answer: null, held: null, box: { codes: ["KITCHEN"], results: [] } });
    expect(stopped.box.message).toMatch(/can't be checked/i);

    state.answer = priced("KITCHEN");
    const retry = await checkCoupons(ctx, page, stopped.box.codes, undefined, true);
    expect(retry.ok).toBe(true);
    expect(state.asks[0]?.lines[0]?.categories).toEqual(["kitchen"]);
  });

  it("still checks codes after a successful empty product page query", async () => {
    vi.mocked(getEmDashCollection).mockResolvedValueOnce({ entries: [], cacheHint: {} });
    state.answer = priced("STOREWIDE");
    const checked = await checkCoupons(ctx, page, ["STOREWIDE"], undefined, false);
    expect(checked.ok).toBe(true);
    expect(state.asks[0]?.lines[0]?.categories).toEqual([]);
  });

  it("matches z-sale when it was on page 1 and the 51st collection is on page 2", async () => {
    fiftyOneCollections();
    state.answer = priced("ZSALE");
    const checked = await checkCoupons(ctx, page, ["ZSALE"], "sam@example.test", true);
    const sent = state.asks[0]?.lines[0];
    expect(sent?.categories).toContain("z-sale");
    expect(sent?.categories).not.toContain("cat-49");
    expect(sent?.categories).toHaveLength(50);
    expect(sent?.truncatedCategories).toBe(true);
    expect(checked.ok).toBe(true);
    expect(checked.answer?.codes).toEqual(["ZSALE"]);
    expect(checked.box.results[0]).toMatchObject({ code: "ZSALE", ok: true });
    expect(checked.box.message).toBeNull();
    expect(checked.box.results.some((result) => !result.ok && result.reason === INCOMPLETE_COLLECTION_MEMBERSHIP)).toBe(false);
  });

  it("reports an incomplete check when Coupons misses a collection left off the wire cap", async () => {
    fiftyOneCollections();
    state.answer = missed("CAT49");
    const checked = await checkCoupons(ctx, page, ["CAT49"], "sam@example.test", true);
    const sent = state.asks[0]?.lines[0];
    expect(sent?.categories).not.toContain("cat-49");
    expect(sent?.truncatedCategories).toBe(true);
    expect(checked.ok).toBe(false);
    expect(checked.answer).toBeNull();
    expect(checked.box.codes).toEqual([]);
    expect(checked.box.message).toBe(INCOMPLETE_COLLECTION_MESSAGE);
    expect(checked.box.message).toMatch(/unavailable/i);
    expect(checked.box.message).not.toMatch(/does not apply|doesn't apply|not eligible/i);
    expect(checked.box.results).toEqual([{
      code: "CAT49",
      ok: false,
      reason: INCOMPLETE_COLLECTION_MEMBERSHIP,
      message: INCOMPLETE_COLLECTION_MESSAGE,
    }]);
    expect(JSON.stringify(checked.box)).not.toContain(DOES_NOT_APPLY);
  });

  it("still shows a real refusal when the code itself is expired, even on a truncated line", async () => {
    fiftyOneCollections();
    state.answer = { codes: [{ code: "OLD", ok: false, reason: "expired", message: "This code has expired." }], answer: null };
    const checked = await checkCoupons(ctx, page, ["OLD"], undefined, true);
    expect(checked.ok).toBe(false);
    expect(checked.box.message).toBeNull();
    expect(checked.box.results).toEqual([{ code: "OLD", ok: false, reason: "expired", message: "This code has expired." }]);
  });

  it("matches a collection on page 2 when the published set fits in 50 slugs", async () => {
    const pageOne = Array.from({ length: 25 }, (_, n) => slug("cat", n));
    const pageTwo = [...Array.from({ length: 24 }, (_, n) => slug("cat", n + 25)), "z-sale"];
    state.refPages = [
      { entries: pageOne.map(pub), nextCursor: "cursor-1" },
      { entries: pageTwo.map(pub) },
    ];
    state.answer = priced("ZSALE");
    const checked = await checkCoupons(ctx, page, ["ZSALE"], "sam@example.test", false);
    const sent = state.asks[0]?.lines[0];
    expect(sent?.categories).toEqual([...pageOne, ...pageTwo].sort((a, b) => a.localeCompare(b)));
    expect(sent?.categories).toContain("z-sale");
    expect(sent?.categories).toContain("cat-48");
    expect(sent).not.toHaveProperty("truncatedCategories");
    expect(checked.ok).toBe(true);
    expect(checked.box.message).toBeNull();
    expect(checked.box.results[0]).toMatchObject({ code: "ZSALE", ok: true, off: "100" });
  });
});
