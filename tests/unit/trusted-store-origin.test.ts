/**
 * Where the store is comes from its settings, never from a request, so no request can have a payment, a Commerce call
 * or a cart write answered as another site's.
 */
import * as hostPackage from "@dinkuskit/host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ startCheckout: vi.fn(), settleCheckout: vi.fn() }));
vi.mock("../../starter/src/features/store-host/index.js", () => ({ storeHost: host, checkoutIsOpen: async () => true }));

import { SUPPORTED_GUEST_CHECKOUT_ROUTES } from "../../starter/src/features/guest-cart/checkout-admission.js";
import { startServerCheckout } from "../../starter/src/features/guest-cart/host-checkout.js";
import { CART_COOKIE, readServerCart, sameStoreRequest, trustedStoreOrigin, type ServerCartContext } from "../../starter/src/features/guest-cart/server-cart.js";
import { stripePageUrl } from "../../starter/src/features/guest-cart/server-view.js";
import { playgroundCheckoutConfigured, readTrustedReturnOrigin, visitorIp } from "../../apps/playground/src/features/playground-checkout/index.js";
import { providePlaygroundStore } from "../../apps/playground/src/features/playground/store-services.js";

const STORE = "https://store.example";
/** Addresses that look like the store's, or like none, and lead elsewhere. */
const EVIL = [
  "//evil.example", "javascript:alert(1)", "https://store.example@evil.example", "https://store.example\\@evil.example",
  "https://store.example/shop", "https://store.example/?next=https://evil.example", "https://store.example/#//evil.example",
];
const HOSTILE_HEADERS = {
  host: "evil.example", origin: "https://evil.example", referer: "https://evil.example/checkout", "x-forwarded-host": "evil.example",
  "x-forwarded-proto": "https", forwarded: "host=evil.example;proto=https", "x-original-url": "https://evil.example/", "sec-fetch-site": "same-origin",
};

function context(headers: Record<string, string>, { path = "/checkout", locals = {}, at = "https://evil.example" } = {}) {
  const dispatch = vi.fn(async (_id: string, _method: string, _path: string, _request: Request) => ({ success: true, data: { ok: false, error: { code: "CAPABILITY_DENIED", message: "x" } } }));
  const url = new URL(path, at);
  const jar = new Map([[CART_COOKIE, "cart1.secret"]]);
  const ctx = {
    locals: Object.assign(locals, { emdash: {
      handlePublicPluginApiRoute: dispatch, getRuntimePluginSettingsSchema: () => ({}),
      getPluginRouteMeta: (_id: string, route: string) => (SUPPORTED_GUEST_CHECKOUT_ROUTES.includes(route as never) ? { public: true, methods: ["POST"] } : null),
    } }),
    url, request: new Request(url, { method: "POST", headers }),
    cookies: { get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined), set: () => undefined, delete: () => undefined },
  } as unknown as ServerCartContext;
  return { ctx, dispatch };
}

beforeEach(() => vi.stubEnv("EMDASH_SITE_URL", STORE));
afterEach(() => { vi.unstubAllEnvs(); host.startCheckout.mockReset(); });

describe("the trusted return origin", () => {
  it("is read by @dinkuskit/host for every store, the playground included", () => {
    expect(readTrustedReturnOrigin).toBe(hostPackage.readTrustedReturnOrigin);
    expect(visitorIp).toBe(hostPackage.visitorIp);
    expect(readTrustedReturnOrigin()).toBe(STORE);
  });

  it.each(EVIL)("closes the playground's checkout instead of returning a payment to %s", (site) => {
    const env = { DINKUS_CHECKOUT_ENABLED: "1", PAYMENTS_URL: "https://payments.example", PAYMENTS_STORE_KEY: `dk_store_${"k".repeat(43)}`, PAYMENTS_STRIPE_ACCOUNT_ID: "acct_TEST1" };
    expect(playgroundCheckoutConfigured({ ...env, EMDASH_SITE_URL: STORE })).toBe(true);
    expect(readTrustedReturnOrigin({ ...env, EMDASH_SITE_URL: site })).toBeNull();
    expect(playgroundCheckoutConfigured({ ...env, EMDASH_SITE_URL: site })).toBe(false);
  });
});

