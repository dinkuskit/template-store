import { readCommerceCatalogSnapshots } from "../commerce-catalog/index.js";
import { GUEST_CART_VERSION } from "./intent.js";
import {
  presentGuestCart,
  projectGuestCartCatalogSnapshots,
  type GuestCartCatalogSnapshot,
  type GuestCartView,
} from "./present.js";
import { cartErrorText, cartKeyId, readServerCart, type ServerCartContext, type ServerCartResult } from "./server-cart.js";
import { reviewedCartFingerprint } from "./reviewed-cart.js";

export type ServerCartPage = Readonly<{
  result: ServerCartResult;
  view: GuestCartView;
  snapshots: readonly GuestCartCatalogSnapshot[] | null;
  /** The stamp of the cart as rendered: the checkout form must submit this back to place an order. */
  reviewToken: string;
  /** The checkout attempt can still hold the cart after its payment link stops working. */
  paymentHeld: boolean;
  /** A usable Stripe page to go back to, when Commerce still supplies one. */
  openPayment: string | null;
  notice: string | null;
  error: string | null;
  /** Arrived from the abandoned cart email's stop link: the cart it opened, which the confirmation names. */
  askStop: string | null;
}>;

function paymentHoldsCart(result: ServerCartResult): boolean {
  const checkout = result.checkout;
  return Boolean(checkout?.attemptId && checkout.state !== "paid" && checkout.state !== "released-retry");
}

/** The Stripe page an open payment waits on; only Stripe's own checkout host is ever linked. */
export function openPaymentUrl(result: ServerCartResult): string | null {
  if (!paymentHoldsCart(result)) return null;
  try {
    const url = new URL(result.checkout?.redirectUrl ?? "");
    return url.protocol === "https:" && url.hostname === "checkout.stripe.com" && !url.port && !url.username
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/**
 * Everything /cart and /checkout draw on the server: the cart from Commerce, each line's current name, photo and
 * price from Commerce's catalog, and the notes a plain form redirect leaves in the query.
 */
export async function loadServerCartPage(ctx: ServerCartContext, checkoutAdmitted: boolean): Promise<ServerCartPage> {
  const result = await readServerCart(ctx);
  const lines = result.cart?.lines ?? [];
  let snapshots: GuestCartCatalogSnapshot[] | null = [];
  let snapshotFailed = false;
  if (lines.length) {
    try {
      snapshots = projectGuestCartCatalogSnapshots(await readCommerceCatalogSnapshots(
        lines.map((line) => line.catalogItemId),
        { runtime: ctx.locals.emdash as never, request: ctx.request },
      ));
      snapshotFailed = snapshots === null;
    } catch {
      snapshots = null;
      snapshotFailed = true;
    }
  }
  const view = presentGuestCart({
    intent: { version: GUEST_CART_VERSION, lines: lines.map((line) => ({ id: line.catalogItemId, quantity: line.quantity })) },
    snapshots,
    snapshotFailed,
    checkoutAdmitted,
  });
  const errorCode = ctx.url.searchParams.get("cart_error");
  const added = ctx.url.searchParams.get("added");
  const stop = ctx.url.searchParams.get("stop");
  const unreadable = !result.ok && result.error.code !== "NO_CART";
  return {
    result,
    view,
    snapshots,
    reviewToken: await reviewedCartFingerprint(
      result.cart ?? { lines: [], version: null, expiresAt: 0, itemCount: 0 },
      snapshots ?? [],
    ),
    paymentHeld: paymentHoldsCart(result),
    openPayment: openPaymentUrl(result),
    notice: added && /^\d{1,2}$/u.test(added) ? "Added to your cart."
      : ctx.url.searchParams.has("stopped") ? "Done. You won't get cart reminder emails from this store again." : null,
    askStop: stop && cartKeyId(stop) === stop ? stop : null,
    error: errorCode && /^[A-Z_]{2,40}$/u.test(errorCode)
      ? cartErrorText(errorCode)
      : unreadable ? cartErrorText(result.ok ? "UNAVAILABLE" : result.error.code) : null,
  };
}
