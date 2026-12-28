import type { SettleCheckoutResult, StartCheckoutResult } from "@dinkuskit/host";
import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ startCheckout: vi.fn(), settleCheckout: vi.fn(), health: vi.fn(), webhook: vi.fn(), open: true }));
vi.mock("../../starter/src/features/store-host/index.js", () => ({ storeHost: host, checkoutIsOpen: async () => host.open }));
const releaseCoupons = vi.hoisted(() => vi.fn());
vi.mock("../../starter/src/features/coupons/index.js", async (original) => ({ ...(await original<typeof import("../../starter/src/features/coupons/index.js")>()), releaseCoupons }));

import { CHECKOUT_READINESS_SCHEMA } from "../../starter/src/features/guest-cart/checkout-admission.js";
import { GUEST_CHECKOUT_PROJECTION_SCHEMA } from "../../starter/src/features/guest-cart/checkout-protocol.js";
import {
  acquireCheckoutAdmission, continueServerCheckout, leaveReplacedCart, loadPayPage, startServerCheckout,
} from "../../starter/src/features/guest-cart/host-checkout.js";
import { CART_COOKIE, HOLD_COOKIE, releaseUnpaidCoupons, type ServerCartContext } from "../../starter/src/features/guest-cart/server-cart.js";
import { paymentStatusUrl, paymentTag } from "../../starter/src/features/guest-cart/server-view.js";
import { loadCheckoutReturn } from "../../starter/src/features/guest-cart/server-return.js";
import { providePlaygroundStore } from "../../apps/playground/src/features/playground/store-services.js";
import { providerOfWebhook } from "../../starter/src/features/store-host/webhook-paths.js";
import { GET as readHealth } from "../../starter/src/features/store-host/health.js";
import { ALL as receiveNotice } from "../../starter/src/pages/webhooks/payments/[provider].js";

// What the store's pages do with each answer of @dinkuskit/host. That the host's answers are right is proven in
// packages/host, and the whole way through a real store in tests/host-checkout.
const CONTACT = { email: "shopper@example.test" };
const PAGES = { successUrl: "/checkout/success", cancelUrl: "/cart" };
/** The cart as the shopper was shown it, and no discount held. */
const REVIEWED = `review:${"a".repeat(64)}:1`, SHOWN = { reviewToken: REVIEWED, held: null };
const readiness = { state: "missing", checkoutOpen: false, code: "PAYMENTS_NOT_CONNECTED" } as const;

function context({ key = "cart1.secret" as string | null, path = "/checkout", locals = {} } = {}) {
  const jar = new Map(key ? [[CART_COOKIE, key]] : []), url = new URL(path, "https://shop.test");
  const cookies = { get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined), set: (name: string, value: string) => void jar.set(name, value), delete: (name: string) => void jar.delete(name) };
  return { jar, ctx: { locals, url, request: new Request(url), cookies } as unknown as ServerCartContext };
}
/** A playground visitor's `locals`, as apps/playground/src/playground-middleware.ts leaves them. */
function playground<T extends object>(more = {} as T) {
  const locals = { __playgroundDb: {}, ...more };
  providePlaygroundStore(locals);
  return locals;
}
beforeEach(() => {
  host.open = true;
  for (const call of [host.startCheckout, host.settleCheckout, host.health, host.webhook, releaseCoupons]) call.mockReset();
});

