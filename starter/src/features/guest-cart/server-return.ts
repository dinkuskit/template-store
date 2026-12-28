import { readCommerceCatalogSnapshots } from "../commerce-catalog/index.js";
import { projectGuestCartCatalogSnapshots } from "./present.js";
import { paymentTag } from "./server-view.js";
import { FORM_ENDED, LEFT_BEHIND } from "./host-checkout.js";
import { confirmedOrderView, type ConfirmedOrderView } from "./order-view.js";
import { cartKeyId, isDemoStore, readCartKey, readServerCart, settleCart, writeCartCookies, type ServerCartContext } from "./server-cart.js";

/** How many times the confirming page reloads itself before it stops and says so. */
export const CONFIRMING_MAX_CHECKS = 10;
/** Seconds between the confirming page's reloads. */
export const CONFIRMING_REFRESH_SECONDS = 3;

export type CheckoutReturn =
  | Readonly<{ kind: "paid"; order: ConfirmedOrderView }>
  | Readonly<{ kind: "confirming"; refreshUrl: string; refreshSeconds: number }>
  | Readonly<{ kind: "slow" }>
  | Readonly<{ kind: "held" }>
  /** Not paid yet, and the payment page still works. */
  | Readonly<{ kind: "unpaid"; paymentTag: string | null; attemptId?: string | null; cartVersion?: string | null; displayedTotal?: string | null }>
  /** Authorize.net's form ran out after a declined card. The cart frees itself within about half an hour. */
  | Readonly<{ kind: "form-ended"; statusUrl: string }>
  /** The checkout was for a way to pay the store has replaced, so this cart stays held. */
  | Readonly<{ kind: "account-changed"; cart: string | null }>
  | Readonly<{ kind: "not-paid"; redirect: string }>
  | Readonly<{ kind: "no-cart" }>
  | Readonly<{ kind: "unavailable" }>;

function checkNumber(url: URL): number {
  const raw = url.searchParams.get("check") ?? "0";
  return /^\d{1,2}$/u.test(raw) ? Number(raw) : CONFIRMING_MAX_CHECKS;
}

function confirming(url: URL): CheckoutReturn {
  const check = checkNumber(url);
  if (check >= CONFIRMING_MAX_CHECKS) return { kind: "slow" };
  const next = new URLSearchParams({ check: String(check + 1) }), ended = url.searchParams.get(FORM_ENDED);
  if (ended) next.set(FORM_ENDED, ended);
  return {
    kind: "confirming",
    refreshUrl: `/checkout/success?${next}`,
    refreshSeconds: CONFIRMING_REFRESH_SECONDS,
  };
}

/** Checking again keeps naming the checkout, so the page goes on saying why its button would not work. */
const formEnded = (orderId: string): CheckoutReturn =>
  ({ kind: "form-ended", statusUrl: `/checkout/success?${new URLSearchParams({ [FORM_ENDED]: orderId })}` });
const CHANGED: CheckoutReturn = { kind: "not-paid", redirect: "/checkout?cart_error=ATTEMPT_MISMATCH" };
const NOT_PAID: CheckoutReturn = { kind: "not-paid", redirect: "/checkout?cart_error=NOT_PAID" };

/**
 * What became of the checkout, before the order is read: @dinkuskit/host asks Payments and tells Commerce what it says.
 * Null means it is paid, or there is nothing to ask about, and the cart itself answers.
 */
async function settle(ctx: ServerCartContext): Promise<CheckoutReturn | null> {
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey) return null;
  const settled = await settleCart(ctx, cartKey);
  switch (settled.status) {
    case "unpaid": {
      if (ctx.url.searchParams.get(FORM_ENDED) === settled.orderId) return formEnded(settled.orderId);
      const read = await readServerCart(ctx, { readOnly: true }).catch(() => null);
      // A failed second read cannot distinguish a changed payment from this one.
      if (!read?.ok && ctx.url.searchParams.has("for_payment")) return { kind: "unavailable" };
      const attemptId = read?.checkout?.attemptId ?? settled.orderId;
      return {
        kind: "unpaid",
        paymentTag: await paymentTag(attemptId),
        attemptId,
        cartVersion: read?.cart?.version ?? null,
        displayedTotal: (read?.checkout?.frozenTotal ?? read?.checkout?.total)?.minor ?? null,
      };
    }
    // Without an order nothing was under way in this cart, or it ended earlier: the cart below knows which.
    case "ended": return settled.orderId ? NOT_PAID : null;
    case "pending":
      if (LEFT_BEHIND.has(settled.code)) return { kind: "account-changed", cart: cartKeyId(cartKey) };
      return settled.code === "NO_FORM" && settled.orderId ? formEnded(settled.orderId) : confirming(ctx.url);
    // A key Commerce doesn't know reads as no cart below.
    case "refused":
    case "paid": return null;
  }
}

