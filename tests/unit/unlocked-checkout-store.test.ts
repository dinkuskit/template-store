import { describe, expect, it, vi, beforeEach } from "vitest";

const host = vi.hoisted(() => ({
  startCheckout: vi.fn(),
  settleCheckout: vi.fn(),
  cancelCheckout: vi.fn() as ReturnType<typeof vi.fn> | undefined,
  submitPayment: vi.fn() as ReturnType<typeof vi.fn> | undefined,
  health: vi.fn(),
  webhook: vi.fn(),
  open: true,
}));
const coupons = vi.hoisted(() => ({ releaseCoupons: vi.fn(async () => {}) }));
vi.mock("../../starter/src/features/store-host/index.js", () => ({ storeHost: host, checkoutIsOpen: async () => host.open }));
vi.mock("../../starter/src/features/coupons/index.js", async (orig) => {
  const actual = await orig<typeof import("../../starter/src/features/coupons/index.js")>();
  return { ...actual, releaseCoupons: coupons.releaseCoupons };
});

import {
  ACCEPT_UI_SCRIPTS,
  CHECKOUT_CONFLICT_STATUS,
  CHECKOUT_ERROR_PRECEDENCE,
  cancelServerCheckout,
  conflictJsonResponse,
  loadPayPage,
  pickCheckoutConflict,
  resolvePayPageMode,
  startServerCheckout,
  submitAcceptUiPayment,
} from "../../starter/src/features/guest-cart/host-checkout.js";
import { parseGuestCheckoutWireResult, GUEST_CHECKOUT_PROJECTION_SCHEMA } from "../../starter/src/features/guest-cart/checkout-protocol.js";
import { CART_COOKIE, HOLD_COOKIE, cartErrorText, cartJson, type ServerCartContext } from "../../starter/src/features/guest-cart/server-cart.js";
import { evaluatePublicBoundary } from "../../starter/src/features/security/public-boundary.js";
import { COMMERCE_RUNTIME_ID } from "../../starter/src/features/commerce-profile/selected.js";
import { paymentTag } from "../../starter/src/features/guest-cart/server-view.js";

function ctx(key = "cart1.secret", attemptId: string | null = null) {
  const jar = new Map([[CART_COOKIE, key]]);
  const url = new URL("/checkout/pay", "https://shop.test");
  const cookies = {
    get: (n: string) => (jar.has(n) ? { value: jar.get(n)! } : undefined),
    set: (n: string, v: string) => void jar.set(n, v),
    delete: (n: string) => void jar.delete(n),
  };
  const emdash = {
    plugins: { [COMMERCE_RUNTIME_ID]: {} },
    handlePublicPluginApiRoute: async (_pluginId: string, _method: string, routePath: string) => {
      if (routePath === "checkout/guest/cart") {
        return {
          ok: true,
          capabilityId: "cap1",
          cart: { lines: [{ catalogItemId: "item1", quantity: 1 }], version: "v2", expiresAt: 1800000000 },
          checkout: {
            schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
            state: "pending",
            attemptId,
            redirectUrl: null,
            order: null,
            retryAfter: null,
          },
        };
      }
      return { success: false, error: { code: "UNAVAILABLE" } };
    },
  };
  return { locals: { emdash }, url, request: new Request(url), cookies } as unknown as ServerCartContext;
}

beforeEach(() => {
  host.open = true;
  host.startCheckout.mockReset();
  host.settleCheckout.mockReset();
  coupons.releaseCoupons.mockReset();
  host.cancelCheckout = vi.fn();
  host.submitPayment = vi.fn();
});