describe("starting a checkout", () => {
  it("gives the host the cart, what the shopper typed and the same pages every time", async () => {
    host.startCheckout.mockResolvedValue({ status: "redirect", orderId: "order:1", url: "https://checkout.stripe.com/c/pay/1" });
    host.settleCheckout.mockResolvedValue({ status: "unpaid", orderId: "order:1" });
    const addons = [{ from: "dinkus-coupons", codes: ["SAVE10"], lines: [] }];
    expect(await startServerCheckout(context().ctx, CONTACT, { ...SHOWN, news: true, addons })).toEqual({ ok: true, location: "https://checkout.stripe.com/c/pay/1" });
    await startServerCheckout(context().ctx, CONTACT, SHOWN);
    await continueServerCheckout(context().ctx);
    expect(host.startCheckout.mock.calls.map(([input]) => input)).toEqual([
      { cartKey: "cart1.secret", checkout: { contact: CONTACT, news: true, addons, reviewToken: REVIEWED }, ...PAGES },
      { cartKey: "cart1.secret", checkout: { contact: CONTACT, reviewToken: REVIEWED }, ...PAGES },
      { cartKey: "cart1.secret", ...PAGES },
    ]);
  });

  it("never drops an empty review token: Commerce refuses it, but starts a checkout that sends none", async () => {
    host.startCheckout.mockResolvedValue({ status: "refused", code: "INVALID_CART", message: "Invalid cart" });
    await startServerCheckout(context().ctx, CONTACT, { reviewToken: "", held: null });
    expect(host.startCheckout.mock.calls[0]![0].checkout).toEqual({ contact: CONTACT, reviewToken: "" });
  });

  const steps: Array<[string, StartCheckoutResult, object]> = [
    ["Authorize.net's form, from the store's own page", { status: "form", orderId: "order:1", payPage: "https://shop.test/checkout/pay", hostedUrl: "https://test.authorize.net/payment/payment", formToken: "t" }, { ok: true, location: "/checkout/pay" }],
    ["an address that isn't Stripe's", { status: "redirect", orderId: "order:1", url: "https://checkout.stripe.com.evil.test/pay" }, { ok: false, error: { code: "CHECKOUT_PENDING", message: "Checkout could not start just now. Try again in a minute." } }],
    ["nothing left to pay", { status: "paid", orderId: "order:1", checkout: null }, { ok: true, location: "/checkout/success" }],
    ["an earlier checkout that ended", { status: "ended", orderId: "order:1" }, { ok: true, location: "/checkout?cart_error=NOT_PAID" }],
    ["a checkout nobody can speak for yet", { status: "pending", orderId: "order:1", code: "STRIPE_UNAVAILABLE" }, { ok: true, location: "/checkout/success" }],
    ["a form that ran out", { status: "pending", orderId: "order:1", code: "NO_FORM" }, { ok: true, location: "/checkout/success?form_ended=order%3A1" }],
    ["a checkout from the hosted days", { status: "pending", orderId: null, code: "NO_LOCK" }, { ok: true, location: "/checkout/success" }],
    ["a store that couldn't be reached", { status: "pending", orderId: null, code: "STORE_UNAVAILABLE" }, { ok: false, error: { code: "CHECKOUT_PENDING", message: "Checkout could not start just now. Try again in a minute." } }],
    ["Commerce's words about an address", { status: "refused", code: "INVALID_CART", message: "The store does not ship to this country." }, { ok: false, error: { code: "INVALID_CART", message: "The store does not ship to this country." } }],
    ["any other refusal", { status: "refused", code: "PRODUCT_UNAVAILABLE", message: "internal words" }, { ok: false, error: { code: "PRODUCT_UNAVAILABLE", message: "That item is sold out or no longer for sale." } }],
    ["a cart that is not the one the shopper was shown", { status: "refused", code: "REVIEWED_CART_MISMATCH", message: "internal words" }, { ok: false, error: { code: "REVIEWED_CART_MISMATCH", message: "Your cart or a price changed since you opened this page. Check your items and total, then continue." } }],
    ["a store that can't take payments", { status: "closed", readiness }, { ok: false, error: { code: "PAYMENTS_UNAVAILABLE", message: "Checkout is not available yet." } }],
  ];
  it.each(steps)("%s", async (_label, result, step) => {
    host.startCheckout.mockResolvedValue(result);
    expect(await startServerCheckout(context().ctx, CONTACT, SHOWN)).toEqual(step);
  });

  it("asks what happened before it sends a shopper to pay again", async () => {
    host.settleCheckout.mockResolvedValue({ status: "paid", orderId: "order:1", checkout: null });
    expect(await continueServerCheckout(context().ctx)).toEqual({ ok: true, location: "/checkout/success" });
    expect(host.startCheckout).not.toHaveBeenCalled();
    expect(await continueServerCheckout(context({ key: null }).ctx)).toEqual({ ok: true, location: "/cart" });
  });
});