/**
 * The thank-you page, worked out on the server from the order itself (template-thank-you-server-20261113). Only an
 * order Commerce made is a receipt; nothing the payment provider adds to the address is ever read. In a demo store,
 * reading the cart runs Commerce's own payment check.
 */
export async function loadCheckoutReturn(ctx: ServerCartContext): Promise<CheckoutReturn> {
  const demo = isDemoStore(ctx.locals);
  const expected = demo ? null : ctx.url.searchParams.get("for_payment");
  // A status link from a held cart must not silently offer Continue for another one.
  // The cookie alone selects the cart. Check before settlement and again on the answer.
  if (expected !== null) {
    const current = await readServerCart(ctx, { readOnly: true });
    if (!current.ok) return current.error.code === "NO_CART" ? { kind: "no-cart" } : { kind: "unavailable" };
    if (expected !== await paymentTag(current.checkout.attemptId)) {
      return current.checkout.state === "paid" ? { kind: "no-cart" } : CHANGED;
    }
  }
  const settled = demo ? null : await settle(ctx);
  if (settled?.kind === "unpaid" && expected !== null && expected !== settled.paymentTag) return CHANGED;
  if (settled) return settled;
  const read = await readServerCart(ctx);
  if (!read.ok) return read.error.code === "NO_CART" ? { kind: "no-cart" } : { kind: "unavailable" };
  const checkout = read.checkout;
  if (checkout.state === "paid") {
    if (expected !== null && expected !== await paymentTag(checkout.attemptId)) return { kind: "no-cart" };
    const order = confirmedOrderView(checkout);
    if (!order) return { kind: "unavailable" };
    // Commerce reads a paid cart as empty; the next add starts a fresh cart. The key stays so a reload
    // shows this order again.
    writeCartCookies(ctx, null, 0);
    return { kind: "paid", order: await withCatalogThumbnails(ctx, order) };
  }
  if (checkout.state === "pending" && checkout.attemptId) return confirming(ctx.url);
  // A recoverable attempt has neither a confirmed order nor permission to retry checkout.
  if (checkout.state === "recoverable-failure" && checkout.attemptId) return { kind: "held" };
  if (isDemoStore(ctx.locals)) return { kind: "not-paid", redirect: "/cart?cart_error=NOT_PAID" };
  // A cart with no checkout: the one that was paid for may have been replaced by a newer cart in another tab, so nobody
  // is told here that a payment failed.
  return checkout.state === "released-retry" ? NOT_PAID : { kind: "no-cart" };
}

/** Lines whose order record has no photo take the product's current photo, as the old page did. */
async function withCatalogThumbnails(ctx: ServerCartContext, order: ConfirmedOrderView): Promise<ConfirmedOrderView> {
  const missing = [...new Set(order.lines.filter((line) => !line.thumbnail).map((line) => line.id))];
  if (!missing.length) return order;
  try {
    const snapshots = projectGuestCartCatalogSnapshots(await readCommerceCatalogSnapshots(
      missing,
      { runtime: ctx.locals.emdash as never, request: ctx.request },
    ));
    if (!snapshots) return order;
    const byId = new Map(snapshots.map((entry) => [entry.id, entry]));
    return {
      ...order,
      lines: order.lines.map((line) => {
        const found = byId.get(line.id);
        return line.thumbnail || !found?.found || !found.thumbnail ? line : { ...line, thumbnail: found.thumbnail };
      }),
    };
  } catch {
    return order;
  }
}