describe("a request that claims another origin", () => {
  it("is still answered as the configured store", () => {
    for (const [name, value] of Object.entries(HOSTILE_HEADERS)) expect(trustedStoreOrigin(context({ [name]: value }).ctx), name).toBe(STORE);
    expect(trustedStoreOrigin(context(HOSTILE_HEADERS).ctx)).toBe(STORE);
    const forged = { __playgroundEnv: { EMDASH_SITE_URL: "https://evil.example" }, env: { EMDASH_SITE_URL: "https://evil.example" } };
    expect(trustedStoreOrigin(context(HOSTILE_HEADERS, { locals: forged }).ctx)).toBe(STORE);
  });

  it("sends Commerce the store's origin, not its own", async () => {
    const { ctx, dispatch } = context(HOSTILE_HEADERS);
    await readServerCart(ctx);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const sent = dispatch.mock.calls[0]![3];
    expect([new URL(sent.url).origin, sent.headers.get("origin"), sent.headers.get("referer"), sent.headers.get("x-forwarded-host")]).toEqual([STORE, STORE, null, null]);
  });

  it("can't write to the cart from another site, however it spells the store's name", () => {
    const from = (headers: Record<string, string>) => sameStoreRequest(context(headers, { at: STORE }).ctx);
    expect(from({ origin: STORE })).toBe(true);
    for (const origin of ["https://evil.example", "https://store.example@evil.example", "https://store.example.evil.example", "http://store.example", "https://store.example:8443", "javascript:alert(1)", "//store.example"]) {
      expect(from({ origin, "x-forwarded-host": "store.example", referer: `${STORE}/cart` }), origin).toBe(false);
    }
    for (const site of ["cross-site", "same-site"]) expect(from({ origin: STORE, "sec-fetch-site": site }), site).toBe(false);
  });

  it("can't choose where a payment comes back to", async () => {
    host.startCheckout.mockResolvedValue({ status: "refused", code: "INVALID_CART", message: "x" });
    for (const evil of ["https://evil.example", ...EVIL]) {
      const query = new URLSearchParams({ successUrl: evil, cancelUrl: evil, return: evil, returnTo: evil, next: evil, redirect: evil });
      await startServerCheckout(context(HOSTILE_HEADERS, { path: `/checkout?${query}` }).ctx, { email: "shopper@example.test" }, { reviewToken: "review", held: null });
      expect(host.startCheckout).toHaveBeenLastCalledWith(expect.objectContaining({ successUrl: "/checkout/success", cancelUrl: "/cart" }));
    }
  });

  it("can't send the shopper to a payment page that isn't Stripe's", () => {
    expect(stripePageUrl("https://checkout.stripe.com/c/pay/1")).toBe("https://checkout.stripe.com/c/pay/1");
    for (const evil of ["https://evil.example", ...EVIL, "https://checkout.stripe.com@evil.example", "https://evil.example\\@checkout.stripe.com", "https://checkout.stripe.com.evil.example/c/pay/1", "http://checkout.stripe.com/c/pay/1", "https://checkout.stripe.com:8443/c/pay/1"]) {
      expect(stripePageUrl(evil), evil).toBeNull();
    }
  });
});

it("a playground visitor's store goes by the playground's own settings, not by the address the Worker was asked at", () => {
  const locals = { __playgroundDb: {}, __playgroundEnv: { EMDASH_SITE_URL: "https://playground.example" } };
  providePlaygroundStore(locals);
  expect(trustedStoreOrigin(context(HOSTILE_HEADERS, { locals }).ctx)).toBe("https://playground.example");
});