describe("checkout with a saved cart", () => {
  // The discount uses a Pay holds (template-store#282).
  const HOLD = "cart1.this-pay", EARLIER = "cart1.earlier";
  /** Commerce, answering a cart read, and the hold this browser remembers. */
  function commerce(data: unknown, remembered?: string) {
    const read = vi.fn(async () => ({ success: true, data })), { jar, ctx } = context({ locals: { emdash: { handlePublicPluginApiRoute: read } } });
    if (remembered) jar.set(HOLD_COOKIE, remembered);
    return { jar, ctx, read };
  }
  const cart = (state: string, attemptId: string | null = "a1", remembered?: string) => commerce({
    ok: true, capabilityId: "cart1", cart: { lines: [{ catalogItemId: "mug", quantity: 1 }], version: "v1", expiresAt: 1_900_000_000 },
    checkout: {
      schema: GUEST_CHECKOUT_PROJECTION_SCHEMA, state, attemptId, redirectUrl: null, retryAfter: state === "released-retry" ? attemptId : null,
      order: state === "paid" ? { orderId: "order:a1", receiptId: "receipt:a1", lines: [{ catalogItemId: "mug", quantity: 1 }] } : null,
    },
  }, remembered);
  const free = (remembered?: string) => cart("pending", null, remembered);
  const pay = (ctx: ServerCartContext) => startServerCheckout(ctx, CONTACT, { ...SHOWN, held: HOLD });
  const given = () => releaseCoupons.mock.calls.map(([, hold]) => hold);

  const starts: Array<[string, StartCheckoutResult]> = [
    ["given back", { status: "refused", code: "INVALID_CART", message: "The store does not ship to this country" }],
    ["given back", { status: "closed", readiness }],
    ["given back", { status: "ended", orderId: "order:a1" }],
    ["kept", { status: "pending", orderId: "order:a1", code: "STRIPE_UNAVAILABLE" }],
    // Nobody can say whether Commerce heard this one.
    ["kept", { status: "pending", orderId: null, code: "CALL_FAILED" }],
    ["kept", { status: "redirect", orderId: "order:a1", url: "https://checkout.stripe.com/c/pay/1" }],
    ["kept", { status: "form", orderId: "order:a1", payPage: "https://shop.test/checkout/pay", hostedUrl: "https://test.authorize.net/payment/payment", formToken: "t" }],
    ["kept", { status: "paid", orderId: "order:a1", checkout: null }],
  ];
  it.each(starts)("are %s when a start answers %o", async (outcome, result) => {
    host.startCheckout.mockResolvedValue(result);
    const { ctx, jar } = free(EARLIER);
    await pay(ctx);
    // Its own and no other. What is kept is what this browser remembers from here on.
    expect([given(), jar.get(HOLD_COOKIE)]).toEqual(outcome === "kept" ? [[], HOLD] : [[HOLD], EARLIER]);
  });

  const states: Array<[string, string, () => ServerCartContext]> = [
    ["no checkout was ever started", "given back", () => free().ctx],
    ["the last one ended", "given back", () => cart("released-retry").ctx],
    ["a payment is open", "kept", () => cart("pending").ctx],
    ["nobody can speak for its payment", "kept", () => cart("recoverable-failure").ctx],
    ["it is paid, and Coupons has still to count the use", "kept", () => cart("paid").ctx],
    ["it refuses the cart's key", "kept", () => commerce({ ok: false, error: { code: "CAPABILITY_DENIED", message: "no" } }).ctx],
    ["it doesn't answer", "kept", () => context().ctx],
  ];
  it.each(states)("after a refusal, when Commerce says %s: %s", async (_label, outcome, ctx) => {
    host.startCheckout.mockResolvedValue({ status: "refused", code: "REVIEWED_CART_MISMATCH", message: "changed" });
    await pay(ctx());
    expect(given()).toEqual(outcome === "kept" ? [] : [HOLD]);
  });

  it("a status link cannot settle a newer checkout or show its receipt", async () => {
    const tag = await paymentTag("a1");
    const link = paymentStatusUrl(tag);
    expect(paymentStatusUrl(tag, "/checkout/success?check=2")).toBe(`/checkout/success?check=2&for_payment=${tag}`);
    for (const state of ["pending", "paid"]) {
      const { ctx } = cart(state, "a2");
      ctx.url.search = new URL(link, ctx.url).search;
      expect(await loadCheckoutReturn(ctx)).toEqual(state === "paid"
        ? { kind: "no-cart" } : { kind: "not-paid", redirect: "/checkout?cart_error=ATTEMPT_MISMATCH" });
    }
    expect(host.settleCheckout).not.toHaveBeenCalled();
  });

  it("keeps a failed status read distinct from a different payment", async () => {
    const { ctx, read } = cart("pending", "a1");
    ctx.url.searchParams.set("for_payment", (await paymentTag("a1"))!);
    host.settleCheckout.mockImplementation(async () => {
      read.mockRejectedValue(new Error("unavailable"));
      return { status: "unpaid", orderId: "order:a1" };
    });
    expect(await loadCheckoutReturn(ctx)).toEqual({ kind: "unavailable" });
    expect(host.settleCheckout).toHaveBeenCalledOnce();
  });

  it("checks again when another payment took over during settlement", async () => {
    const { ctx, read } = cart("pending", "a1");
    ctx.url.searchParams.set("for_payment", (await paymentTag("a1"))!);
    host.settleCheckout.mockImplementation(async () => {
      read.mockImplementation(cart("pending", "a2").read);
      return { status: "unpaid", orderId: "order:a2" };
    });
    expect(await loadCheckoutReturn(ctx)).toEqual({ kind: "not-paid", redirect: "/checkout?cart_error=ATTEMPT_MISMATCH" });
    expect(host.settleCheckout).toHaveBeenCalledOnce();
  });

  const visits: Array<[string, (ctx: ServerCartContext) => Promise<unknown>]> = [
    ["Continue to payment", continueServerCheckout], ["the pay page", loadPayPage], ["the return page", loadCheckoutReturn], ["Start a new cart", (ctx) => leaveReplacedCart(ctx, "cart1")],
  ];
  it.each(visits)("are given back when %s finds the checkout over, and only then", async (_label, visit) => {
    host.startCheckout.mockResolvedValue({ status: "redirect", orderId: "order:a1", url: "https://checkout.stripe.com/c/pay/1" });
    for (const settled of [{ status: "unpaid", orderId: "order:a1" }, { status: "pending", orderId: "order:a1", code: "PAYMENT_UNKNOWN" }, { status: "paid", orderId: "order:a1", checkout: null }]) {
      host.settleCheckout.mockResolvedValue(settled);
      await visit(cart("released-retry", "a1", EARLIER).ctx);
      expect(given(), settled.status).toEqual([]);
    }
    host.settleCheckout.mockResolvedValue({ status: "ended", orderId: "order:a1" });
    await visit(cart("released-retry", "a1", EARLIER).ctx);
    expect(given()).toEqual([EARLIER]);
  });

  it("are never another cart's, and without one nobody is asked", async () => {
    for (const remembered of ["cart2.this-pay", "cart11.this-pay", "cart1", undefined]) {
      const { ctx, read } = free(remembered);
      await releaseUnpaidCoupons(ctx);
      expect([given(), read.mock.calls.length], remembered).toEqual([[], 0]);
    }
  });
});

