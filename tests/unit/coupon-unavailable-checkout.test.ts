import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

let askResult: unknown = null;
const askCalls: string[] = [];
vi.mock("../../src/features/coupons/index.js", async (original) => ({
  ...(await original<typeof import("../../src/features/coupons/index.js")>()),
  askCoupons: vi.fn(async () => { askCalls.push("ask"); return askResult; }),
  releaseCoupons: vi.fn(async () => {}),
}));
vi.mock("../../src/features/coupons/lines.js", () => ({ couponLines: vi.fn(async () => [{ item: "mug", product: "mug", price: "1800", quantity: 1, sale: false, categories: [] }]) }));

const { blockCouponPay, checkCoupons } = await import("../../src/features/coupons/checkout.js");
const { readCouponForm } = await import("../../src/features/coupons/index.js");

const form = (entries: [string, string][]) => {
  const data = new FormData();
  for (const [name, value] of entries) data.append(name, value);
  return data;
};
const ctx = {
  locals: {}, request: new Request("https://store.example/checkout", { method: "POST" }), url: new URL("https://store.example/checkout"),
  cookies: { get: (name: string) => (name === "dk_cart" ? { value: "cap-mine." + "s".repeat(64) } : undefined) },
} as never;
const page = { result: { ok: true, cart: { lines: [{ catalogItemId: "mug", quantity: 1 }] } } } as never;
const field25 = { code: "FIELD25", ok: true, off: "500", freeShipping: false };
const priced = { from: "dinkus-coupons", ref: "h_1.c_2", codes: ["FIELD25"], lines: [{ item: "mug", price: "1800", qty: 1, off: "500" }] };

/**
 * The checkout page's Pay sequence, as src/pages/checkout/index.astro runs it: parse the posted coupon
 * fields, ask for the box that stops Pay when codes were submitted while Coupons is unavailable, skip the
 * coupon recheck entirely when resuming an already-open payment, and only start checkout when nothing
 * blocks it. The starts list stands in for startServerCheckout and counts attempts.
 */
async function paySequence(
  typed: ReturnType<typeof readCouponForm>,
  boxOn: boolean,
  openPayment: string | null,
  email = "shopper@example.test",
) {
  const starts: unknown[] = [];
  const blocked = blockCouponPay(typed, boxOn, openPayment);
  if (blocked) return { status: 422, blocked, starts, checked: null };
  const checked = !openPayment ? await checkCoupons(ctx, page, typed.codes, email, true) : null;
  const started = checked && !checked.ok ? null : (starts.push(checked?.answer ? [checked.answer] : []), true);
  return { status: started ? 303 : 422, blocked: null, starts, checked };
}

