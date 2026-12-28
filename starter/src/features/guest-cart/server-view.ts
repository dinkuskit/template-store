import { formatUsdMinor } from "../store-shell/price.js";
import { readCommerceCatalogSnapshots } from "../commerce-catalog/index.js";
import { acquireGuestCheckoutAdmission, type GuestCheckoutAdmission } from "./checkout-admission.js";
import { DEFAULT_CONTACT_REQUIREMENTS, type GuestCheckoutContactRequirements } from "./index.js";
import { GUEST_CART_VERSION } from "./intent.js";
import {
  presentGuestCart,
  projectGuestCartCatalogSnapshots,
  type GuestCartCatalogSnapshot,
  type GuestCartView,
} from "./present.js";
import {
  cartErrorText,
  cartKeyId,
  isDemoStore,
  readCartKey,
  readContactRequirements,
  readServerCart,
  type ServerCartContext,
  type ServerCartResult,
} from "./server-cart.js";

export type OfferView = Readonly<{
  frozenMinor: string | null;
  frozenText: string | null;
  liveText: string | null;
  direction: "equal" | "drop" | "rise" | "unknown";
  continueLabel: string;
  cancelLabel: string;
  priceNote: string | null;
  checking: boolean;
  canCancel: boolean;
  releasedNote: boolean;
}>;

export type ServerCartPage = Readonly<{
  result: ServerCartResult;
  view: GuestCartView;
  snapshots: readonly GuestCartCatalogSnapshot[] | null;
  /** The checkout attempt can still hold the cart after its payment link stops working. */
  paymentHeld: boolean;
  /** The shopper goes on to the open payment through /checkout, which finds its page again or learns that it ended. */
  continuePayment: boolean;
  /** A demo store's open payment: Stripe's page, when Commerce still supplies one. */
  openPayment: string | null;
  notice: string | null;
  error: string | null;
  /** The cart key's public half, which names the cart a form was drawn for. */
  cartId: string | null;
  /** SHA-256 fingerprint of the active attempt, tying Continue to the payment shown in this tab (#405). */
  paymentTag: string | null;
  /** Frozen-offer vs live-estimate display view (D2/D3/D4). */
  offer: OfferView;
  /** Names what this page shows of the cart: its items, prices and shipping rate. Null when Commerce gave no token. */
  reviewToken: string | null;
  /** Arrived from the abandoned cart email's stop link: the cart it opened, which the confirmation names. */
  askStop: string | null;
}>;

/** SHA-256 tag of an attempt id so stale tabs fail closed without exposing internal IDs unnecessarily. */
export async function paymentTag(attemptId: string | null | undefined): Promise<string | null> {
  if (!attemptId) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(attemptId));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A status check can rule out a different payment, never select one. */
export function paymentStatusUrl(tag: string | null, path = "/checkout/success"): string {
  return tag && /^[a-f0-9]{64}$/u.test(tag) ? `${path}${path.includes("?") ? "&" : "?"}for_payment=${tag}` : path;
}

const fmtMoney = (m: Readonly<{ currency: string; minor: string }> | null | undefined) =>
  m && m.currency === "USD" && /^\d+$/u.test(m.minor) ? formatUsdMinor(m.minor) : null;

