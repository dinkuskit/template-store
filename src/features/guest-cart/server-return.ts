import { readCommerceCatalogSnapshots } from "../commerce-catalog/index.js";
import { projectGuestCartCatalogSnapshots } from "./present.js";
import { storeHost } from "../store-host/index.js";
import { FORM_ENDED } from "./host-checkout.js";
import { confirmedOrderView, type ConfirmedOrderView } from "./order-view.js";
import { cartKeyId, isPlayground, readCartKey, readServerCart, writeCartCookies, type ServerCartContext } from "./server-cart.js";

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
  | Readonly<{ kind: "unpaid" }>
  /** Authorize.net's form ran out after a declined card. The cart frees itself within about half an hour. */
  | Readonly<{ kind: "form-ended" }>
  /** The checkout was for a payment account the store has replaced, so this cart stays held. */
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
  return {
    kind: "confirming",
    refreshUrl: `/checkout/success?check=${check + 1}`,
    refreshSeconds: CONFIRMING_REFRESH_SECONDS,
  };
}

const NOT_PAID: CheckoutReturn = { kind: "not-paid", redirect: "/checkout?cart_error=NOT_PAID" };

/**
 * What became of the checkout, before the order is read: @dinkuskit/host asks Payments and tells Commerce what it says.
 * Null means it is paid, or there is nothing to ask about, and the cart itself answers.
 */
async function settle(ctx: ServerCartContext): Promise<CheckoutReturn | null> {
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey) return null;
  const settled = await storeHost.settleCheckout({ cartKey });
  switch (settled.status) {
    case "unpaid": return { kind: ctx.url.searchParams.get(FORM_ENDED) === settled.orderId ? "form-ended" : "unpaid" };
    case "ended": return NOT_PAID;
    case "pending":
      if (settled.code === "ACCOUNT_MISMATCH") return { kind: "account-changed", cart: cartKeyId(cartKey) };
      return settled.code === "NO_FORM" ? { kind: "form-ended" } : confirming(ctx.url);
    // A key Commerce doesn't know reads as no cart below.
    case "refused":
    case "paid": return null;
  }
}

/**
 * The thank-you page, worked out on the server from the order itself (template-thank-you-server-20261113). Only an
 * order Commerce made is a receipt; nothing the payment provider adds to the address is ever read. In the playground,
 * reading the cart runs Commerce's own payment check.
 */
export async function loadCheckoutReturn(ctx: ServerCartContext): Promise<CheckoutReturn> {
  const settled = isPlayground(ctx.locals) ? null : await settle(ctx);
  if (settled) return settled;
  const read = await readServerCart(ctx);
  if (!read.ok) return read.error.code === "NO_CART" ? { kind: "no-cart" } : { kind: "unavailable" };
  const checkout = read.checkout;
  if (checkout.state === "paid") {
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
  return isPlayground(ctx.locals) ? { kind: "not-paid", redirect: "/cart?cart_error=NOT_PAID" } : NOT_PAID;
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
