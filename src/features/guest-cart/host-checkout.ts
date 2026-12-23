import { PAY_PAGE_PATH, type StartCheckoutResult } from "@dinkuskit/host";
import type { AddonAnswer } from "../coupons/index.js";
import { checkoutIsOpen, storeHost } from "../store-host/index.js";
import { isDemoStoreNoticeEnabled } from "../store-shell/checkout-copy.js";
import { readStorefrontProfile } from "../store-shell/profile.js";
import type { TaxAnswer } from "../tax/index.js";
import { acquireGuestCheckoutAdmission, type GuestCheckoutAdmission } from "./checkout-admission.js";
import type { GuestCheckoutContact } from "./checkout-protocol.js";
import {
  CART_COOKIE,
  cartErrorText,
  cartKeyId,
  checkoutRequest,
  isPlayground,
  readCartKey,
  startPlaygroundCheckout,
  startRefusal,
  writeCartCookies,
  type ServerCartContext,
  type ServerCartError,
} from "./server-cart.js";
import { openPaymentUrl, stripePageUrl } from "./server-view.js";

/*
 * Checkout as the store's pages take it: @dinkuskit/host locks the cart in Commerce, opens the page of the owner's own
 * Stripe or Authorize.net account and records what was paid. The playground's released Commerce still pays through the
 * hosted service.
 */

/** Where the provider sends the shopper. Payments refuses a checkout whose addresses change, so every start names these. */
const PAGES = Object.freeze({ successUrl: "/checkout/success", cancelUrl: "/cart" });
/** Authorize.net's own payment pages, test and live. The form token goes nowhere else. */
const AUTHORIZE_NET_PAGES: ReadonlySet<string> = new Set([
  "https://test.authorize.net/payment/payment",
  "https://accept.authorize.net/payment/payment",
]);
/** The cart is free again and nothing was charged. */
const FREE_AGAIN = "/checkout?cart_error=NOT_PAID";
/** Names the checkout whose Authorize.net form ran out after a declined card, for the return page to say so. */
export const FORM_ENDED = "form_ended";

export type CheckoutStep = Readonly<{ ok: true; location: string }> | Readonly<{ ok: false; error: ServerCartError }>;

const go = (location: string): CheckoutStep => ({ ok: true, location });
const stop = (code: string, message = cartErrorText(code)): CheckoutStep => ({ ok: false, error: { code, message } });
const TRY_AGAIN = "Checkout could not start just now. Try again in a minute.";

/** Where the shopper goes next. A checkout nobody can speak for yet goes to the return page, which asks what happened. */
function nextStep(result: StartCheckoutResult): CheckoutStep {
  switch (result.status) {
    case "redirect": {
      const page = stripePageUrl(result.url);
      return page ? go(page) : stop("CHECKOUT_PENDING", TRY_AGAIN);
    }
    case "form": return go(PAY_PAGE_PATH);
    case "paid": return go(PAGES.successUrl);
    case "ended": return go(FREE_AGAIN);
    case "unpaid": return go(PAGES.successUrl);
    case "pending":
      if (result.code === "NO_FORM" && result.orderId) return go(`${PAGES.successUrl}?${new URLSearchParams({ [FORM_ENDED]: result.orderId })}`);
      return result.orderId ? go(PAGES.successUrl) : stop("CHECKOUT_PENDING", TRY_AGAIN);
    case "refused": return { ok: false, error: startRefusal(result) };
    case "closed": return stop("PAYMENTS_UNAVAILABLE");
  }
}

/** Starts checkout from the saved cart with the shopper's contact. */
export async function startServerCheckout(
  ctx: ServerCartContext,
  contact: GuestCheckoutContact,
  news = false,
  addons: readonly (AddonAnswer | TaxAnswer)[] = [],
): Promise<CheckoutStep> {
  if (isPlayground(ctx.locals)) {
    const started = await startPlaygroundCheckout(ctx, contact, news, addons);
    if (!started.ok) return { ok: false, error: started.error };
    if (started.checkout.state === "paid") return go(PAGES.successUrl);
    const payment = openPaymentUrl(started);
    return payment ? go(payment) : stop("CHECKOUT_PENDING", "Checkout could not start. Try again.");
  }
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey) return stop("NO_CART");
  return nextStep(await storeHost.startCheckout({ cartKey, checkout: checkoutRequest(contact, news, addons), ...PAGES }));
}

/**
 * Goes on with the checkout already under way: to its payment page, or to what became of it. Nothing new is bought.
 * It asks first, so a shopper who has paid in another tab isn't sent to pay again.
 */
export async function continueServerCheckout(ctx: ServerCartContext): Promise<CheckoutStep> {
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey) return go("/cart");
  const settled = await storeHost.settleCheckout({ cartKey });
  return nextStep(settled.status === "unpaid" ? await storeHost.startCheckout({ cartKey, ...PAGES }) : settled);
}

/**
 * This browser lets go of a cart that stays held, because its checkout was for a payment account the store has since
 * replaced. `cart` is the one the shopper was shown: another tab may hold a newer cart, which is kept. The next add
 * starts a fresh cart.
 */
export async function leaveReplacedCart(ctx: ServerCartContext, cart: unknown): Promise<void> {
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey || cartKeyId(cartKey) !== cart) return;
  const settled = await storeHost.settleCheckout({ cartKey });
  if (settled.status !== "pending" || settled.code !== "ACCOUNT_MISMATCH") return;
  ctx.cookies.delete(CART_COOKIE, { path: "/" });
  writeCartCookies(ctx, null, 0);
}

export type PayPage = Readonly<{ form: Readonly<{ action: string; origin: string; token: string }> }> | Readonly<{ location: string }>;

/** Authorize.net's form for the checkout under way, asked for on every visit, or where the shopper belongs instead. */
export async function loadPayPage(ctx: ServerCartContext): Promise<PayPage> {
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey || isPlayground(ctx.locals)) return { location: "/cart" };
  const result = await storeHost.startCheckout({ cartKey, ...PAGES });
  if (result.status !== "form") {
    const next = nextStep(result);
    return { location: next.ok ? next.location : PAGES.successUrl };
  }
  if (!AUTHORIZE_NET_PAGES.has(result.hostedUrl)) {
    console.error("[checkout] the payment form names an address that is not Authorize.net's");
    return { location: PAGES.successUrl };
  }
  return { form: { action: result.hostedUrl, origin: new URL(result.hostedUrl).origin, token: result.formToken } };
}

/**
 * Whether the shopper may start a checkout: the store can take payments, and Commerce is ready for one. A demo or proof
 * storefront says that nobody pays real money, so there a live account keeps checkout closed.
 */
export async function acquireCheckoutAdmission({ locals, request }: Pick<ServerCartContext, "locals" | "request">): Promise<GuestCheckoutAdmission> {
  const inStore = !isPlayground(locals);
  if (inStore && !await checkoutIsOpen()) return null;
  const admission = await acquireGuestCheckoutAdmission({ runtime: locals.emdash as never, request });
  return inStore && admission?.mode === "live" && isDemoStoreNoticeEnabled(readStorefrontProfile(), locals) ? null : admission;
}
