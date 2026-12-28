import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CouponAnswer, CouponAsk, CouponLine } from "../../starter/src/features/coupons/index.js";
import { presentGuestCheckoutManifest } from "../../starter/src/features/guest-cart/present.js";
import type { ServerCartPage } from "../../starter/src/features/guest-cart/server-view.js";

const asks: CouponAsk[] = [];
let answerForAsk: (ask: CouponAsk) => CouponAnswer | null = () => null;

vi.mock("../../starter/src/features/coupons/index.js", async (original) => ({
  ...(await original<typeof import("../../starter/src/features/coupons/index.js")>()),
  askCoupons: vi.fn(async (_origin: string, ask: CouponAsk) => {
    asks.push(ask);
    return answerForAsk(ask);
  }),
  releaseCoupons: vi.fn(async () => {}),
}));

vi.mock("../../starter/src/features/coupons/lines.js", () => ({
  couponLines: vi.fn(async (page: ServerCartPage): Promise<CouponLine[] | null> => {
    const lines = page.result.cart?.lines ?? [];
    if (!lines.length || !page.snapshots) return null;
    const byId = new Map(page.snapshots.map((snapshot) => [snapshot.id, snapshot]));
    return lines.map((line) => {
      const snapshot = byId.get(line.catalogItemId);
      const price = snapshot?.found ? (snapshot.price.unitMinor ?? "0") : "0";
      return {
        item: line.catalogItemId,
        product: line.catalogItemId,
        price,
        quantity: line.quantity,
        sale: false,
        categories: [],
      };
    });
  }),
}));

const { COUPONS_OFF, blockCouponPay, checkCoupons, redrawCouponsAfterStop } = await import(
  "../../starter/src/features/coupons/checkout.js"
);
const { readCouponForm, releaseCoupons } = await import("../../starter/src/features/coupons/index.js");

const ctx = {
  locals: {},
  request: new Request("https://store.example/checkout", { method: "POST" }),
  url: new URL("https://store.example/checkout"),
  cookies: {
    get: (name: string) => (name === "dk_cart" ? { value: "cap-mine." + "s".repeat(64) } : undefined),
  },
} as never;

function cartPage(
  quantity: number,
  unitMinor: string,
  overrides: Readonly<{ openPayment?: string | null; paymentHeld?: boolean }> = {},
): ServerCartPage {
  const empty = quantity === 0;
  const lines = empty ? [] : [{ catalogItemId: "jacket", quantity }];
  const snapshots = empty
    ? []
    : [{
        id: "jacket",
        found: true as const,
        name: "Field Jacket",
        sku: "JKT-1",
        fulfillment: "physical" as const,
        thumbnail: null,
        price: { listable: true, regularText: "$100.00", saleText: null, unitMinor },
        availability: { status: "in_stock", sellable: true, listable: true },
      }];
  return {
    result: {
      ok: true,
      cart: { lines, version: `v${quantity}`, expiresAt: 0, itemCount: quantity },
      checkout: {
        attemptId: overrides.paymentHeld || overrides.openPayment ? "att_1" : null,
        state: overrides.paymentHeld || overrides.openPayment ? "open" : "idle",
        redirectUrl: overrides.openPayment ?? null,
        order: null,
      },
    },
    view: {
      empty,
      lines: empty
        ? []
        : [{
            id: "jacket",
            name: "Field Jacket",
            quantity,
            lineTotalText: null,
            thumbnail: null,
            reason: null,
            reasonCode: null,
          }],
      itemCount: quantity,
      subtotalText: null,
      needsDelivery: !empty,
      checkoutEnabled: !empty,
      checkoutReason: "",
      snapshotError: null,
    },
    snapshots,
    paymentHeld: overrides.paymentHeld ?? Boolean(overrides.openPayment),
    openPayment: overrides.openPayment ?? null,
    notice: null,
    error: null,
    askStop: null,
  } as unknown as ServerCartPage;
}

const formWith = (entries: [string, string][]) => {
  const data = new FormData();
  for (const [name, value] of entries) data.append(name, value);
  return readCouponForm(data);
};

