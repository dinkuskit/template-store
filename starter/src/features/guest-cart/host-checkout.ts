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
  startDemoCheckout,
  startRefusal,
  writeCartCookies,
  type ServerCartContext,
  type ServerCartError,
} from "./server-cart.js";
import { openPaymentUrl, stripePageUrl } from "./server-view.js";

/*
 * Checkout as the store's pages take it: @dinkuskit/host locks the cart in Commerce, opens the page of the owner's own
 * Stripe or Authorize.net account and records what was paid. A demo store starts its checkout elsewhere
 * (startDemoCheckout in server-cart.ts).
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

/** Authorize.net AcceptUI.js script URLs by mode. */
export const ACCEPT_UI_SCRIPTS: Readonly<Record<"test" | "live", string>> = Object.freeze({
  test: "https://jstest.authorize.net/v3/AcceptUI.js",
  live: "https://js.authorize.net/v3/AcceptUI.js",
});
/** Closed D12 conflict HTTP status codes. */
export const CHECKOUT_CONFLICT_STATUS = Object.freeze({
  ALREADY_PAID: 409,
  ATTEMPT_MISMATCH: 409,
  PAYMENT_IN_FLIGHT: 409,
  CANCEL_IN_PROGRESS: 409,
  CHECKOUT_FROZEN: 409,
  PAYMENT_HELD: 409,
  COUPON_WINDOW_TOO_SHORT: 409,
  PROVIDER_UNAVAILABLE: 503,
  INVENTORY_ENGINE_UNBOUND: 503,
  INVENTORY_ENGINE_UNHEALTHY: 503,
} as const);
export type CheckoutConflictCode = keyof typeof CHECKOUT_CONFLICT_STATUS;
export const CHECKOUT_ERROR_PRECEDENCE: readonly CheckoutConflictCode[] = Object.freeze([
  "ALREADY_PAID",
  "ATTEMPT_MISMATCH",
  "PAYMENT_IN_FLIGHT",
  "CANCEL_IN_PROGRESS",
  "CHECKOUT_FROZEN",
  "PAYMENT_HELD",
  "COUPON_WINDOW_TOO_SHORT",
  "PROVIDER_UNAVAILABLE",
  "INVENTORY_ENGINE_UNBOUND",
  "INVENTORY_ENGINE_UNHEALTHY",
]);
export const isConflictCode = (code: unknown): code is CheckoutConflictCode =>
  typeof code === "string" && Object.hasOwn(CHECKOUT_CONFLICT_STATUS, code);
export function pickCheckoutConflict(codes: readonly CheckoutConflictCode[]): CheckoutConflictCode {
  for (const c of CHECKOUT_ERROR_PRECEDENCE) if (codes.includes(c)) return c;
  return "PROVIDER_UNAVAILABLE";
}

export type CheckoutBinding = Readonly<{
  expectedAttemptId: string | null;
  expectedCartVersion: string | null;
  idempotencyKey: string;
  displayedTotal?: string;
}>;
export type CheckoutConflictStep = Readonly<{
  ok: false;
  httpStatus: 409 | 503;
  code: CheckoutConflictCode;
  attemptId: string | null;
  cartVersion: string | null;
  earliestVerificationAt?: string;
  retryAfterSeconds?: number;
  retryGuidance: string;
  error: ServerCartError;
}>;
export type CheckoutStep =
  | Readonly<{ ok: true; location: string }>
  | CheckoutConflictStep
  | Readonly<{ ok: false; error: ServerCartError }>;

