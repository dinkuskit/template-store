import { callPlugin, type HostRuntime } from "./call.ts";
import { isRecord, isText, readLock, type CheckoutLock } from "./contract.ts";
import { ensureHostReady, readPaymentAccount, siteOrigin, type HostReadiness } from "./handshake.ts";
import { syncHostProofKey } from "./proof-key.ts";
import { isEnding, isReleased, readAttempt, reportSession, settleAttempt, type Outcome } from "./settle.ts";

/** The header Commerce reads the shopper's cart key from. */
const CART_KEY_HEADER = "x-commerce-guest-capability";

export interface StartCheckoutInput {
  /** The shopper's cart key, from the store's HttpOnly cookie. */
  cartKey: string;
  /**
   * What Commerce's add-ons door takes: `contact`, `addons`, `news`, `reviewToken`. Left out, it takes up the checkout
   * already under way: after a lost answer, and on every visit to Authorize.net's pay page.
   */
  checkout?: Readonly<Record<string, unknown>>;
  /** Pages of this store the provider sends the shopper back to, without a `#` part. */
  successUrl: string;
  cancelUrl: string;
  /** When set (for example on a proof/demo storefront), refuse live payment accounts and live locks before provider I/O. */
  requiredMode?: "test";
}

export type StartCheckoutResult =
  /** Send the shopper to Stripe's page. */
  | { status: "redirect"; orderId: string; url: string }
  /**
   * Authorize.net: from the store's own pay page (`payPage`), post `formToken` as the form field `token` to `hostedUrl`.
   * A full page, never a frame. Start again on every visit to that page.
   */
  | { status: "form"; orderId: string; payPage: string; hostedUrl: string; formToken: string }
  /** Nothing is left to pay: the order was free or is paid. `checkout` is Commerce's projection, when it gave one. */
  | { status: "paid"; orderId: string | null; checkout: unknown }
  /** The checkout ended unpaid and the cart is free again. Show the checkout form; nothing is started for the shopper unasked. */
  | { status: "ended"; orderId: string | null }
  /** Coming back only: not paid, and the payment page can still be used. Start again, without `checkout`, to go on to it. */
  | { status: "unpaid"; orderId: string }
  /** Not known yet, and nothing was lost: the schedule goes on with it. Show "try again in a minute"; starting again is safe. */
  | { status: "pending"; orderId: string | null; code: string }
  /** Commerce refused; `message` is worded for the shopper. */
  | { status: "refused"; code: string; message: string }
  /** The store can't take payments now. `readiness.code` says why, for the owner. */
  | { status: "closed"; readiness: HostReadiness };

type Settled = Exclude<StartCheckoutResult, { status: "redirect" | "form" | "closed" }>;
type Locked = { lock: CheckoutLock } | { result: Settled };

/** Locks the cart, or gives back the lock it has. */
async function lockCheckout(runtime: HostRuntime, origin: string, cartKey: string, checkout: Readonly<Record<string, unknown>>): Promise<Locked> {
  const answer = await callPlugin(runtime, "commerce", "checkout/addons/start", {
    origin, body: checkout, headers: { origin, "sec-fetch-site": "same-origin", [CART_KEY_HEADER]: cartKey },
  });
  if (!answer.ok) return { result: { status: "pending", orderId: null, code: answer.code } };
  const { ok, error, checkout: projection, lock } = isRecord(answer.data) ? answer.data : {};
  if (ok !== true) {
    // Asked for the checkout under way, Commerce answers this when there is none: it ended, or none was started.
    if (Object.keys(checkout).length === 0 && isRecord(error) && error.code === "INVALID_CART") return { result: { status: "ended", orderId: null } };
    return isRecord(error) && isText(error.code) && isText(error.message)
      ? { result: { status: "refused", code: error.code, message: error.message } }
      : { result: { status: "pending", orderId: null, code: "UNEXPECTED_ANSWER" } };
  }
  if (lock !== undefined) {
    const read = readLock(lock);
    return read ? { lock: read } : { result: { status: "pending", orderId: null, code: "UNEXPECTED_ANSWER" } };
  }
  // No lock: there was nothing to pay, or it is paid, or it has ended.
  const { state, order } = isRecord(projection) ? projection : {};
  if (state === "paid") return { result: { status: "paid", orderId: isRecord(order) && isText(order.orderId) ? order.orderId : null, checkout: projection } };
  // One opened by a Commerce from before the lock, through the old relay, is `NO_LOCK` as well: its page may still take
  // money, but Commerce makes no order of that, so nobody is sent there.
  return { result: state === "released-retry" ? { status: "ended", orderId: null } : { status: "pending", orderId: null, code: "NO_LOCK" } };
}

