import { beforeEach, describe, expect, test, vi } from "vitest";
import { settleCheckout, startCheckout } from "../../src/checkout-start.ts";
import { event, fakeStore, options, recorded, refuse, type Answers } from "./fake.ts";

const ready = vi.hoisted(() => ({ value: { state: "compatible", checkoutOpen: true, code: null as string | null }, account: {} as object }));
vi.mock("../../src/handshake.ts", () => ({ ensureHostReady: async () => ready.value, siteOrigin: async () => "https://shop.example", readPaymentAccount: async () => ready.account }));
vi.mock("../../src/proof-key.ts", () => ({ syncHostProofKey: async () => ({ ready: true, kid: "v1", writes: 0 }) }));
vi.mock("emdash", async () => ({ OptionsRepository: (await import("./fake.ts")).FakeOptions }));
beforeEach(() => {
  options.reset();
  ready.value = { state: "compatible", checkoutOpen: true, code: null };
  ready.account = { state: "saved", account: { provider: "stripe", mode: "test", merchantAccountId: "acct_demo" } };
  for (const name of ["error", "warn"] as const) vi.spyOn(console, name).mockImplementation(() => {});
});

const lock = { orderId: "order:1", lockVersion: 1, provider: "stripe", mode: "test", merchantAccountId: "acct_demo", storeId: "store_demo", payment: { attemptId: "a1", total: { currency: "USD", minor: "2500" } } };
const session = { sessionId: "page-1", redirectUrl: "https://checkout.example/page-1", createdAt: 1, expiresAt: 1846 };
const attempt = (extra: Record<string, unknown> = {}) => ({ attemptId: "a1", orderId: "order:1", lockVersion: 1, outcome: "open", session, reason: null, more: false, events: [], ...extra });
const locked = { ok: true, checkout: { state: "recoverable-failure" }, lock };
const attached = ({ outcome, session: sent }: { outcome: string; session?: { redirectUrl: string } }) =>
  ({ orderId: "order:1", ...(outcome === "open" ? { phase: "paying", redirectUrl: sent!.redirectUrl } : { phase: "released", redirectUrl: null }) });
const input = { cartKey: "cart.key", checkout: { contact: { email: "shopper@example.test" } }, successUrl: "/checkout/success", cancelUrl: "/checkout" };
const store = (answers: Answers) => fakeStore({ "commerce checkout/addons/start": () => locked, "commerce checkout/session": attached as never, ...answers });
const count = (routes: string[], route: string) => routes.filter((one) => one === route).length;