const go = (location: string): CheckoutStep => ({ ok: true, location });
const stop = (code: string): CheckoutStep => ({ ok: false, error: { code, message: cartErrorText(code) } });
const conflictStep = (c: {
  code: CheckoutConflictCode;
  httpStatus?: 409 | 503;
  attemptId?: string | null;
  cartVersion?: string | null;
  earliestVerificationAt?: string;
  retryAfterSeconds?: number;
  retryGuidance?: string;
}): CheckoutConflictStep => ({
  ok: false,
  httpStatus: c.httpStatus ?? CHECKOUT_CONFLICT_STATUS[c.code],
  code: c.code,
  attemptId: c.attemptId ?? null,
  cartVersion: c.cartVersion ?? null,
  ...(c.earliestVerificationAt ? { earliestVerificationAt: c.earliestVerificationAt } : {}),
  ...(c.code === "PROVIDER_UNAVAILABLE" ? { retryAfterSeconds: c.retryAfterSeconds ?? 5 } : {}),
  retryGuidance: c.retryGuidance ?? cartErrorText(c.code),
  error: { code: c.code, message: cartErrorText(c.code) },
});

/** Runtime-feature-detected Wave 1B `@dinkuskit/host` surface (keeps published `0.1.0` compiling cleanly). */
type AcceptUiHostResult = {
  status: "accept_ui";
  orderId: string;
  attemptId: string;
  mode: "test" | "live";
  acceptUi: { apiLoginId: string; clientKey: string; scriptUrl: string };
};
type ConflictHostResult = {
  status: "conflict";
  httpStatus: 409 | 503;
  code: CheckoutConflictCode;
  attemptId: string | null;
  cartVersion: string | null;
  earliestVerificationAt?: string;
  retryAfterSeconds?: number;
  retryGuidance: string;
};
type AnyStartResult = StartCheckoutResult | AcceptUiHostResult | ConflictHostResult;
type UnlockedHostApi = {
  cancelCheckout?: (input: {
    cartKey: string;
    attemptId: string;
    cartVersion: string | null;
    idempotencyKey: string;
    couponRef?: string;
    inventoryRef?: string;
  }) => Promise<{ status: "released"; orderId: string | null; attemptId: string } | ConflictHostResult>;
  submitPayment?: (input: {
    cartKey: string;
    attemptId: string;
    submissionId: string;
    cartVersion: string | null;
    idempotencyKey: string;
    displayedTotal: string;
    opaqueData: { dataDescriptor: string; dataValue: string };
  }) => Promise<{ status: "declined"; orderId: string | null; attemptId: string; code: "CARD_DECLINED"; message: string } | AnyStartResult>;
};
const unlockedHost = () => storeHost as unknown as UnlockedHostApi;

/** A checkout that can't go on in this cart: its account was replaced, or it began in the hosted checkout of old. */
export const LEFT_BEHIND: ReadonlySet<string> = new Set(["ACCOUNT_MISMATCH", "NO_LOCK"]);