describe("Authorize.net's pay page", () => {
  const form = { status: "form", orderId: "order:1", payPage: "https://shop.test/checkout/pay", formToken: "one-time" } as const;
  beforeEach(() => host.settleCheckout.mockResolvedValue({ status: "unpaid", orderId: "order:1" }));
  it("asks what happened on every visit, and hands out no form once it is paid", async () => {
    host.startCheckout.mockResolvedValue({ ...form, hostedUrl: "https://test.authorize.net/payment/payment" });
    await loadPayPage(context().ctx);
    host.settleCheckout.mockResolvedValue({ status: "paid", orderId: "order:1", checkout: null });
    expect(await loadPayPage(context().ctx)).toEqual({ location: "/checkout/success" });
    expect(host.startCheckout).toHaveBeenCalledTimes(1);
  });

  it("posts the token only to one of Authorize.net's two payment pages", async () => {
    for (const origin of ["https://test.authorize.net", "https://accept.authorize.net"]) {
      host.startCheckout.mockResolvedValue({ ...form, hostedUrl: `${origin}/payment/payment` });
      expect(await loadPayPage(context().ctx)).toEqual({ form: { action: `${origin}/payment/payment`, origin, token: "one-time" } });
    }
    expect(host.startCheckout).toHaveBeenLastCalledWith({ cartKey: "cart1.secret", ...PAGES });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const hostedUrl of ["https://test.authorize.net.evil.test/payment/payment", "http://test.authorize.net/payment/payment", "https://test.authorize.net/other", "https://evil.test/"]) {
      host.startCheckout.mockResolvedValue({ ...form, hostedUrl });
      expect(await loadPayPage(context().ctx), hostedUrl).toEqual({ location: "/checkout?cart_error=PAYMENTS_UNAVAILABLE" });
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain("one-time");
    log.mockRestore();
  });

  it("sends everyone else where they belong", async () => {
    for (const [result, location] of [
      [{ status: "ended", orderId: "order:1" }, "/checkout?cart_error=NOT_PAID"], [{ status: "paid", orderId: "order:1", checkout: null }, "/checkout/success"],
      [{ status: "redirect", orderId: "order:1", url: "https://checkout.stripe.com/c/pay/1" }, "https://checkout.stripe.com/c/pay/1"],
      [{ status: "closed", readiness }, "/checkout?cart_error=PAYMENTS_UNAVAILABLE"],
    ] as Array<[StartCheckoutResult, string]>) {
      host.startCheckout.mockResolvedValue(result);
      expect(await loadPayPage(context().ctx)).toEqual({ location });
    }
    host.startCheckout.mockClear();
    expect(await loadPayPage(context({ key: null }).ctx)).toEqual({ location: "/cart" });
    expect(await loadPayPage(context({ locals: playground() }).ctx)).toEqual({ location: "/cart" });
    expect(host.startCheckout).not.toHaveBeenCalled();
  });
});