describe("checkout rechecks coupons without holding after a failed start reloads the cart", () => {
  beforeEach(() => {
    asks.length = 0;
  });

  it("returns this Pay's hold and redraws a changed discount even when every unit price stayed the same", async () => {
    const page = cartPage(1, "10000");
    const form = new FormData();
    form.set("coupon", "GIFT");
    const pay = () => checkCoupons(ctx, page, readCouponForm(form).codes, undefined, true, form);
    answerForAsk = () => ({
      codes: [{ code: "GIFT", ok: true, off: "2000", freeShipping: false }],
      answer: { from: "dinkus-coupons", codes: ["GIFT"], lines: [{ item: "jacket", price: "10000", qty: 1, off: "2000" }] },
    });
    vi.mocked(releaseCoupons).mockClear();
    for (const shown of ["10000:false", "2000:true", "1000:false", null]) {
      if (shown === null) form.delete("savings"); // older checkout page
      else form.set("savings", shown);
      expect(await pay()).toMatchObject({
        ok: false, changed: true, held: null, answer: null, box: { codes: ["GIFT"], discountMinor: "2000", freeShipping: false },
      });
      expect(releaseCoupons).toHaveBeenLastCalledWith("https://store.example", asks.at(-1)!.cart);
    }
    form.set("savings", "2000:false");
    expect(await pay()).toMatchObject({ ok: true, held: asks.at(-1)!.cart });
    expect(releaseCoupons).toHaveBeenCalledTimes(4);
  });

  it("updates discount and estimated total from -$10 to -$20 when another tab doubles a $100 cart to $200, without holding a second use", async () => {
    answerForAsk = (ask) => {
      const subtotal = ask.lines.reduce((sum, line) => sum + BigInt(line.price) * BigInt(line.quantity), 0n);
      const off = (subtotal / 10n).toString();
      return {
        codes: [{ code: "SAVE10", ok: true, off, freeShipping: false }],
        answer: {
          from: "dinkus-coupons",
          ref: ask.hold ? "h_1.c_1" : "p_1.c_1",
          codes: ["SAVE10"],
          lines: ask.lines.map((line) => ({
            item: line.item,
            price: line.price,
            qty: line.quantity,
            off,
          })),
        },
      };
    };

    const typed = formWith([["coupon", "SAVE10"]]);
    const oldPage = cartPage(1, "10000");
    // Step 1: Pay checks & holds SAVE10 against the stale $100 cart (-$10).
    const initial = await checkCoupons(ctx, oldPage, typed.codes, "shopper@example.test", true);
    expect(initial.ok).toBe(true);
    expect(initial.box.discountMinor).toBe("1000");

    // Step 2: startServerCheckout rejects the stale cart and loadServerCartPage reloads the $200 cart.
    const reloadedPage = cartPage(2, "10000");
    const updatedBox = await redrawCouponsAfterStop(
      ctx,
      reloadedPage,
      typed,
      initial.box,
      "shopper@example.test",
      true,
    );

    // Recheck happened against the reloaded cart with hold = false (never reserves a second use).
    expect(asks).toHaveLength(2);
    expect(asks[0]).toMatchObject({ hold: true, lines: [{ item: "jacket", price: "10000", quantity: 1 }] });
    expect(asks[1]).toMatchObject({ hold: false, lines: [{ item: "jacket", price: "10000", quantity: 2 }] });

    expect(updatedBox.discountMinor).toBe("2000");
    expect(updatedBox.codes).toEqual(["SAVE10"]);
    expect(updatedBox.results).toEqual([{ code: "SAVE10", ok: true, off: "2000", freeShipping: false }]);

    const manifest = presentGuestCheckoutManifest({
      lines: reloadedPage.view.lines,
      snapshots: reloadedPage.snapshots,
      shippingMode: "flat",
      shippingMinor: "500",
      discountMinor: updatedBox.discountMinor,
      freeShipping: updatedBox.freeShipping,
    });
    expect(manifest.breakdown.subtotalMinor).toBe("20000");
    expect(manifest.breakdown.totalMinor).toBe("18500");
  });

  it("replaces a stale discount and free-shipping perk with a fresh refusal when the reloaded cart drops below minimum spend", async () => {
    answerForAsk = (ask) => {
      const subtotal = ask.lines.reduce((sum, line) => sum + BigInt(line.price) * BigInt(line.quantity), 0n);
      if (subtotal < 5000n) {
        return {
          codes: [{ code: "MIN50", ok: false, reason: "minimum", message: "Spend $50.00 or more to use this code." }],
          answer: null,
        };
      }
      return {
        codes: [{ code: "MIN50", ok: true, off: "1000", freeShipping: true }],
        answer: {
          from: "dinkus-coupons",
          ref: "h_1.c_1",
          codes: ["MIN50"],
          ship: "free",
          lines: ask.lines.map((line) => ({ item: line.item, price: line.price, qty: line.quantity, off: "1000" })),
        },
      };
    };

    const typed = formWith([["coupon", "MIN50"]]);
    const oldPage = cartPage(1, "10000");
    const initial = await checkCoupons(ctx, oldPage, typed.codes, "shopper@example.test", true);
    expect(initial.ok).toBe(true);
    expect(initial.box.discountMinor).toBe("1000");
    expect(initial.box.freeShipping).toBe(true);

    // Another tab reduced the cart to $30 (below the $50 minimum).
    const reloadedPage = cartPage(1, "3000");
    const updatedBox = await redrawCouponsAfterStop(
      ctx,
      reloadedPage,
      typed,
      initial.box,
      "shopper@example.test",
      true,
    );

    expect(asks).toHaveLength(2);
    expect(asks[1]?.hold).toBe(false);
    expect(updatedBox.discountMinor).toBeNull();
    expect(updatedBox.freeShipping).toBe(false);
    expect(updatedBox.codes).toEqual([]);
    expect(updatedBox.results).toEqual([
      { code: "MIN50", ok: false, reason: "minimum", message: "Spend $50.00 or more to use this code." },
    ]);

    const manifest = presentGuestCheckoutManifest({
      lines: reloadedPage.view.lines,
      snapshots: reloadedPage.snapshots,
      shippingMode: "flat",
      shippingMinor: "700",
      discountMinor: updatedBox.discountMinor,
      freeShipping: updatedBox.freeShipping,
    });
    expect(manifest.shippingMode).toBe("flat");
    expect(manifest.breakdown.subtotalMinor).toBe("3000");
    expect(manifest.breakdown.shippingMinor).toBe("700");
    expect(manifest.breakdown.totalMinor).toBe("3700");
  });

  it("fails closed without keeping a stale discount if Coupons becomes unavailable during the post-reload recheck", async () => {
    let call = 0;
    answerForAsk = (ask) => {
      call += 1;
      if (call > 1) return null;
      return {
        codes: [{ code: "SAVE10", ok: true, off: "1000", freeShipping: false }],
        answer: {
          from: "dinkus-coupons",
          ref: "h_1.c_1",
          codes: ["SAVE10"],
          lines: ask.lines.map((line) => ({ item: line.item, price: line.price, qty: line.quantity, off: "1000" })),
        },
      };
    };

    const typed = formWith([["coupon", "SAVE10"]]);
    const initial = await checkCoupons(ctx, cartPage(1, "10000"), typed.codes, "shopper@example.test", true);
    const updatedBox = await redrawCouponsAfterStop(
      ctx,
      cartPage(2, "10000"),
      typed,
      initial.box,
      "shopper@example.test",
      true,
    );

    expect(asks[1]?.hold).toBe(false);
    expect(updatedBox.discountMinor).toBeNull();
    expect(updatedBox.results).toEqual([]);
    expect(updatedBox.codes).toEqual(["SAVE10"]);
    expect(updatedBox.message).toMatch(/can't be checked right now/);
  });

  it("skips recheck and clears stale coupon state when the reloaded cart has an open payment, held payment, or is empty", async () => {
    const staleBox = {
      on: true,
      results: [{ code: "SAVE10", ok: true as const, off: "1000", freeShipping: false }],
      codes: ["SAVE10"],
      discountMinor: "1000",
      freeShipping: false,
      message: null,
    };
    const typed = formWith([["coupon", "SAVE10"]]);

    const openPage = cartPage(1, "10000", { openPayment: "https://checkout.stripe.com/c/pay/c1", paymentHeld: true });
    expect(await redrawCouponsAfterStop(ctx, openPage, typed, staleBox, "shopper@example.test", true)).toEqual(COUPONS_OFF);

    const heldPage = cartPage(1, "10000", { openPayment: null, paymentHeld: true });
    expect(await redrawCouponsAfterStop(ctx, heldPage, typed, staleBox, "shopper@example.test", true)).toEqual(COUPONS_OFF);

    const emptyPage = cartPage(0, "10000");
    expect(await redrawCouponsAfterStop(ctx, emptyPage, typed, staleBox, "shopper@example.test", true)).toEqual(COUPONS_OFF);

    expect(asks).toEqual([]);
  });

  it("keeps non-reload early-stop behavior intact: redraws on contact error, skips on unavailable message, refusal, or open payment", async () => {
    answerForAsk = (ask) => ({
      codes: [{ code: "SAVE10", ok: true, off: "1000", freeShipping: false }],
      answer: {
        from: "dinkus-coupons",
        ref: "p_1.c_1",
        codes: ["SAVE10"],
        lines: ask.lines.map((line) => ({ item: line.item, price: line.price, qty: line.quantity, off: "1000" })),
      },
    });
    const typed = formWith([["coupon", "SAVE10"]]);
    const page = cartPage(1, "10000");
    const emptyOn = { ...COUPONS_OFF, on: true };

    // Contact error / checkout closed (cart not reloaded, no results/message yet): redraws with hold = false.
    const redrawn = await redrawCouponsAfterStop(ctx, page, typed, emptyOn, undefined, false);
    expect(asks).toHaveLength(1);
    expect(asks[0]?.hold).toBe(false);
    expect(redrawn.discountMinor).toBe("1000");

    // Fail-closed unavailable message from blockCouponPay: never overwritten or rechecked.
    const blocked = blockCouponPay(typed, false, null)!;
    expect(await redrawCouponsAfterStop(ctx, page, typed, blocked, "shopper@example.test", false)).toBe(blocked);
    expect(await redrawCouponsAfterStop(ctx, page, typed, blocked, "shopper@example.test", true)).toBe(blocked);

    // Already-checked results without cart reload (e.g. coupon refused before startServerCheckout): not rechecked.
    const refusedBox = {
      on: true,
      results: [{ code: "SAVE10", ok: false as const, reason: "expired", message: "Expired." }],
      codes: [],
      discountMinor: null,
      freeShipping: false,
      message: null,
    };
    expect(await redrawCouponsAfterStop(ctx, page, typed, refusedBox, "shopper@example.test", false)).toBe(refusedBox);

    // Open payment without reload: never rechecked.
    const openPage = cartPage(1, "10000", { openPayment: "https://checkout.stripe.com/c/pay/c1", paymentHeld: true });
    expect(await redrawCouponsAfterStop(ctx, openPage, typed, emptyOn, "shopper@example.test", false)).toBe(emptyOn);

    // Apply action or empty code list: never rechecked.
    const applying = formWith([["couponCode", "SAVE10"], ["intent", "apply"]]);
    expect(await redrawCouponsAfterStop(ctx, page, applying, emptyOn, "shopper@example.test", true)).toBe(emptyOn);
    expect(await redrawCouponsAfterStop(ctx, page, formWith([]), emptyOn, "shopper@example.test", true)).toBe(emptyOn);

    expect(asks).toHaveLength(1);
  });

  it("wires starter/src/pages/checkout/index.astro to mark cartReloaded after loadServerCartPage and pass it to redrawCouponsAfterStop", () => {
    const pageAstro = readFileSync("starter/src/pages/checkout/index.astro", "utf8");
    const reloadIdx = pageAstro.indexOf("page = await loadServerCartPage(cartContext, admitted);");
    const flagIdx = pageAstro.indexOf("cartReloaded = true;");
    const redrawIdx = pageAstro.indexOf("redrawCouponsAfterStop(");
    expect(reloadIdx).toBeGreaterThan(-1);
    expect(flagIdx).toBeGreaterThan(reloadIdx);
    expect(redrawIdx).toBeGreaterThan(flagIdx);
  });
});