describe("starting", () => {
  test("locks, opens and attaches, in that order, with the lock passed on untouched", async () => {
    const { runtime, sent } = store({ "payments settlement/start": () => attempt() });
    expect(await startCheckout(runtime, input)).toEqual({ status: "redirect", orderId: "order:1", url: session.redirectUrl });
    expect(sent.map(({ plugin, route, body }) => [plugin, route, body])).toEqual([
      ["commerce", "checkout/addons/start", input.checkout],
      ["payments", "settlement/start", { lock, successUrl: "https://shop.example/checkout/success", cancelUrl: "https://shop.example/checkout" }],
      ["commerce", "checkout/session", { orderId: "order:1", lockVersion: 1, outcome: "open", session }],
      ["commerce", "checkout/addons/start", {}],
    ]);
    expect(sent[0]!.headers).toMatchObject({ "x-commerce-guest-capability": "cart.key", origin: "https://shop.example", "sec-fetch-site": "same-origin" });
  });

  test("a closed store asks nobody", async () => {
    ready.value = { state: "kid_mismatch", checkoutOpen: false, code: "PROOF_KEY_MISMATCH" };
    const { runtime, sent } = store({});
    expect(await startCheckout(runtime, input)).toEqual({ status: "closed", readiness: ready.value });
    expect(sent).toEqual([]);
  });

  test("with nothing to pay, or already paid, Payments isn't asked", async () => {
    const checkout = { state: "paid", order: { orderId: "order:1" } };
    const { runtime, routes } = store({ "commerce checkout/addons/start": () => ({ ok: true, checkout }) });
    expect(await startCheckout(runtime, input)).toEqual({ status: "paid", orderId: "order:1", checkout });
    expect(routes()).toEqual(["commerce checkout/addons/start"]);
  });

  test("Authorize.net's form is posted from the store's own pay page", async () => {
    const form = { provider: "authorize_net", mode: "test", formToken: "token", hostedUrl: "https://test.authorize.net/payment/payment" };
    const answer = attempt({ session: { ...session, redirectUrl: null }, ...form });
    const { runtime, sent } = store({ "payments settlement/start": () => answer });
    expect(await startCheckout(runtime, input)).toEqual({ status: "form", orderId: "order:1", payPage: "https://shop.example/checkout/pay", hostedUrl: form.hostedUrl, formToken: "token" });
    expect(sent.find(({ route }) => route === "checkout/session")!.body).toMatchObject({ session: { redirectUrl: "https://shop.example/checkout/pay" } });
    expect(options.value("pay_origins")).toEqual(["https://shop.example"]);
    const none = store({ "payments settlement/start": () => ({ ...answer, formToken: null, hostedUrl: null }) });
    expect(await startCheckout(none.runtime, input)).toEqual({ status: "pending", orderId: "order:1", code: "NO_FORM" });
  });

  test("an unclear answer is left alone: one try, nothing told to Commerce", async () => {
    for (const [answer, code] of [
      [() => refuse("STRIPE_UNAVAILABLE: Stripe gave no usable answer (timeout)."), "STRIPE_UNAVAILABLE"], [() => { throw new Error("connection lost"); }, "CALL_FAILED"],
      [() => attempt({ outcome: "unknown", session: null, more: true }), "PAYMENT_UNKNOWN"],
      [() => attempt({ orderId: "order:2" }), "UNEXPECTED_ANSWER"], [() => attempt({ lockVersion: 2 }), "UNEXPECTED_ANSWER"], [() => null, "UNEXPECTED_ANSWER"],
    ] as const) {
      const { runtime, routes } = store({ "payments settlement/start": answer });
      expect(await startCheckout(runtime, input)).toEqual({ status: "pending", orderId: "order:1", code });
      expect(count(routes(), "payments settlement/start")).toBe(1);
      expect(count(routes(), "commerce checkout/session")).toBe(0);
    }
  });

  test("money already taken is recorded at once, also while Payments has it in review", async () => {
    for (const outcome of ["paid", "review"]) {
      let paid = false;
      const { runtime, routes } = store({
        "commerce checkout/addons/start": () => (paid ? { ok: true, checkout: { state: "paid", order: { orderId: "order:1" } } } : locked),
        "payments settlement/start": () => attempt({ outcome, more: true }), "payments settlement/verify": () => attempt({ outcome, events: [event(1)] }), "payments settlement/ack": () => ({}),
        "commerce checkout/financial-event": (body: never) => { paid = true; return recorded(body); },
      });
      expect(await startCheckout(runtime, input), outcome).toMatchObject({ status: "paid", orderId: "order:1" });
      expect(count(routes(), "payments settlement/ack")).toBe(1);
    }
    const waiting = store({ "payments settlement/start": () => attempt({ outcome: "review" }), "payments settlement/verify": () => attempt({ outcome: "review" }) });
    expect(await startCheckout(waiting.runtime, input)).toEqual({ status: "pending", orderId: "order:1", code: "PAYMENT_REVIEW" });
  });

  test("a cart locked to an account the store replaced is never called ended: Payments can't promise that no page exists", async () => {
    const { runtime, routes } = store({ "payments settlement/start": () => refuse("ACCOUNT_MISMATCH: the request was refused.") });
    expect(await startCheckout(runtime, input)).toEqual({ status: "pending", orderId: "order:1", code: "ACCOUNT_MISMATCH" });
    expect(count(routes(), "commerce checkout/session")).toBe(0);
  });

  test("an earlier checkout's late payment stops the shopper from paying again", async () => {
    for (const answer of [
      attempt(), attempt({ session: { ...session, redirectUrl: null }, provider: "authorize_net", formToken: "t", hostedUrl: "https://test.authorize.net/payment/payment" }), attempt({ outcome: "expired-unpaid" }),
    ]) {
      let late = false;
      const { runtime } = store({
        "commerce checkout/addons/start": () => (late ? { ok: true, checkout: { state: "paid", order: { orderId: "order:earlier" } } } : locked), "payments settlement/start": () => answer,
        "commerce checkout/session": (body: never) => { late = true; return attached(body); },
      });
      expect(await startCheckout(runtime, input)).toMatchObject({ status: "paid", orderId: "order:earlier" });
    }
  });

  test("a page Commerce doesn't take isn't shown, and is offered to it twice at most", async () => {
    for (const [answer, tries] of [[() => refuse("SESSION_REFUSED: Payment session changed"), 1], [() => refuse("sandbox gone"), 2], [() => ({ orderId: "order:1", phase: "paid", redirectUrl: null }), 1], [() => ({ orderId: "order:2", phase: "paying", redirectUrl: "https://x.example" }), 1]] as const) {
      const { runtime, routes } = store({ "payments settlement/start": () => attempt(), "commerce checkout/session": answer });
      expect(await startCheckout(runtime, input)).toEqual({ status: "pending", orderId: "order:1", code: "SESSION_NOT_ATTACHED" });
      expect(count(routes(), "commerce checkout/session")).toBe(tries);
      expect(count(routes(), "payments settlement/start")).toBe(1);
    }
  });

  test("a checkout that had ended frees the cart and starts no other by itself", async () => {
    for (const outcome of ["expired-unpaid", "not-created"]) {
      const { runtime, routes, sent } = store({ "payments settlement/start": () => attempt({ outcome }) });
      expect(await startCheckout(runtime, input)).toEqual({ status: "ended", orderId: "order:1" });
      expect(count(routes(), "payments settlement/start")).toBe(1);
      expect(Object.hasOwn(sent.find(({ route }) => route === "checkout/session")!.body as object, "session")).toBe(outcome === "expired-unpaid");
    }
  });

  test("Commerce's refusal keeps its words, and a lost answer is only pending", async () => {
    const error = { code: "INVALID_CART", message: "The store does not ship to this country" };
    expect(await startCheckout(store({ "commerce checkout/addons/start": () => ({ ok: false, error }) }).runtime, input)).toEqual({ status: "refused", ...error });
    expect(await startCheckout(store({ "commerce checkout/addons/start": () => refuse("sandbox gone") }).runtime, input)).toEqual({ status: "pending", orderId: null, code: "CALL_FAILED" });
    expect(await startCheckout(store({ "commerce checkout/addons/start": () => ({ ok: true, lock: { orderId: 1 } }) }).runtime, input)).toEqual({ status: "pending", orderId: null, code: "UNEXPECTED_ANSWER" });
  });

  test("an address the shopper can't be sent back to is refused before the cart is locked", async () => {
    const { runtime, sent } = store({});
    for (const url of ["https://elsewhere.example/", "//elsewhere.example/", "/done#receipt", "/done#", `/${"a".repeat(2000)}`, ["https://someone", "demo@shop.example/"].join(":")]) {
      await expect(startCheckout(runtime, { ...input, successUrl: url }), url).rejects.toThrow(/^BAD_RETURN_URL/);
      await expect(startCheckout(runtime, { ...input, cancelUrl: url }), url).rejects.toThrow(/^BAD_RETURN_URL/);
    }
    expect(sent).toEqual([]);
  });
});