describe("coming back", () => {
  const answers: Array<[string, SettleCheckoutResult, object]> = [
    ["", { status: "unpaid", orderId: "order:1" }, { kind: "unpaid", attemptId: "order:1", cartVersion: null, displayedTotal: null, paymentTag: expect.stringMatching(/^[a-f0-9]{64}$/) }],
    ["?form_ended=order%3A1", { status: "unpaid", orderId: "order:1" }, { kind: "form-ended", statusUrl: "/checkout/success?form_ended=order%3A1" }],
    // Someone else's link says nothing about this checkout.
    ["?form_ended=order%3A2", { status: "unpaid", orderId: "order:1" }, { kind: "unpaid", attemptId: "order:1", cartVersion: null, displayedTotal: null, paymentTag: expect.stringMatching(/^[a-f0-9]{64}$/) }],
    ["", { status: "pending", orderId: "order:1", code: "NO_FORM" }, { kind: "form-ended", statusUrl: "/checkout/success?form_ended=order%3A1" }],
    ["", { status: "pending", orderId: null, code: "NO_LOCK" }, { kind: "account-changed", cart: "cart1" }],
    ["", { status: "pending", orderId: "order:1", code: "ACCOUNT_MISMATCH" }, { kind: "account-changed", cart: "cart1" }],
    ["", { status: "pending", orderId: "order:1", code: "PAYMENT_REVIEW" }, { kind: "confirming", refreshUrl: "/checkout/success?check=1", refreshSeconds: 3 }],
    ["?check=2&form_ended=order%3A1", { status: "pending", orderId: "order:1", code: "AUTHORIZE_NET_UNAVAILABLE" }, { kind: "confirming", refreshUrl: "/checkout/success?check=3&form_ended=order%3A1", refreshSeconds: 3 }],
    ["?check=10", { status: "pending", orderId: null, code: "STORE_UNAVAILABLE" }, { kind: "slow" }],
    ["", { status: "ended", orderId: "order:1" }, { kind: "not-paid", redirect: "/checkout?cart_error=NOT_PAID" }],
  ];
  it.each(answers)("%s %o", async (query, settled, result) => {
    host.settleCheckout.mockResolvedValue(settled);
    expect(await loadCheckoutReturn(context({ path: `/checkout/success${query}` }).ctx)).toEqual(result);
  });

  it("lets go of the cart only when it is the one shown and its account really was replaced", async () => {
    const mismatch = { status: "pending", orderId: "order:1", code: "ACCOUNT_MISMATCH" };
    for (const [cart, settled, kept] of [["cart1", { status: "unpaid", orderId: "order:1" }, true], ["cart0", mismatch, true], [null, mismatch, true], ["cart1", mismatch, false]] as const) {
      host.settleCheckout.mockResolvedValue(settled);
      const { ctx, jar } = context();
      await leaveReplacedCart(ctx, cart);
      expect(jar.has(CART_COOKIE)).toBe(kept);
    }
  });
});

describe("whether checkout is open", () => {
  const runtime = (mode: string) => ({ emdash: { handlePublicPluginApiRoute: async () => ({ success: true, data: { schema: CHECKOUT_READINESS_SCHEMA, status: "supported", mode } }) } });
  it("needs the host and Commerce, and never sells for real money under a demo notice", async () => {
    for (const mode of ["test", "live"]) expect(await acquireCheckoutAdmission(context({ locals: runtime(mode) }).ctx)).toMatchObject({ mode });
    vi.stubEnv("DINKUS_STOREFRONT_PROFILE", "proof");
    expect(await acquireCheckoutAdmission(context({ locals: runtime("live") }).ctx)).toBeNull();
    expect(await acquireCheckoutAdmission(context({ locals: runtime("test") }).ctx)).toMatchObject({ mode: "test" });
    vi.unstubAllEnvs();
    host.open = false;
    expect(await acquireCheckoutAdmission(context({ locals: runtime("test") }).ctx)).toBeNull();
  });

  it("leaves the playground to its own switch, whatever the visitor's Commerce last said", async () => {
    // A visitor's requests carry EmDash's whole runtime, and Commerce goes on saying it is ready after the switch is off.
    const { emdash } = runtime("test");
    const locals = playground({ emdash: { ...emdash, getRuntimePluginSettingsSchema: () => null,
      getPluginRouteMeta: (_id: string, path: string) => ({ public: true, methods: [path.endsWith("/readiness") ? "GET" : "POST"] }) } });
    expect(await acquireCheckoutAdmission(context({ locals: { emdash: locals.emdash } }).ctx)).toMatchObject({ mode: "test" });
    expect(await acquireCheckoutAdmission(context({ locals }).ctx)).toBeNull();
  });
});