describe("Pay with discount codes while Coupons is unavailable (#286)", () => {
  beforeEach(() => { askCalls.length = 0; });

  it("stops Pay, keeps the code unchecked, and starts no payment", async () => {
    askResult = null;
    const typed = readCouponForm(form([["coupon", "FIELD25"], ["email", "shopper@example.test"]]));
    const outcome = await paySequence(typed, false, null);
    expect(outcome.status).toBe(422);
    expect(outcome.starts).toEqual([]);
    expect(askCalls).toEqual([]);
    expect(outcome.blocked?.codes).toEqual(["FIELD25"]);
    expect(outcome.blocked?.results).toEqual([]);
    expect(outcome.blocked?.discountMinor).toBeNull();
    expect(outcome.blocked?.message).toMatch(/can't be checked right now/);
    expect(outcome.blocked?.message).toMatch(/remove the code to check out without it/);
    // The unchecked codes still get a Remove control in the checkout template.
    const checkoutAstro = readFileSync("src/features/guest-cart/GuestCheckout.astro", "utf8");
    expect(checkoutAstro).toContain("data-guest-cart-coupon-unchecked");
    expect(checkoutAstro).toContain("couponRemove");
  });

  it("keeps a code typed into the box, though no Apply was pressed", async () => {
    askResult = null;
    const typed = readCouponForm(form([["couponCode", "FIELD25"]]));
    const blocked = blockCouponPay(typed, false, null);
    expect(blocked?.codes).toEqual(["FIELD25"]);
  });

  it("goes ahead when Coupons answered every code, so Pay succeeds discounted", async () => {
    askResult = { codes: [field25], answer: priced };
    const typed = readCouponForm(form([["coupon", "FIELD25"]]));
    const outcome = await paySequence(typed, true, null);
    expect(outcome.blocked).toBeNull();
    expect(outcome.starts).toEqual([[priced]]);
    expect(outcome.status).toBe(303);
  });

  it("explicit Remove while unavailable clears the code, starts nothing, and a later no-code Pay succeeds at full price", async () => {
    askResult = null;
    const removed = readCouponForm(form([["coupon", "FIELD25"], ["couponRemove", "FIELD25"]]));
    expect(removed.codes).toEqual([]);
    expect(removed.applying).toBe(true);
    const redraw = await checkCoupons(ctx, page, removed.codes, "shopper@example.test", false);
    expect(redraw.ok).toBe(true);
    const laterTyped = readCouponForm(form([["email", "shopper@example.test"]]));
    const later = await paySequence(laterTyped, false, null);
    expect(later.blocked).toBeNull();
    expect(later.starts).toEqual([[]]);
    expect(later.status).toBe(303);
  });

  it("no-code checkout while unavailable goes ahead normally", async () => {
    askResult = null;
    const typed = readCouponForm(form([["email", "shopper@example.test"]]));
    const outcome = await paySequence(typed, false, null);
    expect(outcome.blocked).toBeNull();
    expect(outcome.starts).toEqual([[]]);
    expect(outcome.status).toBe(303);
  });

  it("resuming an already-open payment skips coupon revalidation and reaches checkout, even with FIELD25 on a stale form while Coupons is unavailable", async () => {
    askResult = null;
    const typed = readCouponForm(form([["coupon", "FIELD25"], ["email", "shopper@example.test"]]));
    const outcome = await paySequence(typed, false, "https://checkout.example/pay/c1");
    expect(outcome.blocked).toBeNull();
    // No coupon refusal: Coupons is never asked, so its unavailability cannot block the resume.
    expect(outcome.checked).toBeNull();
    expect(askCalls).toEqual([]);
    // The ordinary checkout/resume path runs exactly once, with no fresh coupon answer.
    expect(outcome.starts).toEqual([[]]);
    expect(outcome.status).toBe(303);
  });

  it("without an open payment, the same stale FIELD25 form while Coupons is unavailable still blocks before checkout starts", async () => {
    askResult = null;
    const typed = readCouponForm(form([["coupon", "FIELD25"], ["email", "shopper@example.test"]]));
    const outcome = await paySequence(typed, false, null);
    expect(outcome.status).toBe(422);
    expect(outcome.starts).toEqual([]);
    expect(askCalls).toEqual([]);
    expect(outcome.blocked?.codes).toEqual(["FIELD25"]);
  });

  it("without submitted codes there is nothing to block", () => {
    expect(blockCouponPay(null, false, null)).toBeNull();
    expect(blockCouponPay(readCouponForm(form([])), false, null)).toBeNull();
    expect(blockCouponPay(readCouponForm(form([["coupon", "FIELD25"]])), true, null)).toBeNull();
  });

  it("the checkout page always parses coupon fields and blocks before it starts payment", () => {
    const pageAstro = readFileSync("src/pages/checkout/index.astro", "utf8");
    expect(pageAstro).toContain("const typed = form ? readCouponForm(form) : null;");
    expect(pageAstro.indexOf("blockCouponPay(")).toBeGreaterThan(-1);
    expect(pageAstro.indexOf("startServerCheckout(")).toBeGreaterThan(pageAstro.indexOf("blockCouponPay("));
    expect(pageAstro).toContain("if (!typed?.applying) Astro.response.status = 422;");
  });

  it("the checkout page skips the Pay recheck when an open payment is being resumed", () => {
    const pageAstro = readFileSync("src/pages/checkout/index.astro", "utf8");
    // The holding recheck on the Pay path is gated on there being no open payment to resume.
    expect(pageAstro).toContain("const checked = typed && !page.openPayment ? await checkCoupons(cartContext, page, typed.codes, read.contact.email, true) : null;");
    // The redraw after a stopped Pay likewise never rechecks codes for an open payment.
    expect(pageAstro).toContain("typed.codes.length && !page.openPayment && !coupons.results.length");
    // A skipped recheck falls through to the ordinary checkout/resume start with no coupon answer.
    expect(pageAstro.indexOf("startServerCheckout(")).toBeGreaterThan(pageAstro.indexOf("const checked = typed && !page.openPayment"));
  });
});