const fmtHm = (sec: number | null | undefined) => {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return null;
  const d = new Date(sec * 1000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};

function buildOfferView(result: ServerCartResult): OfferView {
  const co = result.checkout;
  const frozen = co ? (co.frozenTotal ?? co.total ?? null) : null;
  const live = co?.liveEstimateTotal ?? null;
  const frozenText = fmtMoney(frozen);
  const liveText = fmtMoney(live);
  const direction: OfferView["direction"] = frozen && live && frozen.currency === live.currency
    ? (BigInt(live.minor) === BigInt(frozen.minor) ? "equal" : BigInt(live.minor) < BigInt(frozen.minor) ? "drop" : "rise")
    : "unknown";
  const lp = co?.lifecyclePhase;
  const checking = Boolean(co?.attemptId && (lp === "preparing" || lp === "in_flight" || lp === "cancelling" || lp === "releasing" || (!lp && co.state === "recoverable-failure")));
  const canCancel = Boolean(co?.attemptId && co.permittedActions?.includes("cancel_checkout"));
  const releasedNote = lp === "released" || co?.state === "released-retry";
  const until = fmtHm(co?.paymentExpiresAt);
  const priceNote = direction === "drop" && liveText
    ? `Prices changed. Current estimate ${liveText}.`
    : direction === "rise" && frozenText && liveText
      ? `Your open payment is still ${frozenText}${until ? ` until ${until}` : ""}. Updating re-prices at current prices (${liveText}).`
      : direction === "unknown" && co?.attemptId && !checking && lp === "open"
        ? "Prices may have changed."
        : null;
  return {
    frozenMinor: frozen?.minor ?? null,
    frozenText,
    liveText,
    direction,
    continueLabel: frozenText ? `Continue to payment — ${frozenText}` : "Continue to payment",
    cancelLabel: direction === "drop" ? "Update to current price (cancels open payment)" : "Update cart (cancels open payment)",
    priceNote,
    checking,
    canCancel,
    releasedNote,
  };
}

function paymentHoldsCart(result: ServerCartResult): boolean {
  const checkout = result.checkout;
  return Boolean(checkout?.attemptId && checkout.state !== "paid" && checkout.state !== "released-retry");
}

/** The Stripe page an open payment waits on. */
export function openPaymentUrl(result: ServerCartResult): string | null {
  return paymentHoldsCart(result) ? stripePageUrl(result.checkout?.redirectUrl) : null;
}

/** Only Stripe's own checkout host is ever linked. */
export function stripePageUrl(address: string | null | undefined): string | null {
  try {
    const url = new URL(address ?? "");
    return url.protocol === "https:" && url.hostname === "checkout.stripe.com" && !url.port && !url.username
      ? url.href
      : null;
  } catch {
    return null;
  }
}

async function buildServerCartPage(
  ctx: ServerCartContext,
  result: ServerCartResult,
  snapshots: readonly GuestCartCatalogSnapshot[] | null,
  snapshotFailed: boolean,
  checkoutAdmitted: boolean,
): Promise<ServerCartPage> {
  const lines = result.cart?.lines ?? [];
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
    cartId: cartKeyId(readCartKey(ctx.cookies)),
    paymentTag: await paymentTag(result.checkout?.attemptId),
    offer: buildOfferView(result),
    reviewToken: (result.ok && result.reviewToken) || null,
    paymentHeld: paymentHoldsCart(result),
    continuePayment: paymentHoldsCart(result) && !isDemoStore(ctx.locals),
    openPayment: isDemoStore(ctx.locals) ? openPaymentUrl(result) : null,
    notice: added && /^\d{1,2}$/u.test(added) ? "Added to your cart."
      : ctx.url.searchParams.has("stopped") ? "Done. You won't get cart reminder emails from this store again." : null,
    askStop: stop && cartKeyId(stop) === stop ? stop : null,
    error: errorCode && /^[A-Z_]{2,40}$/u.test(errorCode)
      ? cartErrorText(errorCode)
      : unreadable ? cartErrorText(result.ok ? "UNAVAILABLE" : result.error.code) : null,
  };
}

/**
 * Everything /cart and /checkout draw on the server: the cart from Commerce, each line's current name, photo and
 * price from Commerce's catalog, and the notes a plain form redirect leaves in the query.
 */
export async function loadServerCartPage(ctx: ServerCartContext, checkoutAdmitted: boolean): Promise<ServerCartPage> {
  const result = await readServerCart(ctx, { readOnly: ctx.request.method === "GET" });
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
  return buildServerCartPage(ctx, result, snapshots, snapshotFailed, checkoutAdmitted);
}

/**
 * Why checkout can't start from the posted form yet, or null: the cart is not the one its `reviewToken` names, because
 * another tab or a new price changed it, and the shopper has to see it first. A $0 order has no payment page to see it
 * on (template-store#287). Commerce compares the token again as it locks the cart, for a change that lands in between.
 */
export function reviewError(page: ServerCartPage, reviewToken: string): string | null {
  // An empty cart says so itself.
  if (page.view.empty) return null;
  if (page.reviewToken) return reviewToken === page.reviewToken ? null : cartErrorText("REVIEWED_CART_MISMATCH");
  // Commerce gave this page no token, so it checks the posted one by itself. Without one, nothing starts.
  return reviewToken ? null : cartErrorText("UNAVAILABLE");
}

export type CheckoutSsrData<TCouponBox> = Readonly<{
  checkoutAdmission: GuestCheckoutAdmission;
  admitted: boolean;
  page: ServerCartPage;
  contactRequirements: GuestCheckoutContactRequirements;
  coupons: TCouponBox;
}>;

/**
 * Loads everything GET/POST /checkout needs before rendering or handling a form post:
 * Commerce checkout admission, the server cart + catalog snapshots, contact phone requirements,
 * and whether the Coupons plugin box is available.
 *
 * Overlaps admission, readServerCart, and loadCouponBox in parallel (wave 1),
 * then loads catalog snapshots and contact requirements (wave 2, only when cart is non-empty).
 */
