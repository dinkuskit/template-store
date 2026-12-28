import { visitorIp } from "@dinkuskit/host";
import { cartKeyId, readCartKey, trustedStoreOrigin, type ServerCartContext } from "../guest-cart/server-cart.js";
import type { ServerCartPage } from "../guest-cart/server-view.js";
import { askCoupons, COUPON_LINE_CATEGORIES_MAX, couponsInstalled, releaseCoupons, type AddonAnswer, type CouponResult } from "./index.js";
import { couponLines } from "./lines.js";

/** What the coupon box shows: whether it takes codes, each code's result, and what the codes take off. */
export type CouponBox = Readonly<{
  on: boolean;
  results: readonly CouponResult[];
  /** Kept for Remove and rechecking, even without savings. */
  codes: readonly string[];
  discountMinor: string | null;
  freeShipping: boolean;
  /** What needs attention before Pay. */
  message: string | null;
}>;

/** Free shipping counts in the announcement but not the Discount row. */
export function couponSavings(results: readonly CouponResult[]) {
  const kept = results.filter(result => result.ok);
  return {
    kept,
    refused: results.filter(result => !result.ok),
    applied: kept.filter(r => BigInt(r.off) > 0n || r.freeShipping).map(r => r.code),
    discounted: kept.filter(r => BigInt(r.off) > 0n).map(r => r.code),
  };
}

export const COUPONS_OFF: CouponBox = { on: false, results: [], codes: [], discountMinor: null, freeShipping: false, message: null };
const UNAVAILABLE = "Discount codes can't be checked right now. Try again, or remove the code to check out without it.";
/**
 * Coupons reports `no_items` when none of the slugs it was sent match the code. A line past the 50-slug wire cap
 * can omit the collection that would have matched, and the ask has no field for the slugs that did not fit, so
 * that miss is an incomplete check. `minimum` is left as Coupons reported it: Coupons reaches `minimum` only
 * after a sent slug has already made a line eligible.
 */
export const INCOMPLETE_COLLECTION_MEMBERSHIP = "incomplete_collection_membership";
export const INCOMPLETE_COLLECTION_MESSAGE =
  "This code is unavailable because a product is in more collections than can be checked. Continue to check out without it.";

export async function couponBoxOn(isDemoStore: boolean): Promise<CouponBox> {
  return !isDemoStore && await couponsInstalled() ? { ...COUPONS_OFF, on: true } : COUPONS_OFF;
}

/** A miss against a shortened collection list is not a refusal for the items in the cart. */
function resultsForShopper(results: readonly CouponResult[], truncated: boolean): CouponResult[] {
  if (!truncated) return [...results];
  return results.map((result): CouponResult => {
    if (result.ok || result.reason !== "no_items") return result;
    return { code: result.code, ok: false, reason: INCOMPLETE_COLLECTION_MEMBERSHIP, message: INCOMPLETE_COLLECTION_MESSAGE };
  });
}

/**
 * The unchecked box that stops Pay from starting a full-price checkout when the posted form carries coupon
 * codes while Coupons is unavailable (template-store#286), or null to go ahead. The shopper keeps the codes,
 * each with a Remove control, and can retry or remove them before paying. An already-open payment proceeds.
 */
export function blockCouponPay(
  parsed: Readonly<{ codes: readonly string[] }> | null,
  boxOn: boolean,
  openPayment: string | null | undefined,
): CouponBox | null {
  if (!parsed || !parsed.codes.length || boxOn || openPayment) return null;
  return { ...COUPONS_OFF, on: true, codes: [...parsed.codes], message: UNAVAILABLE };
}

/**
 * Asks Coupons about the codes for this cart. With `hold`, as checkout starts, each code that applies holds a use
 * and the answer goes to Commerce; `ok` is false when a code was refused, a collection check was incomplete, or
 * Coupons did not answer, so checkout waits for the shopper and nothing stays held. A positive match is kept even when a
 * line's collections were cut to the wire cap, because the collection that matched was among the slugs sent.
 *
 * `held` is the name the uses are held under. Coupons can release only everything held for one `cart` value, so every
 * Pay gets a value of its own, even the same form sent twice: what one gives back is never what another pays with
 * (template-store#282).
 */