describe("coming back", () => {
  test("only Commerce says an order is paid: a payment it put in review stays pending", async () => {
    let paid = false;
    const answers = (result: string): Answers => ({
      "commerce checkout/addons/start": () => (paid ? { ok: true, checkout: { state: "paid", order: { orderId: "order:1" } } } : locked),
      "payments settlement/verify": () => attempt({ outcome: "paid", events: [event(1)] }), "payments settlement/ack": () => ({}),
      "commerce checkout/financial-event": (body: never) => { paid = result === "applied"; return recorded(body, { result, review: paid ? [] : ["MERCHANT_MISMATCH"] }); },
    });
    const review = store(answers("review"));
    expect(await settleCheckout(review.runtime, input)).toEqual({ status: "pending", orderId: "order:1", code: "PAYMENT_UNKNOWN" });
    expect(count(review.routes(), "payments settlement/ack")).toBe(1);
    expect(await settleCheckout(store(answers("applied")).runtime, input)).toMatchObject({ status: "paid", orderId: "order:1" });
  });

  test("a forged event is refused, never acknowledged, and pays nothing", async () => {
    const { runtime, routes } = store({
      "payments settlement/verify": () => attempt({ outcome: "paid", events: [event(1)] }), "commerce checkout/financial-event": () => refuse("BAD_PROOF: This event is not proven."),
    });
    expect(await settleCheckout(runtime, input)).toEqual({ status: "pending", orderId: "order:1", code: "BAD_PROOF" });
    expect(count(routes(), "payments settlement/ack")).toBe(0);
  });

  test("an open page, and a cart locked by a start that died, are unpaid, even while new checkouts are closed", async () => {
    ready.value = { state: "incompatible", checkoutOpen: false, code: "COMMERCE_INCOMPATIBLE" };
    for (const answer of [() => attempt(), () => refuse("UNKNOWN_ATTEMPT: the request was refused.")]) {
      expect(await settleCheckout(store({ "payments settlement/verify": answer }).runtime, input)).toEqual({ status: "unpaid", orderId: "order:1" });
    }
    // Payments read only part of what there is: the payment may be in the rest.
    expect(await settleCheckout(store({ "payments settlement/verify": () => attempt({ reason: "lookup_incomplete" }) }).runtime, input)).toEqual({ status: "pending", orderId: "order:1", code: "PAYMENT_UNKNOWN" });
    expect(await settleCheckout(store({ "payments settlement/verify": () => refuse("STRIPE_UNAVAILABLE: x") }).runtime, input)).toEqual({ status: "pending", orderId: "order:1", code: "STRIPE_UNAVAILABLE" });
  });

  test("a checkout that never reached Payments, for an account replaced since, is not offered for payment again", async () => {
    const { runtime, routes } = store({ "payments settlement/verify": () => refuse("UNKNOWN_ATTEMPT: the request was refused.") });
    for (const account of [{ provider: "stripe", mode: "test", merchantAccountId: "acct_other" }, { provider: "stripe", mode: "live", merchantAccountId: "acct_demo" }]) {
      ready.account = { state: "saved", account };
      expect(await settleCheckout(runtime, { cartKey: "cart.key" })).toEqual({ status: "pending", orderId: "order:1", code: "ACCOUNT_MISMATCH" });
    }
    // Not known is not another one: the shopper is told once the keys can be read.
    ready.account = { state: "unreadable" };
    expect(await settleCheckout(runtime, { cartKey: "cart.key" })).toEqual({ status: "unpaid", orderId: "order:1" });
    expect(count(routes(), "commerce checkout/session")).toBe(0);
  });

  test("paid at the last moment beats an ending, whoever asks", async () => {
    let paid = false;
    const { runtime } = store({
      "commerce checkout/addons/start": () => (paid ? { ok: true, checkout: { state: "paid", order: { orderId: "order:1" } } } : locked),
      "payments settlement/start": () => attempt({ outcome: "expired-unpaid" }), "payments settlement/verify": () => attempt({ outcome: "expired-unpaid" }),
      "commerce checkout/session": () => { paid = true; return { orderId: "order:1", phase: "paid", redirectUrl: null }; },
    });
    expect(await settleCheckout(runtime, input)).toMatchObject({ status: "paid", orderId: "order:1" });
    paid = false;
    expect(await startCheckout(runtime, input)).toMatchObject({ status: "paid", orderId: "order:1" });
  });

  test("with no checkout under way the cart is simply free", async () => {
    const error = { code: "INVALID_CART", message: "Invalid cart" };
    const { runtime } = store({ "commerce checkout/addons/start": () => ({ ok: false, error }) });
    expect(await settleCheckout(runtime, input)).toEqual({ status: "ended", orderId: null });
    // A form that is wrong is still the shopper's to put right.
    expect(await startCheckout(runtime, input)).toEqual({ status: "refused", ...error });
  });
});