describe("Wave 3 unlocked checkout & AcceptUI.js (D1-D4, D7, D11-D12, D16)", () => {
  it("keeps closed D12 409/503 conflict codes and precedence exact", () => {
    expect(CHECKOUT_CONFLICT_STATUS).toEqual({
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
    });
    expect(CHECKOUT_ERROR_PRECEDENCE[0]).toBe("ALREADY_PAID");
    expect(pickCheckoutConflict(["PROVIDER_UNAVAILABLE", "PAYMENT_HELD", "PAYMENT_IN_FLIGHT"])).toBe("PAYMENT_IN_FLIGHT");
    expect(pickCheckoutConflict(["CANCEL_IN_PROGRESS", "ATTEMPT_MISMATCH"])).toBe("ATTEMPT_MISMATCH");
    expect(pickCheckoutConflict(["ATTEMPT_MISMATCH", "ALREADY_PAID"])).toBe("ALREADY_PAID");
  });

  it("loads AcceptUI.js pay page with allowlisted script/connect origins and rejects foreign scriptUrl", async () => {
    host.settleCheckout.mockResolvedValue({ status: "unpaid", orderId: "order:1" });
    host.startCheckout.mockResolvedValue({
      status: "accept_ui",
      orderId: "order:1",
      attemptId: "att_1",
      mode: "test",
      acceptUi: { apiLoginId: "login_1", clientKey: "client_1", scriptUrl: ACCEPT_UI_SCRIPTS.test },
    });
    expect(await loadPayPage(ctx())).toEqual({
      acceptUi: {
        attemptId: "att_1",
        mode: "test",
        apiLoginId: "login_1",
        clientKey: "client_1",
        scriptUrl: "https://jstest.authorize.net/v3/AcceptUI.js",
        scriptOrigin: "https://jstest.authorize.net",
        connectOrigin: "https://apitest.authorize.net",
      },
    });

    host.startCheckout.mockResolvedValue({
      status: "accept_ui",
      orderId: "order:1",
      attemptId: "att_1",
      mode: "test",
      acceptUi: { apiLoginId: "login_1", clientKey: "client_1", scriptUrl: "https://evil.example/AcceptUI.js" },
    });
    expect(await loadPayPage(ctx())).toEqual({ location: "/checkout?cart_error=PAYMENTS_UNAVAILABLE" });
  });

  it("retains legacy Accept Hosted form fallback for draining pre-upgrade attempts", async () => {
    host.settleCheckout.mockResolvedValue({ status: "unpaid", orderId: "order:1" });
    host.startCheckout.mockResolvedValue({
      status: "form",
      orderId: "order:1",
      payPage: "https://shop.test/checkout/pay",
      hostedUrl: "https://test.authorize.net/payment/payment",
      formToken: "tok_legacy",
    });
    expect(await loadPayPage(ctx())).toEqual({
      form: { action: "https://test.authorize.net/payment/payment", origin: "https://test.authorize.net", token: "tok_legacy" },
    });
  });

  it("forwards binding and passes through host 409/503 conflicts on start", async () => {
    const binding = { expectedAttemptId: null, expectedCartVersion: "v2", idempotencyKey: "k1", displayedTotal: "1500" };
    host.startCheckout.mockResolvedValue({
      status: "conflict",
      httpStatus: 409,
      code: "COUPON_WINDOW_TOO_SHORT",
      attemptId: null,
      cartVersion: "v2",
      retryGuidance: "Review without code.",
    });
    const res = await startServerCheckout(ctx(), { email: "a@b.test" }, { reviewToken: "rt", held: null, binding });
    expect(host.startCheckout.mock.calls[0]?.[0]).toMatchObject({ binding });
    expect(res).toMatchObject({ ok: false, httpStatus: 409, code: "COUPON_WINDOW_TOO_SHORT", cartVersion: "v2" });
  });

  it("handles cancelServerCheckout release, conflict, and D16 missing host method", async () => {
    host.cancelCheckout!.mockResolvedValue({ status: "released", orderId: "order:1", attemptId: "att_1" });
    expect(await cancelServerCheckout(ctx(), { attemptId: "att_1", cartVersion: "v2", idempotencyKey: "c1" }))
      .toEqual({ ok: true, location: "/cart" });

    host.cancelCheckout!.mockResolvedValue({
      status: "conflict", httpStatus: 409, code: "PAYMENT_HELD", attemptId: "att_1", cartVersion: "v2", retryGuidance: "Wait.",
    });
    expect(await cancelServerCheckout(ctx(), { attemptId: "att_1", cartVersion: "v2", idempotencyKey: "c2" }))
      .toMatchObject({ ok: false, httpStatus: 409, code: "PAYMENT_HELD" });

    host.cancelCheckout = undefined;
    expect(await cancelServerCheckout(ctx(), { attemptId: "att_1", cartVersion: "v2", idempotencyKey: "c3" }))
      .toMatchObject({ ok: false, httpStatus: 409, code: "PAYMENT_HELD" });
  });

  it("handles submitAcceptUiPayment paid, CVV decline retry, FDSPendingReview held lock, and never echoes dataValue", async () => {
    const nonce = "secret_nonce_98765";
    host.submitPayment!.mockResolvedValue({ status: "declined", orderId: "order:1", attemptId: "att_1", code: "CARD_DECLINED", message: "CVV mismatch" });
    const dec = await submitAcceptUiPayment(ctx(), {
      attemptId: "att_1", submissionId: "s1", cartVersion: "v1", idempotencyKey: "k1", displayedTotal: "1500",
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: nonce },
    });
    expect(dec).toEqual({ ok: false, status: "declined", httpStatus: 422, code: "CARD_DECLINED", message: "CVV mismatch" });
    expect(JSON.stringify(dec)).not.toContain(nonce);

    host.submitPayment!.mockResolvedValue({
      status: "conflict", httpStatus: 409, code: "PAYMENT_HELD", attemptId: "att_1", cartVersion: "v1", retryGuidance: "Under review.",
    });
    expect(await submitAcceptUiPayment(ctx(), {
      attemptId: "att_1", submissionId: "s2", cartVersion: "v1", idempotencyKey: "k2", displayedTotal: "1500",
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: nonce },
    })).toMatchObject({ ok: false, httpStatus: 409, code: "PAYMENT_HELD" });

    host.submitPayment!.mockResolvedValue({ status: "paid", orderId: "order:1", checkout: null });
    expect(await submitAcceptUiPayment(ctx(), {
      attemptId: "att_1", submissionId: "s3", cartVersion: "v1", idempotencyKey: "k3", displayedTotal: "1500",
      opaqueData: { dataDescriptor: "COMMON.APPLE.INAPP.PAYMENT", dataValue: nonce },
    })).toEqual({ ok: true, status: "paid", redirect: "/checkout/success" });
  });

  it("exposes frozenTotal, liveEstimateTotal, lifecyclePhase, permittedActions, and priceDirection in cartJson", () => {
    const parsed = parseGuestCheckoutWireResult({
      ok: true,
      capabilityId: "cap1",
      checkout: {
        schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
        state: "pending",
        lifecyclePhase: "open",
        permittedActions: ["continue_payment", "cancel_checkout"],
        attemptId: "att_1",
        redirectUrl: null,
        frozenTotal: { currency: "USD", minor: "3000" },
        liveEstimateTotal: { currency: "USD", minor: "1500" },
        paymentExpiresAt: 1800000000,
        earliestVerificationAt: null,
        order: null,
        retryAfter: null,
      },
    });
    expect(parsed?.ok).toBe(true);
    if (!parsed?.ok) return;
    const drop = cartJson({
      ok: true,
      cart: { lines: [{ catalogItemId: "item1", quantity: 1 }], version: "v1", expiresAt: 1800000000, itemCount: 1 },
      checkout: parsed.checkout,
    });
    expect(drop.checkout).toMatchObject({
      open: true,
      lifecyclePhase: "open",
      permittedActions: ["continue_payment", "cancel_checkout"],
      frozenTotal: { currency: "USD", minor: "3000" },
      liveEstimateTotal: { currency: "USD", minor: "1500" },
      priceDirection: "drop",
      paymentExpiresAt: 1800000000,
    });
  });

  it("hashes attemptId deterministically for stale-tab paymentTag checks (#405)", async () => {
    const a = await paymentTag("att_1");
    const b = await paymentTag("att_2");
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(a).not.toBe(b);
    expect(await paymentTag(null)).toBeNull();
  });

  it("admits exact POST /checkout/pay at the public boundary while rejecting other methods and paths", () => {
    expect(evaluatePublicBoundary("POST", "/checkout/pay").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/checkout/pay").allowed).toBe(true);
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      expect(evaluatePublicBoundary(method, "/checkout/pay").allowed).toBe(false);
    }
    expect(evaluatePublicBoundary("POST", "/checkout/pay/").allowed).toBe(false);
    expect(evaluatePublicBoundary("POST", "/checkout/success").allowed).toBe(false);
  });

  it("preserves pending status when submitPayment returns pending instead of reporting paid", async () => {
    host.submitPayment!.mockResolvedValue({ status: "pending", orderId: "order:1", code: "WAITING" });
    expect(await submitAcceptUiPayment(ctx(), {
      attemptId: "att_1", submissionId: "s4", cartVersion: "v1", idempotencyKey: "k4", displayedTotal: "1500",
      opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "nonce_pending" },
    })).toEqual({ ok: true, status: "pending", redirect: "/checkout/success" });
  });

  it("remembers and Commerce-checks coupon holds when startCheckout returns a conflict", async () => {
    host.startCheckout.mockResolvedValue({
      status: "conflict",
      httpStatus: 409,
      code: "COUPON_WINDOW_TOO_SHORT",
      attemptId: null,
      cartVersion: "v2",
      retryGuidance: "Review without code.",
    });
    const freeCtx = ctx("cart1.secret", null);
    await startServerCheckout(freeCtx, { email: "a@b.test" }, { reviewToken: "rt", held: "cart1.hold_free" });
    expect(freeCtx.cookies.get(HOLD_COOKIE)?.value).toBe("cart1.hold_free");
    expect(coupons.releaseCoupons).toHaveBeenCalledWith("https://shop.test", "cart1.hold_free");

    coupons.releaseCoupons.mockReset();
    const heldCtx = ctx("cart1.secret", "att_active");
    await startServerCheckout(heldCtx, { email: "a@b.test" }, { reviewToken: "rt", held: "cart1.hold_active" });
    expect(heldCtx.cookies.get(HOLD_COOKIE)?.value).toBe("cart1.hold_active");
    expect(coupons.releaseCoupons).not.toHaveBeenCalled();
  });

  it("keeps finish-paying and expiry recovery guidance in CHECKOUT_FROZEN copy for legacy carts", () => {
    const msg = cartErrorText("CHECKOUT_FROZEN");
    expect(msg).toMatch(/Finish paying/i);
    expect(msg).toMatch(/expire/i);
  });

  it("preserves Retry-After and earliestVerificationAt on conflictJsonResponse", async () => {
    const res503 = conflictJsonResponse({
      httpStatus: 503,
      code: "PROVIDER_UNAVAILABLE",
      attemptId: "att_1",
      cartVersion: "v2",
      retryAfterSeconds: 7,
      earliestVerificationAt: "2026-12-28T16:17:00.000Z",
      retryGuidance: "Wait a moment.",
    });
    expect(res503.status).toBe(503);
    expect(res503.headers.get("Cache-Control")).toBe("no-store");
    expect(res503.headers.get("Retry-After")).toBe("7");
    expect(await res503.json()).toEqual({
      ok: false,
      code: "PROVIDER_UNAVAILABLE",
      attemptId: "att_1",
      cartVersion: "v2",
      earliestVerificationAt: "2026-12-28T16:17:00.000Z",
      retryGuidance: "Wait a moment.",
    });

    const res409 = conflictJsonResponse({
      httpStatus: 409,
      code: "PAYMENT_HELD",
      attemptId: "att_1",
      cartVersion: "v2",
      retryAfterSeconds: 10,
      earliestVerificationAt: "2026-12-28T16:17:00.000Z",
      retryGuidance: "Held.",
    });
    expect(res409.status).toBe(409);
    expect(res409.headers.get("Retry-After")).toBeNull();
    expect(await res409.json()).toMatchObject({ earliestVerificationAt: "2026-12-28T16:17:00.000Z" });
  });

  it("keeps failed payment POSTs on the error view instead of redirecting through loadPayPage location", () => {
    const err = { code: "PROVIDER_UNAVAILABLE" };
    expect(resolvePayPageMode(err, null)).toEqual({ kind: "error" });
    expect(resolvePayPageMode(err, { location: "/checkout/success" })).toEqual({ kind: "error" });
    expect(resolvePayPageMode(err, { form: { action: "https://test.authorize.net/payment/payment", origin: "https://test.authorize.net", token: "tok" } })).toEqual({ kind: "error" });
    expect(resolvePayPageMode(null, { location: "/checkout/success" })).toEqual({ kind: "redirect", location: "/checkout/success" });
    expect(resolvePayPageMode(null, { form: { action: "https://test.authorize.net/payment/payment", origin: "https://test.authorize.net", token: "tok" } }).kind).toBe("form");
    const acceptUi = {
      attemptId: "att_1",
      mode: "test" as const,
      apiLoginId: "login",
      clientKey: "key",
      scriptUrl: ACCEPT_UI_SCRIPTS.test,
      scriptOrigin: "https://jstest.authorize.net",
      connectOrigin: "https://apitest.authorize.net",
    };
    expect(resolvePayPageMode({ code: "CARD_DECLINED" }, { acceptUi })).toEqual({ kind: "accept_ui", acceptUi });
  });
});