/** Whether Payments now has another account than the one a checkout was locked to. */
async function otherAccount(runtime: HostRuntime, lock: CheckoutLock): Promise<boolean> {
  const saved = await readPaymentAccount(runtime);
  return saved.state === "saved" && (["provider", "mode", "merchantAccountId"] as const).some((part) => saved.account[part] !== lock[part]);
}

const unsettled = (outcome: Outcome | undefined) => (outcome === "review" ? "PAYMENT_REVIEW" : "PAYMENT_UNKNOWN");

/** Checked before Commerce locks the cart: anywhere else would lose a paying shopper, and Payments refuses the rest. */
function storeUrl(path: string, origin: string): string {
  const url = new URL(path, origin);
  if (url.origin !== origin || url.username || url.password || url.href.includes("#") || url.href.length > 2000) {
    throw new Error("BAD_RETURN_URL: the shopper has to come back to a page of this store, without a # part.");
  }
  return url.href;
}

/**
 * Records what Payments knows of a checkout, then reads the cart back. Only Commerce says that an order is paid: a
 * payment it put in review stays `pending` here, whatever the provider says.
 */
async function afterPayment(runtime: HostRuntime, origin: string, cartKey: string, lock: CheckoutLock): Promise<Settled> {
  const { orderId, payment: { attemptId } } = lock;
  const { attempt, code, refused } = await settleAttempt(runtime, attemptId);
  // Payments never heard of it, and the account it was locked to is gone: starting again could only be refused.
  if (code === "UNKNOWN_ATTEMPT" && await otherAccount(runtime, lock)) return { status: "pending", orderId, code: "ACCOUNT_MISMATCH" };
  if (attempt && isEnding(attempt)) {
    const told = await reportSession(runtime, attempt, origin);
    if ("refused" in told) return { status: "pending", orderId, code: "ENDING_NOT_RECORDED" };
    if (isReleased(told)) return unlessPaid(runtime, origin, cartKey, { status: "ended", orderId });
    // Someone paid at the last moment, and Commerce heard of that first.
  }
  const after = await lockCheckout(runtime, origin, cartKey, {});
  // Locked but never opened, after a crash in between, is as unpaid as an open page.
  // When Payments could not read everything, the payment may be in what it didn't see.
  if ("lock" in after && (attempt?.outcome === "open" && attempt.reason !== "lookup_incomplete" || code === "UNKNOWN_ATTEMPT")) return { status: "unpaid", orderId };
  return "result" in after ? after.result : { status: "pending", orderId, code: code ?? refused[0] ?? unsettled(attempt?.outcome) };
}

/**
 * The last look before the shopper hears that a page is open or that a checkout is over. The cart may have had an earlier
 * checkout whose payment came in late, and then the order is made and nobody should be asked to pay again.
 */
async function unlessPaid<R extends StartCheckoutResult>(runtime: HostRuntime, origin: string, cartKey: string, result: R): Promise<R | Settled> {
  const now = await lockCheckout(runtime, origin, cartKey, {});
  return "result" in now && now.result.status === "paid" ? now.result : result;
}