/** Where the shopper goes next. A checkout nobody can speak for yet goes to the return page, which asks what happened. */
function nextStep(result: AnyStartResult): CheckoutStep {
  switch (result.status) {
    case "redirect": {
      const page = stripePageUrl(result.url);
      return page ? go(page) : stop("CHECKOUT_PENDING");
    }
    case "accept_ui":
    case "form": return go(PAY_PAGE_PATH);
    case "conflict": return conflictStep(result);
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
async function open(
  ctx: ServerCartContext,
  input: Pick<StartCheckoutInput, "cartKey" | "checkout"> & { binding?: CheckoutBinding },
  held?: string,
): Promise<AnyStartResult> {
  const started = await storeHost.startCheckout({
    ...input,
    ...PAGES,
    ...(saysNobodyPays(ctx.locals) ? { requiredMode: "test" as const } : {}),
  } as StartCheckoutInput) as AnyStartResult;
  if (started.status === "refused" || started.status === "closed" || started.status === "ended") {
    await releaseUnpaidCoupons(ctx, held);
  } else if (started.status === "conflict") {
    // Remember first so later recovery still knows this hold if Commerce currently has an active attempt or is unreachable;
    // releaseUnpaidCoupons checks Commerce before returning uses.
    if (held) {
      rememberHold(ctx, held);
      await releaseUnpaidCoupons(ctx, held);
    }
  } else if (held) {
    rememberHold(ctx, held);
  }
  return started;
}

/**
 * Takes up the checkout under way. It asks what happened first, so a shopper who has just paid, in another tab or before
 * a notice came, is never sent to pay again.
 */
async function resume(ctx: ServerCartContext, cartKey: string, binding?: CheckoutBinding): Promise<AnyStartResult> {
  const settled = await settleCart(ctx, cartKey);
  return settled.status === "unpaid" ? open(ctx, { cartKey, ...(binding ? { binding } : {}) }) : settled;
}

/** What a checkout starts with besides the saved cart and the shopper's contact. */
export type StartTerms = Readonly<{
  /** The cart the shopper was shown. Commerce locks only that one (template-store#287). */
  reviewToken: string;
  /** The name this Pay holds discount uses under, or null (template-store#282). */
  held: string | null;
  news?: boolean;
  addons?: readonly (AddonAnswer | TaxAnswer)[];
  binding?: CheckoutBinding;
}>;

/** Starts checkout from the saved cart with the shopper's contact. */
export async function startServerCheckout(
  ctx: ServerCartContext,
  contact: GuestCheckoutContact,
  { reviewToken, held, news = false, addons = [], binding }: StartTerms,
): Promise<CheckoutStep> {
  if (isDemoStore(ctx.locals)) {
    const started = await startDemoCheckout(ctx, contact, news, addons, reviewToken);
    if (!started.ok) return { ok: false, error: started.error };
    if (started.checkout.state === "paid") return go(PAGES.successUrl);
    const payment = openPaymentUrl(started);
    return payment ? go(payment) : stop("CHECKOUT_PENDING");
  }
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey) return stop("NO_CART");
  return nextStep(await open(ctx, { cartKey, checkout: checkoutRequest(contact, news, addons, reviewToken), ...(binding ? { binding } : {}) }, held ?? undefined));
}

/** Goes on with the checkout already under way: to its payment page, or to what became of it. Nothing new is bought. */
export async function continueServerCheckout(ctx: ServerCartContext, binding?: CheckoutBinding): Promise<CheckoutStep> {
  const cartKey = readCartKey(ctx.cookies);
  return cartKey ? nextStep(await resume(ctx, cartKey, binding)) : go("/cart");
}

/** Cancels an open unpaid attempt without editing the cart; fails closed when the host lacks cancellation. */
export async function cancelServerCheckout(
  ctx: ServerCartContext,
  input: Readonly<{ attemptId: string; cartVersion: string | null; idempotencyKey: string; couponRef?: string; inventoryRef?: string }>,
): Promise<CheckoutStep> {
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey) return stop("NO_CART");
  const cancel = unlockedHost().cancelCheckout;
  if (typeof cancel !== "function") {
    return conflictStep({ code: "PAYMENT_HELD", attemptId: input.attemptId, cartVersion: input.cartVersion });
  }
  const res = await cancel({ cartKey, ...input });
  if (res.status === "released") {
    await releaseUnpaidCoupons(ctx);
    return go("/cart");
  }
  return conflictStep(res);
}

export type SubmitAcceptUiResult =
  | Readonly<{ ok: true; status: "paid" | "pending"; redirect: string }>
  | Readonly<{ ok: false; status: "declined"; httpStatus: 422; code: "CARD_DECLINED"; message: string }>
  | CheckoutConflictStep
  | Readonly<{ ok: false; httpStatus: 503; code: string; error: ServerCartError }>;