export async function loadGuestCheckoutSsrData<TCouponBox>(input: Readonly<{
  cartContext: ServerCartContext;
  couponsOff: TCouponBox;
  loadAdmission?: () => Promise<GuestCheckoutAdmission>;
  loadCouponBox: () => Promise<TCouponBox>;
}>): Promise<CheckoutSsrData<TCouponBox>> {
  const { cartContext, couponsOff, loadAdmission, loadCouponBox } = input;

  // Skip the couponBox subrequest when no cart key exists: readServerCart will exit synchronously
  // with NO_CART and coupons will always be couponsOff, so the subrequest is wasted.
  const hasCartKey = Boolean(readCartKey(cartContext.cookies));

  // Wave 1: admission + readServerCart + couponBox in parallel (depth 1 → 15 ms).
  const [admissionSettled, cartSettled, couponSettled] = await Promise.allSettled([
    loadAdmission
      ? loadAdmission()
      : acquireGuestCheckoutAdmission({
          runtime: cartContext.locals.emdash as never,
          request: cartContext.request,
        }).catch(() => null),
    readServerCart(cartContext, { readOnly: cartContext.request.method === "GET" }),
    hasCartKey ? loadCouponBox() : Promise.resolve(couponsOff),
  ]);

  const checkoutAdmission: GuestCheckoutAdmission =
    admissionSettled.status === "fulfilled" ? admissionSettled.value : null;
  const admitted = Boolean(checkoutAdmission);

  const rawResult: ServerCartResult =
    cartSettled.status === "fulfilled"
      ? cartSettled.value
      : { ok: false, error: { code: "UNAVAILABLE", message: cartErrorText("UNAVAILABLE") } };

  const lines = rawResult.cart?.lines ?? [];
  const isPaymentHeld = paymentHoldsCart(rawResult);

  // readinessChecked=true whenever the admission wave ran (even if it returned null/unavailable),
  // so readContactRequirements skips the duplicate readiness subrequest on the admitted=false path.
  const readinessChecked = admissionSettled.status === "fulfilled";

  // Wave 2: catalog snapshots + contactRequirements in parallel.
  // - For admitted=true: contactRequirements is instant (fromReadiness populated) → no extra wave.
  // - For admitted=false non-empty non-held: catalog + callCommerce("prepare") run together,
  //   collapsing what was previously depth 3 (45 ms) in production to depth 2 (30 ms).
  let snapshots: GuestCartCatalogSnapshot[] | null = [];
  let snapshotFailed = false;
  let contactRequirements: GuestCheckoutContactRequirements = DEFAULT_CONTACT_REQUIREMENTS;

  if (lines.length) {
    const [snapSettled, contactSettled] = await Promise.allSettled([
      readCommerceCatalogSnapshots(
        lines.map((line) => line.catalogItemId),
        { runtime: cartContext.locals.emdash as never, request: cartContext.request },
      ),
      !isPaymentHeld
        ? readContactRequirements(cartContext, {
            fromReadiness: checkoutAdmission?.contactRequirements,
            readinessChecked,
          })
        : Promise.resolve(DEFAULT_CONTACT_REQUIREMENTS),
    ]);
    if (snapSettled.status === "fulfilled") {
      snapshots = projectGuestCartCatalogSnapshots(snapSettled.value);
      snapshotFailed = snapshots === null;
    } else {
      snapshots = null;
      snapshotFailed = true;
    }
    if (contactSettled.status === "fulfilled") {
      contactRequirements = contactSettled.value;
    }
  }

  const page = await buildServerCartPage(cartContext, rawResult, snapshots, snapshotFailed, admitted);
  const coupons =
    !page.view.empty && !isPaymentHeld
      ? couponSettled.status === "fulfilled"
        ? couponSettled.value
        : couponsOff
      : couponsOff;

  return { checkoutAdmission, admitted, page, contactRequirements, coupons };
}

export type ShippingCountryOption = Readonly<{ code: string; name: string }>;

/** Shown enabled until Commerce publishes the store's allowed shipping countries. */
export const ENABLED_SHIPPING_COUNTRIES: readonly ShippingCountryOption[] = [
  { code: "US", name: "United States" },
];

/**
 * Resolves the selected delivery country: on a fresh checkout with a single enabled
 * shipping country, pre-select that country; posted/restored form values always win.
 */
export function resolveDeliveryCountry(
  values: Readonly<Record<string, string>> | null | undefined,
  enabledCountries: readonly ShippingCountryOption[] = ENABLED_SHIPPING_COUNTRIES,
): string {
  if (values) return (values["delivery[country]"] ?? "").toUpperCase();
  return enabledCountries.length === 1 ? enabledCountries[0]!.code : "";
}

/**
 * Applies `inputmode="numeric"` only to delivery postal codes when shipping is US-only
 * (keeping `type="text"` for leading-zero ZIPs and ZIP+4); billing and multi-country
 * shipping stay alphanumeric.
 */
export function resolvePostalInputMode(
  kind: "delivery" | "billing",
  enabledCountries: readonly ShippingCountryOption[] = ENABLED_SHIPPING_COUNTRIES,
): "numeric" | undefined {
  return kind === "delivery" && enabledCountries.length === 1 && enabledCountries[0]!.code === "US"
    ? "numeric"
    : undefined;
}
