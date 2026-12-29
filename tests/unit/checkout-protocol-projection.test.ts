import { describe, expect, it } from "vitest";

import {
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
  parseGuestCheckoutWireResult,
} from "../../starter/src/features/guest-cart/checkout-protocol.js";

const checkout = (extra: Record<string, unknown>) => ({
  schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
  state: "pending",
  attemptId: "att_1",
  redirectUrl: null,
  retryAfter: null,
  order: null,
  ...extra,
});

function project(extra: Record<string, unknown>) {
  const parsed = parseGuestCheckoutWireResult({
    ok: true,
    capabilityId: "cap1",
    checkout: checkout(extra),
  });
  expect(parsed?.ok).toBe(true);
  if (!parsed?.ok) throw new Error("expected a checkout projection");
  return parsed.checkout;
}

describe("guest checkout projection normalization", () => {
  it("omits checkout fields whose normalization failed, and no other raw fields", () => {
    const projected = project({
      contact: { email: "not-an-email", note: "raw-contact" },
      delivery: { name: "Pat", note: "raw-delivery" },
      shippingMethod: "x".repeat(400),
      email: "shopper@example.com",
      contactSnapshot: { token: "raw-snapshot" },
      shippingAddress: { note: "raw-address" },
      secret: "leak",
      lines: [{ catalogItemId: "item_hat", quantity: 1 }],
      pricing: { secret: "pricing-raw", merchandiseSubtotal: { currency: "USD", minor: "nope" } },
      total: { currency: "USD", minor: "12.5", note: "raw-total" },
    });

    expect(projected.contact).toEqual({ email: "shopper@example.com" });
    expect(projected.delivery).toBeUndefined();
    expect(projected.shippingMethod).toBeUndefined();
    expect(projected).not.toHaveProperty("email");
    expect(projected).not.toHaveProperty("contactSnapshot");
    expect(projected).not.toHaveProperty("shippingAddress");
    expect(projected).not.toHaveProperty("secret");
    expect(projected).not.toHaveProperty("lines");
    expect(projected).not.toHaveProperty("pricing");
    expect(projected).not.toHaveProperty("total");
    const wire = JSON.stringify(projected);
    expect(wire).not.toContain("raw-contact");
    expect(wire).not.toContain("raw-delivery");
    expect(wire).not.toContain("raw-snapshot");
    expect(wire).not.toContain("raw-address");
    expect(wire).not.toContain("pricing-raw");
    expect(wire).not.toContain("raw-total");
    expect(wire).not.toContain("leak");
  });

  it("keeps all three paid choices on the matching receipt line at Commerce's label limits", () => {
    const selections = ["Edition", "Route", "Format"].map((name) => ({
      optionLabel: name.padEnd(160, "x"), valueLabel: name.padEnd(160, "山"),
    }));
    const order = project({
      state: "paid",
      order: {
        orderId: "order_1",
        receiptId: "rcpt_1",
        lines: [{ catalogItemId: "guide", quantity: 1 }, { catalogItemId: "atlas", quantity: 1 }],
        variantSelections: [{ catalogItemId: "atlas", selections }],
      },
    }).order;
    expect(order?.lines.map((line) => line.variant)).toEqual([
      undefined, selections.map(({ optionLabel, valueLabel }) => `${optionLabel}: ${valueLabel}`).join(" / "),
    ]);
  });

  it("still bounds structured choices and accepts pairs on the line itself", () => {
    const pair = ["Edition", "Winter".padEnd(121, "x")];
    const order = project({
      state: "paid",
      order: {
        orderId: "order_1",
        receiptId: "rcpt_1",
        lines: [
          { catalogItemId: "atlas", quantity: 1, selections: [pair] },
          { catalogItemId: "guide", quantity: 1, selections: [pair, pair, pair, pair] },
          { catalogItemId: "map", quantity: 1, selections: [["Size", "x".repeat(161)]] },
        ],
      },
    }).order;
    expect(order?.lines.map((line) => line.variant)).toEqual([`Edition: ${pair[1]}`, undefined, "Size"]);
  });

  it("keeps normalized contact, delivery, pricing, and total without raw siblings", () => {
    const projected = project({
      state: "paid",
      order: {
        orderId: "order_1",
        receiptId: "rcpt_1",
        lines: [{ catalogItemId: "item_hat", quantity: 1, name: "Hat", unitPrice: { currency: "USD", minor: "1800" } }],
        total: { currency: "USD", minor: "1800" },
      },
      contact: { email: "pat@example.com", note: "raw-note" },
      delivery: {
        name: "Pat Lee",
        line1: "1 Main St",
        city: "Portland",
        region: "OR",
        postalCode: "97205",
        country: "US",
        note: "raw-delivery",
      },
      shippingMethod: "Flat rate",
      email: "other@example.com",
      secret: "leak",
      pricing: {
        merchandiseSubtotal: { currency: "USD", minor: "1800" },
        couponDiscount: { currency: "USD", minor: "0" },
        shipping: { mode: "free", charge: { currency: "USD", minor: "0" }, note: "raw-shipping" },
        finalTotal: { currency: "USD", minor: "1800" },
        secret: "pricing-leak",
      },
      total: { currency: "USD", minor: "1800", note: "raw-total" },
    });

    expect(projected.contact).toEqual({
      email: "pat@example.com",
      delivery: {
        name: "Pat Lee",
        line1: "1 Main St",
        city: "Portland",
        region: "OR",
        postalCode: "97205",
        country: "US",
      },
    });
    expect(projected.delivery).toBeUndefined();
    expect(projected.shippingMethod).toBe("Flat rate");
    expect(projected.pricing).toEqual({
      merchandiseSubtotal: { currency: "USD", minor: "1800" },
      couponDiscount: { currency: "USD", minor: "0" },
      shipping: { mode: "free", charge: { currency: "USD", minor: "0" } },
      finalTotal: { currency: "USD", minor: "1800" },
    });
    expect(projected.total).toEqual({ currency: "USD", minor: "1800" });
    const wire = JSON.stringify(projected);
    expect(wire).not.toContain("raw-note");
    expect(wire).not.toContain("raw-delivery");
    expect(wire).not.toContain("raw-shipping");
    expect(wire).not.toContain("pricing-leak");
    expect(wire).not.toContain("raw-total");
    expect(wire).not.toContain("other@example.com");
    expect(wire).not.toContain("leak");
  });
});