/** Submits an Authorize.net AcceptUI.js opaqueData nonce through `@dinkuskit/host`. Never logs or echoes `dataValue`. */
export async function submitAcceptUiPayment(
  ctx: ServerCartContext,
  input: Readonly<{
    attemptId: string;
    submissionId: string;
    cartVersion: string | null;
    idempotencyKey: string;
    displayedTotal: string;
    opaqueData: { dataDescriptor: string; dataValue: string };
  }>,
): Promise<SubmitAcceptUiResult> {
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey) return conflictStep({ code: "ATTEMPT_MISMATCH", attemptId: input.attemptId, cartVersion: input.cartVersion });
  const submit = unlockedHost().submitPayment;
  if (typeof submit !== "function") {
    return conflictStep({ code: "PAYMENT_HELD", attemptId: input.attemptId, cartVersion: input.cartVersion });
  }
  const res = await submit({ cartKey, ...input });
  if (res.status === "paid") return { ok: true, status: "paid", redirect: PAGES.successUrl };
  if (res.status === "declined") return { ok: false, status: "declined", httpStatus: 422, code: "CARD_DECLINED", message: res.message };
  if (res.status === "conflict") return conflictStep(res);
  if (res.status === "pending") return { ok: true, status: "pending", redirect: PAGES.successUrl };
  return conflictStep({ code: "PROVIDER_UNAVAILABLE", attemptId: input.attemptId, cartVersion: input.cartVersion });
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

export type AcceptUiPage = Readonly<{
  attemptId: string;
  mode: "test" | "live";
  apiLoginId: string;
  clientKey: string;
  scriptUrl: string;
  scriptOrigin: string;
  connectOrigin: string;
}>;
export type PayPage =
  | Readonly<{ acceptUi: AcceptUiPage }>
  | Readonly<{ form: Readonly<{ action: string; origin: string; token: string }> }>
  | Readonly<{ location: string }>;

/** Shared JSON response for D12 409/503 conflicts (preserves `Retry-After` on 503 and `earliestVerificationAt`). */
export function conflictJsonResponse(
  conflict: Readonly<{
    httpStatus: 409 | 503;
    code: string;
    attemptId: string | null;
    cartVersion: string | null;
    earliestVerificationAt?: string;
    retryAfterSeconds?: number;
    retryGuidance: string;
  }>,
): Response {
  const retryAfter = conflict.httpStatus === 503 && conflict.retryAfterSeconds ? String(conflict.retryAfterSeconds) : undefined;
  return Response.json({
    ok: false,
    code: conflict.code,
    attemptId: conflict.attemptId,
    cartVersion: conflict.cartVersion,
    ...(conflict.earliestVerificationAt ? { earliestVerificationAt: conflict.earliestVerificationAt } : {}),
    retryGuidance: conflict.retryGuidance,
  }, { status: conflict.httpStatus, headers: { "Cache-Control": "no-store", ...(retryAfter ? { "Retry-After": retryAfter } : {}) } });
}

/** Keeps failed HTML payment POSTs from redirecting away and losing their status, headers, or error copy. */
export function resolvePayPageMode(
  submitError: Readonly<{ code: string }> | null,
  page: PayPage | null,
): { kind: "accept_ui"; acceptUi: AcceptUiPage } | { kind: "form"; form: Readonly<{ action: string; origin: string; token: string }> } | { kind: "error" } | { kind: "redirect"; location: string } {
  if (page && "acceptUi" in page) return { kind: "accept_ui", acceptUi: page.acceptUi };
  if (submitError) return { kind: "error" };
  if (page && "form" in page) return { kind: "form", form: page.form };
  return { kind: "redirect", location: page?.location ?? "/cart" };
}

/** Authorize.net's AcceptUI.js lightbox or legacy hosted form for the checkout under way. */
export async function loadPayPage(ctx: ServerCartContext): Promise<PayPage> {
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey || isDemoStore(ctx.locals)) return { location: "/cart" };
  const result = await resume(ctx, cartKey);
  if (result.status === "accept_ui") {
    if (result.acceptUi.scriptUrl !== ACCEPT_UI_SCRIPTS[result.mode]) {
      return { location: refused("PAYMENTS_UNAVAILABLE") };
    }
    return {
      acceptUi: {
        attemptId: result.attemptId,
        mode: result.mode,
        apiLoginId: result.acceptUi.apiLoginId,
        clientKey: result.acceptUi.clientKey,
        scriptUrl: result.acceptUi.scriptUrl,
        scriptOrigin: new URL(result.acceptUi.scriptUrl).origin,
        connectOrigin: result.mode === "live" ? "https://api.authorize.net" : "https://apitest.authorize.net",
      },
    };
  }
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