describe("a storefront that says nobody pays real money", () => {
  it("carries requiredMode='test' into the host for both checkout start and pay-page resume", async () => {
    vi.stubEnv("DINKUS_STOREFRONT_PROFILE", "proof");
    const liveDisallowed = { state: "incompatible", checkoutOpen: false, code: "LIVE_PAYMENTS_DISALLOWED" } as const;
    host.startCheckout.mockResolvedValueOnce({ status: "redirect", orderId: "order:1", url: "https://checkout.stripe.com/c/pay/1" });
    expect(await startServerCheckout(context().ctx, CONTACT, SHOWN)).toMatchObject({ ok: true });
    expect(host.startCheckout).toHaveBeenLastCalledWith(expect.objectContaining({ cartKey: "cart1.secret", ...PAGES, requiredMode: "test" }));

    host.startCheckout.mockResolvedValueOnce({ status: "closed", readiness: liveDisallowed });
    expect(await startServerCheckout(context().ctx, CONTACT, SHOWN)).toMatchObject({ ok: false, error: { code: "PAYMENTS_UNAVAILABLE" } });

    host.settleCheckout.mockResolvedValue({ status: "unpaid", orderId: "order:1" });
    host.startCheckout.mockResolvedValueOnce({ status: "closed", readiness: liveDisallowed });
    expect(await loadPayPage(context().ctx)).toEqual({ location: "/checkout?cart_error=PAYMENTS_UNAVAILABLE" });
    expect(host.startCheckout).toHaveBeenLastCalledWith({ cartKey: "cart1.secret", ...PAGES, requiredMode: "test" });
    vi.unstubAllEnvs();
  });
});

describe("the store's own routes", () => {
  const call = (route: unknown, locals: object, request = new Request("https://shop.test/")) => (route as (context: object) => Promise<Response>)({ locals, request });
  it("shows the store's health to an Administrator alone", async () => {
    host.health.mockResolvedValue({ state: "compatible", checkoutOpen: true, code: null, warnings: [], banners: [] });
    // EmDash has signed the person in, or refused them, before this runs.
    for (const locals of [{}, { user: { role: 40 } }, { user: { role: "Administrator" } }]) expect((await call(readHealth, locals)).status).toBe(403);
    expect(host.health).not.toHaveBeenCalled();
    const answer = await call(readHealth, { user: { role: 50 } });
    expect([answer.status, answer.headers.get("cache-control"), await answer.json()]).toEqual([200, "no-store", { state: "compatible", checkoutOpen: true, code: null, warnings: [], banners: [] }]);
  });

  it("hands providers' notices to the host on a Node server, and none in the playground", async () => {
    host.webhook.mockImplementation((request: Request) => (request.url.endsWith("/stripe") ? Promise.resolve(new Response(null, { status: 200 })) : null));
    const notice = (provider: string) => new Request(`https://shop.test/webhooks/payments/${provider}`, { method: "POST", body: "{}" });
    expect((await call(receiveNotice, {}, notice("stripe"))).status).toBe(200);
    expect((await call(receiveNotice, {}, notice("paypal"))).status).toBe(404);
    expect((await call(receiveNotice, playground(), notice("stripe"))).status).toBe(404);
  });

  it("knows exactly the addresses the host answers", () => {
    expect(["/webhooks/payments/stripe", "/webhooks/payments/authorize-net"].map((path) => [path, providerOfWebhook(path)])).toEqual([["/webhooks/payments/stripe", "stripe"], ["/webhooks/payments/authorize-net", "authorize-net"]]);
    for (const path of ["/webhooks/payments/stripe/", "/webhooks/payments/%73tripe", "/webhooks/payments/toString", "/toString"]) expect(providerOfWebhook(path)).toBeNull();
  });
});
