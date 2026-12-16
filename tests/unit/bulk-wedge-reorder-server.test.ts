import { beforeEach, describe, expect, it, vi } from "vitest";

import { REORDER_TEXT, type ReorderSnapshot, type ReorderSourceLine } from "../../src/features/bulk-wedge/index.js";

// The catalog read and the cart write are Commerce's; here they are stand-ins that record what they were asked.
const mocks = vi.hoisted(() => ({ readCommerceCatalogSnapshots: vi.fn(), changeServerCart: vi.fn() }));
vi.mock("../../src/features/commerce-catalog/index.js", () => ({ readCommerceCatalogSnapshots: mocks.readCommerceCatalogSnapshots }));
vi.mock("../../src/features/guest-cart/server-cart.js", () => ({ changeServerCart: mocks.changeServerCart }));
const { addReorderToCart, loadReorderView } = await import("../../src/features/bulk-wedge/reorder-server.js");

function line(catalogItemId: string, name: string, quantity: number, paidUnitMinor: string): ReorderSourceLine {
  return { catalogItemId, name, options: null, quantity, paidUnitMinor };
}

function snapshot(id: string, unitMinor: string, status: string, sellable: boolean): ReorderSnapshot {
  return { id, found: true, price: { listable: true, unitMinor }, availability: { status, sellable, listable: true } };
}

const ORDER = [
  line("tee", "Trail Tee", 2, "1500"),
  line("cap", "Canvas Cap", 1, "2000"),
  line("hoodie", "Pullover Hoodie", 3, "6000"),
  line("beanie", "Ribbed Beanie", 1, "1800"),
  line("sticker", "Sticker Pack", 5, "300"),
];

/** Today the beanie is sold out and the stickers have left the catalog; the other three can be bought. */
const TODAY: readonly ReorderSnapshot[] = [
  snapshot("tee", "1500", "in-stock", true),
  snapshot("cap", "2400", "in-stock", true),
  snapshot("hoodie", "5500", "low-stock", true),
  snapshot("beanie", "1800", "out-of-stock", false),
  { id: "sticker", found: false },
];

const runtime = { marker: "runtime" };
const ctx = {
  locals: { emdash: runtime } as unknown as App.Locals,
  request: new Request("https://store.example.test/track-order?reorder=1", { method: "POST" }),
  url: new URL("https://store.example.test/track-order?reorder=1"),
  cookies: {} as never,
};

describe("order it again on the server", () => {
  beforeEach(() => {
    mocks.readCommerceCatalogSnapshots.mockReset();
    mocks.changeServerCart.mockReset();
  });

  it("reads today's catalog once for the order's items and previews them without touching the cart", async () => {
    mocks.readCommerceCatalogSnapshots.mockResolvedValue(TODAY);
    const view = await loadReorderView(ctx, [...ORDER, line("tee", "Trail Tee", 1, "1500")]);
    expect(mocks.readCommerceCatalogSnapshots).toHaveBeenCalledTimes(1);
    expect(mocks.readCommerceCatalogSnapshots.mock.calls[0]).toEqual([
      ["tee", "cap", "hoodie", "beanie", "sticker"],
      { runtime, request: ctx.request },
    ]);
    expect(view.buttonLabel).toBe("Add 3 available items to cart");
    expect(mocks.changeServerCart).not.toHaveBeenCalled();
  });

  it("writes the buyable lines into the cart in one change, on top of what is there", async () => {
    mocks.readCommerceCatalogSnapshots.mockResolvedValue(TODAY);
    mocks.changeServerCart.mockImplementation(async (
      given: unknown,
      next: (lines: readonly { catalogItemId: string; quantity: number }[]) => unknown,
    ) => {
      expect(given).toBe(ctx);
      expect(next([{ catalogItemId: "tee", quantity: 1 }, { catalogItemId: "mug", quantity: 4 }])).toEqual([
        { catalogItemId: "tee", quantity: 2 },
        { catalogItemId: "mug", quantity: 4 },
        { catalogItemId: "cap", quantity: 1 },
        { catalogItemId: "hoodie", quantity: 3 },
      ]);
      return { ok: true, cart: { lines: [], version: "v2", expiresAt: 0, itemCount: 7 }, checkout: {} };
    });
    expect(await addReorderToCart(ctx, ORDER)).toEqual({ ok: true, units: 6 });
    expect(mocks.changeServerCart).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when the catalog cannot be read or nothing can be bought", async () => {
    mocks.readCommerceCatalogSnapshots.mockRejectedValue(new Error("catalog down"));
    expect(await addReorderToCart(ctx, ORDER)).toEqual({ ok: false, message: REORDER_TEXT.UNCHECKED });
    expect((await loadReorderView(ctx, ORDER)).canReorder).toBe(false);
    mocks.readCommerceCatalogSnapshots.mockResolvedValue(TODAY);
    expect(await addReorderToCart(ctx, ORDER.slice(3))).toEqual({ ok: false, message: REORDER_TEXT.NOTHING });
    expect(mocks.changeServerCart).not.toHaveBeenCalled();
  });

  it("passes on the cart's own refusal", async () => {
    mocks.readCommerceCatalogSnapshots.mockResolvedValue(TODAY);
    mocks.changeServerCart.mockResolvedValue({ ok: false, error: { code: "CHECKOUT_FROZEN", message: "Your cart is held while a payment is open." } });
    expect(await addReorderToCart(ctx, ORDER)).toEqual({ ok: false, message: "Your cart is held while a payment is open." });
  });
});
