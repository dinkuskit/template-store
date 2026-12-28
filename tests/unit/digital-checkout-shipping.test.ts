import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  presentGuestCheckoutManifest,
  type GuestCartCatalogSnapshot,
} from "../../starter/src/features/guest-cart/index.js";

function itemSnapshot(
  id: string,
  unitMinor: string,
  fulfillment: "physical" | "digital",
): GuestCartCatalogSnapshot {
  return {
    id,
    found: true,
    name: `Item ${id}`,
    sku: id.toUpperCase(),
    fulfillment,
    price: {
      listable: true,
      regularText: `$${(Number(unitMinor) / 100).toFixed(2)}`,
      saleText: null,
      unitMinor,
    },
    availability: { status: "in-stock", sellable: true, listable: true },
  };
}

const DIGITAL_GUIDE = itemSnapshot("guide-pdf", "1200", "digital");
const PHYSICAL_HAT = itemSnapshot("canvas-hat", "2400", "physical");

describe("digital checkout shipping manifest", () => {
  it("shows Free shipping and excludes flat store shipping for a digital-only cart", () => {
    const summary = presentGuestCheckoutManifest({
      lines: [{ id: DIGITAL_GUIDE.id, quantity: 1 }],
      snapshots: [DIGITAL_GUIDE],
      shippingMode: "flat",
      shippingMinor: "500",
    });

    expect(summary).toEqual({
      shippingMode: "free",
      breakdown: {
        subtotalText: "$12.00",
        shippingText: "Free",
        taxText: "Calculated at checkout",
        totalText: "$12.00",
        subtotalMinor: "1200",
        shippingMinor: "0",
        taxMinor: "0",
        totalMinor: "1200",
        currency: "USD",
      },
    });

    // Quantity and discount updates on a digital-only cart still exclude the flat shipping fee.
    const discounted = presentGuestCheckoutManifest({
      lines: [{ id: DIGITAL_GUIDE.id, quantity: 2 }],
      snapshots: [DIGITAL_GUIDE],
      shippingMode: "flat",
      shippingMinor: "500",
      discountMinor: "400",
      freeShipping: false,
    });
    expect(discounted.shippingMode).toBe("free");
    expect(discounted.breakdown).toMatchObject({
      subtotalText: "$24.00",
      shippingText: "Free",
      shippingMinor: "0",
      totalText: "$20.00",
      totalMinor: "2000",
    });

    // Even without a pre-start store shipping policy, digital-only shipping is Free ($0).
    const noPolicy = presentGuestCheckoutManifest({
      lines: [{ id: DIGITAL_GUIDE.id, quantity: 1 }],
      snapshots: [DIGITAL_GUIDE],
      shippingMode: null,
      shippingMinor: null,
    });
    expect(noPolicy.shippingMode).toBe("free");
    expect(noPolicy.breakdown).toMatchObject({
      shippingText: "Free",
      shippingMinor: "0",
      totalText: "$12.00",
      totalMinor: "1200",
    });
  });

  it("keeps flat shipping for a mixed digital and physical cart", () => {
    const summary = presentGuestCheckoutManifest({
      lines: [
        { id: DIGITAL_GUIDE.id, quantity: 1 },
        { id: PHYSICAL_HAT.id, quantity: 1 },
      ],
      snapshots: [DIGITAL_GUIDE, PHYSICAL_HAT],
      shippingMode: "flat",
      shippingMinor: "500",
    });

    expect(summary).toEqual({
      shippingMode: "flat",
      breakdown: {
        subtotalText: "$36.00",
        shippingText: "$5.00",
        taxText: "Calculated at checkout",
        totalText: "$41.00",
        subtotalMinor: "3600",
        shippingMinor: "500",
        taxMinor: "0",
        totalMinor: "4100",
        currency: "USD",
      },
    });
  });

  it("keeps physical-only flat shipping and free-shipping coupon behavior unchanged", () => {
    const flat = presentGuestCheckoutManifest({
      lines: [{ id: PHYSICAL_HAT.id, quantity: 1 }],
      snapshots: [PHYSICAL_HAT],
      shippingMode: "flat",
      shippingMinor: "500",
    });
    expect(flat.shippingMode).toBe("flat");
    expect(flat.breakdown).toMatchObject({
      subtotalText: "$24.00",
      shippingText: "$5.00",
      shippingMinor: "500",
      totalText: "$29.00",
      totalMinor: "2900",
    });

    const withFreeShippingCoupon = presentGuestCheckoutManifest({
      lines: [{ id: PHYSICAL_HAT.id, quantity: 1 }],
      snapshots: [PHYSICAL_HAT],
      shippingMode: "flat",
      shippingMinor: "500",
      discountMinor: "500",
      freeShipping: true,
    });
    expect(withFreeShippingCoupon.shippingMode).toBe("free");
    expect(withFreeShippingCoupon.breakdown).toMatchObject({
      subtotalText: "$24.00",
      shippingText: "Free",
      shippingMinor: "0",
      totalText: "$19.00",
      totalMinor: "1900",
    });

    const calculated = presentGuestCheckoutManifest({
      lines: [{ id: PHYSICAL_HAT.id, quantity: 1 }],
      snapshots: [PHYSICAL_HAT],
      shippingMode: null,
      shippingMinor: null,
    });
    expect(calculated.shippingMode).toBeNull();
    expect(calculated.breakdown).toMatchObject({
      subtotalText: "$24.00",
      shippingText: "Calculated at checkout",
      shippingMinor: null,
      totalText: "Calculated at checkout",
      totalMinor: null,
    });
  });

  it("fails closed when snapshots are missing or a line is unfound, and clamps discount to zero", () => {
    const failed = presentGuestCheckoutManifest({
      lines: [{ id: DIGITAL_GUIDE.id, quantity: 1 }],
      snapshots: null,
      snapshotFailed: true,
      shippingMode: "flat",
      shippingMinor: "500",
    });
    expect(failed.shippingMode).toBeNull();
    expect(failed.breakdown).toMatchObject({
      shippingText: "Calculated at checkout",
      shippingMinor: null,
      totalText: "Calculated at checkout",
      totalMinor: null,
    });

    const missingLine = presentGuestCheckoutManifest({
      lines: [
        { id: DIGITAL_GUIDE.id, quantity: 1 },
        { id: "missing-item", quantity: 1 },
      ],
      snapshots: [DIGITAL_GUIDE, { id: "missing-item", found: false }],
      shippingMode: "flat",
      shippingMinor: "500",
    });
    expect(missingLine.shippingMode).toBe("flat");
    expect(missingLine.breakdown).toMatchObject({
      shippingText: "$5.00",
      shippingMinor: "500",
      totalText: "Calculated at checkout",
      totalMinor: null,
    });

    const fullDiscount = presentGuestCheckoutManifest({
      lines: [{ id: DIGITAL_GUIDE.id, quantity: 1 }],
      snapshots: [DIGITAL_GUIDE],
      shippingMode: "flat",
      shippingMinor: "500",
      discountMinor: "2000",
    });
    expect(fullDiscount.breakdown).toMatchObject({
      shippingText: "Free",
      shippingMinor: "0",
      totalText: "$0.00",
      totalMinor: "0",
    });
  });

  it("wires GuestCheckout.astro to the derived manifest breakdown and shipping attributes", () => {
    const checkout = readFileSync("starter/src/features/guest-cart/GuestCheckout.astro", "utf8");
    expect(checkout).toContain("page.paymentHeld ? null : presentGuestCheckoutManifest({");
    expect(checkout).toContain("data-checkout-shipping-mode={manifest?.shippingMode ?? undefined}");
    expect(checkout).toContain("data-checkout-shipping-minor={breakdown?.shippingMinor ?? undefined}");
    expect(checkout).toContain("data-checkout-subtotal-minor={breakdown.subtotalMinor ?? undefined}");
    expect(checkout).toContain("data-checkout-total-minor={breakdown.totalMinor ?? undefined}");
    expect(checkout).toContain("<dd data-checkout-shipping-amount>{breakdown.shippingText}</dd>");
    expect(checkout).toContain("<dd><strong data-checkout-total-amount>{breakdown.totalText}</strong></dd>");
  });
});
