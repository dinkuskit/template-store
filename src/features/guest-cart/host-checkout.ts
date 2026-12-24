import { PAY_PAGE_PATH, type StartCheckoutInput, type StartCheckoutResult } from "@dinkuskit/host";
import type { AddonAnswer } from "../coupons/index.js";
import { checkoutIsOpen, storeHost } from "../store-host/index.js";
import { storeServices } from "../store-host/services.js";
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
  isDemoStore,
  readCartKey,
  releaseUnpaidCoupons,
  rememberHold,
  settleCart,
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
const stop = (code: string): CheckoutStep => ({ ok: false, error: { code, message: cartErrorText(code) } });

/** A checkout that can't go on in this cart: its account was replaced, or it began in the hosted checkout of old. */
export const LEFT_BEHIND: ReadonlySet<string> = new Set(["ACCOUNT_MISMATCH", "NO_LOCK"]);

/** Where the shopper goes next. A checkout nobody can speak for yet goes to the return page, which asks what happened. */
function nextStep(result: StartCheckoutResult): CheckoutStep {
  switch (result.status) {
    case "redirect": {
      const page = stripePageUrl(result.url);
      return page ? go(page) : stop("CHECKOUT_PENDING");
    }
    case "form": return go(PAY_PAGE_PATH);
    case "paid": return go(PAGES.successUrl);
    case "ended": return go(FREE_AGAIN);
    case "unpaid": return go(PAGES.successUrl);
    case "pending":
      if (result.code === "NO_FORM" && result.orderId) return go(`${PAGES.successUrl}?${new URLSearchParams({ [FORM_ENDED]: result.orderId })}`);
      return result.orderId || LEFT_BEHIND.has(result.code) ? go(PAGES.successUrl) : stop("CHECKOUT_PENDING");
    case "refused": return { ok: false, error: startRefusal(result) };
    case "closed": return stop("PAYMENTS_UNAVAILABLE");
  }
}

const saysNobodyPays = (locals: App.Locals) => isDemoStoreNoticeEnabled(readStorefrontProfile(), locals);

/** Opens the payment page, or finds the one already open. `held` names the discount uses this Pay holds. */
async function open(ctx: ServerCartContext, input: Pick<StartCheckoutInput, "cartKey" | "checkout">, held?: string): Promise<StartCheckoutResult> {
  const started = await storeHost.startCheckout({
    ...input,
    ...PAGES,
    ...(saysNobodyPays(ctx.locals) ? { requiredMode: "test" as const } : {}),
  });
  // No page was opened. `pending` is not one of these: nobody knows yet, so its uses stay held.
  if (started.status === "refused" || started.status === "closed" || started.status === "ended") await releaseUnpaidCoupons(ctx, held);
  else if (held) rememberHold(ctx, held);
  return started;
}

/**
 * Takes up the checkout under way. It asks what happened first, so a shopper who has just paid, in another tab or before
 * a notice came, is never sent to pay again.
 */
async function resume(ctx: ServerCartContext, cartKey: string): Promise<StartCheckoutResult> {
  const settled = await settleCart(ctx, cartKey);
  return settled.status === "unpaid" ? open(ctx, { cartKey }) : settled;
}

/** What a checkout starts with besides the saved cart and the shopper's contact. */
export type StartTerms = Readonly<{
  /** The cart the shopper was shown. Commerce locks only that one (template-store#287). */
  reviewToken: string;
  /** The name this Pay holds discount uses under, or null (template-store#282). */
  held: string | null;
  news?: boolean;
  addons?: readonly (AddonAnswer | TaxAnswer)[];
}>;

/** Starts checkout from the saved cart with the shopper's contact. */
export async function startServerCheckout(
  ctx: ServerCartContext,
  contact: GuestCheckoutContact,
  { reviewToken, held, news = false, addons = [] }: StartTerms,
): Promise<CheckoutStep> {
  if (isDemoStore(ctx.locals)) {
    const started = await startPlaygroundCheckout(ctx, contact, news, addons, reviewToken);
    if (!started.ok) return { ok: false, error: started.error };
    if (started.checkout.state === "paid") return go(PAGES.successUrl);
    const payment = openPaymentUrl(started);
    return payment ? go(payment) : stop("CHECKOUT_PENDING");
  }
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey) return stop("NO_CART");
  return nextStep(await open(ctx, { cartKey, checkout: checkoutRequest(contact, news, addons, reviewToken) }, held ?? undefined));
}

/** Goes on with the checkout already under way: to its payment page, or to what became of it. Nothing new is bought. */
export async function continueServerCheckout(ctx: ServerCartContext): Promise<CheckoutStep> {
  const cartKey = readCartKey(ctx.cookies);
  return cartKey ? nextStep(await resume(ctx, cartKey)) : go("/cart");
}

/**
 * This browser lets go of a cart whose checkout can't go on in it (LEFT_BEHIND), and which therefore stays held. `cart` is the one the shopper was shown: another tab may hold a newer cart, which is kept. The next add
 * starts a fresh cart.
 */
export async function leaveReplacedCart(ctx: ServerCartContext, cart: unknown): Promise<void> {
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey || cartKeyId(cartKey) !== cart) return;
  const settled = await settleCart(ctx, cartKey);
  if (settled.status !== "pending" || !LEFT_BEHIND.has(settled.code)) return;
  ctx.cookies.delete(CART_COOKIE, { path: "/" });
  writeCartCookies(ctx, null, 0);
}

/** Back to the checkout page, which says why and still offers to go on. */
const refused = (code: string) => `/checkout?${new URLSearchParams({ cart_error: code })}`;

export type PayPage = Readonly<{ form: Readonly<{ action: string; origin: string; token: string }> }> | Readonly<{ location: string }>;

/** Authorize.net's form for the checkout under way, asked for again on every visit, or where the shopper belongs instead. */
export async function loadPayPage(ctx: ServerCartContext): Promise<PayPage> {
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey || isDemoStore(ctx.locals)) return { location: "/cart" };
  const result = await resume(ctx, cartKey);
  if (result.status !== "form") {
    const next = nextStep(result);
    return { location: next.ok ? next.location : refused(next.error.code) };
  }
  if (!AUTHORIZE_NET_PAGES.has(result.hostedUrl)) {
    console.error("[checkout] the payment form names an address that is not Authorize.net's");
    return { location: refused("PAYMENTS_UNAVAILABLE") };
  }
  return { form: { action: result.hostedUrl, origin: new URL(result.hostedUrl).origin, token: result.formToken } };
}

/**
 * Whether the shopper may start a checkout: the store can take payments, and Commerce is ready for one. A demo or proof
 * storefront says that nobody pays real money, so there a live account keeps checkout closed. A demo store has a switch
 * of its own (DemoCheckout.admission), and only that opens checkout there, whatever its Commerce last said.
 */
export async function acquireCheckoutAdmission({ locals, request }: Pick<ServerCartContext, "locals" | "request">): Promise<GuestCheckoutAdmission> {
  const { isDemoStore: demo, demoCheckout } = storeServices.resolve(locals);
  if (demo) return demoCheckout?.admission(locals) ?? null;
  if (!await checkoutIsOpen()) return null;
  const admission = await acquireGuestCheckoutAdmission({ runtime: locals.emdash as never, request });
  return admission?.mode === "live" && saysNobodyPays(locals) ? null : admission;
}
