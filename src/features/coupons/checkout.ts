import { visitorIp } from "../playground-checkout/index.js";
import { cartKeyId, readCartKey, trustedStoreOrigin, type ServerCartContext, type ServerCartResult } from "../guest-cart/server-cart.js";
import type { ServerCartPage } from "../guest-cart/server-view.js";
import { askCoupons, couponsInstalled, releaseCoupons, type AddonAnswer, type CouponResult } from "./index.js";
import { couponLines } from "./lines.js";

/** What the coupon box shows: whether it takes codes, each code's result, and what the codes take off. */
export type CouponBox = Readonly<{
  on: boolean;
  results: readonly CouponResult[];
  /** The codes the form keeps: the ones that applied. */
  codes: readonly string[];
  discountMinor: string | null;
  freeShipping: boolean;
  /** A problem with the box itself, such as Coupons not answering. */
  message: string | null;
}>;

export const COUPONS_OFF: CouponBox = { on: false, results: [], codes: [], discountMinor: null, freeShipping: false, message: null };
const UNAVAILABLE = "Discount codes can't be checked right now. Try again, or remove the code to check out without it.";

export async function couponBoxOn(isPlayground: boolean): Promise<CouponBox> {
  return !isPlayground && await couponsInstalled() ? { ...COUPONS_OFF, on: true } : COUPONS_OFF;
}

/**
 * Asks Coupons about the codes for this cart. With `hold`, as checkout starts, each code that applies holds a use
 * for this cart and the answer goes to Commerce; `ok` is false when a code was refused or Coupons did not answer,
 * so checkout waits for the shopper.
 */
export async function checkCoupons(
  ctx: ServerCartContext,
  page: ServerCartPage,
  codes: readonly string[],
  email: string | undefined,
  hold: boolean,
): Promise<Readonly<{ box: CouponBox; answer: AddonAnswer | null; ok: boolean }>> {
  const origin = trustedStoreOrigin(ctx);
  // Only a cart key Commerce just accepted names a cart here, so a foreign or revoked key cannot hold or release uses.
  const cart = page.result.ok ? cartKeyId(readCartKey(ctx.cookies)) : null;
  if (!cart) return { box: { ...COUPONS_OFF, on: true }, answer: null, ok: !codes.length };
  if (!codes.length) {
    if (hold) await releaseCoupons(origin, cart);
    return { box: { ...COUPONS_OFF, on: true }, answer: null, ok: true };
  }
  const lines = await couponLines(page, { runtime: ctx.locals.emdash as never, request: ctx.request });
  const asked = lines ? await askCoupons(origin, {
    cart,
    ...(visitorIp(ctx.request) ? { connection: visitorIp(ctx.request)! } : {}),
    ...(email ? { email } : {}),
    codes,
    lines,
    hold,
  }) : null;
  if (!asked) return { box: { ...COUPONS_OFF, on: true, codes, message: UNAVAILABLE }, answer: null, ok: false };
  const applied = asked.codes.filter((result) => result.ok);
  const discount = applied.reduce((sum, result) => sum + BigInt(result.ok ? result.off : "0"), 0n);
  return {
    box: {
      on: true,
      results: asked.codes,
      codes: applied.map((result) => result.code),
      discountMinor: applied.length ? discount.toString() : null,
      freeShipping: applied.some((result) => result.ok && result.freeShipping),
      message: null,
    },
    answer: asked.answer,
    // Every code asked has its own result, every one applies, and an applying code comes with the answer Commerce
    // prices: anything less waits for the shopper rather than starting checkout without the discount shown.
    ok: asked.codes.length === codes.length && applied.length === codes.length && (!applied.length || asked.answer !== null),
  };
}

/**
 * Gives this Pay's held uses back when the checkout it just started will never take payment. The only word for
 * that is Commerce's own: its start answer for this attempt is `released-retry` naming the attempt as its retry
 * fence (`retryAfter === attemptId`), which Commerce returns only after the attempt is durably released, as
 * when Payments confirms no payment session was created. Every other answer keeps the hold: a payment page or
 * a paid order needs it, `recoverable-failure` may still create its session, and a refused or unavailable
 * start leaves this attempt's outcome unknown. The hold's `ref` goes along so only this attempt's hold is
 * released, and a failed release is left to the hold's own lapse rather than failing checkout.
 * The `ref` is required: without it the call would read as a cart-wide release and could delete a
 * successor hold for this cart (or, with the wrong cart, another cart's). No `ref` releases nothing.
 */
export async function releaseCouponsAfterReleasedCheckout(
  ctx: ServerCartContext,
  page: ServerCartPage,
  answer: AddonAnswer | null,
  started: ServerCartResult,
): Promise<void> {
  if (!answer || typeof answer.ref !== "string" || !answer.ref || !started.ok) return;
  const { state, attemptId, retryAfter } = started.checkout;
  if (state !== "released-retry" || !attemptId || retryAfter !== attemptId) return;
  const cart = page.result.ok ? cartKeyId(readCartKey(ctx.cookies)) : null;
  if (!cart) return;
  await releaseCoupons(trustedStoreOrigin(ctx), cart, answer.ref);
}