/**
 * Takes one cart to its payment page: Commerce locks what is bought, Payments opens one page for exactly that, and
 * Commerce hears of it.
 *
 * Payments is asked to open a page once per call. When its answer is lost or unclear, nothing is reported and nothing
 * is tried again here: Payments saved the attempt first, so the next call, or the schedule, finds the same page and
 * never a second one. When Commerce doesn't take the page, the payment can still be settled, because the order id and
 * lock version travel with it.
 */
export async function startCheckout(runtime: HostRuntime, input: StartCheckoutInput): Promise<StartCheckoutResult> {
  const { cartKey, checkout = {}, requiredMode } = input;
  const readiness = await ensureHostReady(runtime, requiredMode ? { requiredMode } : undefined);
  const origin = readiness.checkoutOpen ? await siteOrigin(runtime) : null;
  if (!origin) return { status: "closed", readiness };
  const successUrl = storeUrl(input.successUrl, origin), cancelUrl = storeUrl(input.cancelUrl, origin);

  const locked = await lockCheckout(runtime, origin, cartKey, checkout);
  if ("result" in locked) return locked.result;
  const { lock } = locked, { orderId } = lock;
  if (requiredMode && lock.mode !== requiredMode) {
    return { status: "closed", readiness: { state: "incompatible", checkoutOpen: false, code: "LIVE_PAYMENTS_DISALLOWED" } };
  }
  const pending = (code: string): StartCheckoutResult => ({ status: "pending", orderId, code });

  const answer = await callPlugin(runtime, "payments", "settlement/start", { body: { lock, successUrl, cancelUrl } });
  if (!answer.ok) return pending(answer.code);
  const attempt = readAttempt(answer.data);
  if (!attempt || attempt.orderId !== orderId || attempt.lockVersion !== lock.lockVersion) return pending("UNEXPECTED_ANSWER");

  if (attempt.outcome === "open") {
    const told = await reportSession(runtime, attempt, origin), url = "phase" in told ? told.redirectUrl : null;
    if (!url) return pending("SESSION_NOT_ATTACHED");
    const { provider, formToken, hostedUrl } = answer.data as Record<string, unknown>;
    if (provider === "authorize_net" && !(isText(formToken, 65_536) && isText(hostedUrl))) return pending("NO_FORM");
    return unlessPaid(runtime, origin, cartKey, provider === "authorize_net"
      ? { status: "form", orderId, payPage: url, hostedUrl: String(hostedUrl), formToken: String(formToken) } : { status: "redirect", orderId, url });
  }
  // Payments hands out no proofs here, so money that was taken, in review or not, is fetched and recorded now.
  if (attempt.outcome === "paid" || attempt.outcome === "review") return afterPayment(runtime, origin, cartKey, lock);
  if (isEnding(attempt)) {
    const told = await reportSession(runtime, attempt, origin);
    return "refused" in told ? pending("ENDING_NOT_RECORDED") : isReleased(told) ? unlessPaid(runtime, origin, cartKey, { status: "ended", orderId }) : afterPayment(runtime, origin, cartKey, lock);
  }
  return pending(unsettled(attempt.outcome));
}

/** Never a redirect: someone who came back is asked before they leave again. */
export type SettleCheckoutResult = Settled;

/**
 * For the page a shopper comes back to: finds the cart's checkout, asks Payments what happened and records it. It opens
 * nothing and works while new checkouts are closed. `pending` means show "we're confirming your payment".
 */
export async function settleCheckout(runtime: HostRuntime, { cartKey }: Pick<StartCheckoutInput, "cartKey">): Promise<SettleCheckoutResult> {
  const origin = await siteOrigin(runtime);
  if (!origin) return { status: "pending", orderId: null, code: "SITE_URL_MISSING" };
  await syncHostProofKey(runtime).catch(() => null);
  const locked = await lockCheckout(runtime, origin, cartKey, {});
  return "lock" in locked ? afterPayment(runtime, origin, cartKey, locked.lock) : locked.result;
}