export async function checkCoupons(
  ctx: ServerCartContext,
  page: ServerCartPage,
  codes: readonly string[],
  email: string | undefined,
  hold: boolean,
): Promise<Readonly<{ box: CouponBox; answer: AddonAnswer | null; ok: boolean; held: string | null }>> {
  const origin = trustedStoreOrigin(ctx);
  // Only a cart key Commerce just accepted names a cart here, so a foreign or revoked key cannot hold uses.
  const cart = page.result.ok ? cartKeyId(readCartKey(ctx.cookies)) : null;
  if (!cart || !codes.length) return { box: { ...COUPONS_OFF, on: true }, answer: null, ok: !codes.length, held: null };
  const lines = await couponLines(page, { runtime: ctx.locals.emdash as never, request: ctx.request });
  const truncated = lines?.filter((line) => line.truncatedCategories).map((line) => line.item) ?? [];
  if (truncated.length) {
    console.warn("[coupons] a product's published collections pass what a Coupons line can carry; the rest were left off its line", {
      items: truncated, limit: COUPON_LINE_CATEGORIES_MAX, truncatedCategories: true,
    });
  }
  const name = hold ? `${cart}.${crypto.randomUUID()}` : null;
  const asked = lines ? await askCoupons(origin, {
    cart: name ?? cart,
    ...(visitorIp(ctx.request) ? { connection: visitorIp(ctx.request)! } : {}),
    ...(email ? { email } : {}),
    codes,
    lines,
    hold,
  }) : null;
  if (!asked) {
    // Coupons may hold the uses all the same, when only its answer got lost.
    if (name && lines) await releaseCoupons(origin, name);
    return { box: { ...COUPONS_OFF, on: true, codes, message: UNAVAILABLE }, answer: null, ok: false, held: null };
  }
  const results = resultsForShopper(asked.codes, truncated.length > 0);
  const { kept, refused, applied } = couponSavings(results);
  const incomplete = refused.length > 0 && refused.every(r => r.reason === INCOMPLETE_COLLECTION_MEMBERSHIP);
  const discount = kept.reduce((sum, r) => sum + BigInt(r.off), 0n);
  // Pay requires every requested code and the answer Commerce prices, even when all codes saved nothing.
  const allAccepted = !refused.length && kept.length === codes.length;
  const ok = allAccepted && asked.answer !== null;
  const noSavings = allAccepted && !ok && !applied.length;
  if (name && !ok && asked.answer) await releaseCoupons(origin, name);
  return {
    box: {
      on: true,
      results,
      codes: kept.map(r => r.code),
      discountMinor: kept.length ? discount.toString() : null,
      freeShipping: kept.some(r => r.freeShipping),
      message: noSavings ? `Remove ${codes.length === 1 ? "this code" : "these codes"} or try another discount to continue.`
        : incomplete ? INCOMPLETE_COLLECTION_MESSAGE : null,
    },
    answer: asked.answer,
    ok,
    held: ok ? name : null,
  };
}

/**
 * Redraws posted coupon codes without holding a use when Pay stops before Coupons was asked (a contact field
 * error, checkout closed, or Tax unavailable) or after a failed checkout start reloaded the cart (so a concurrent
 * cart change never leaves a stale discount beside the reloaded subtotal). Never rechecks an open or held
 * payment, an empty cart, or a box that already carries a fail-closed message (or results on an un-reloaded cart).
 */
export async function redrawCouponsAfterStop(
  ctx: ServerCartContext,
  page: ServerCartPage,
  typed: Readonly<{ codes: readonly string[]; applying: boolean }> | null,
  coupons: CouponBox,
  email: string | undefined,
  cartReloaded: boolean,
): Promise<CouponBox> {
  if (page.view.empty || page.paymentHeld || page.openPayment) return cartReloaded ? COUPONS_OFF : coupons;
  if (!typed || typed.applying || !typed.codes.length) return coupons;
  if (coupons.message !== null || (!cartReloaded && coupons.results.length > 0)) return coupons;
  return (await checkCoupons(ctx, page, typed.codes, email, false)).box;
}
