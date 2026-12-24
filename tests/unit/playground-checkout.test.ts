import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  checkoutLimited,
  checkoutRouteKind,
  isCheckoutEnabled,
  offersCheckout,
  getStorePass,
  resetStorePassCache,
  SANDBOX_RATE_LIMITED_MESSAGE,
  SANDBOX_CLIENT_IP_MESSAGE,
  readPaymentsConfig,
  SANDBOX_RATE_LIMIT_NOTICE,
  SANDBOX_TEST_CARD_NOTICE,
  showsSandboxCheckoutNotice,
  validateCheckoutBody,
  visitorIp,
} from "../../apps/playground/src/features/playground-checkout/index.js";
import { COMMERCE_REGISTRY_RUNTIME_ID } from "../../starter/src/features/guest-cart/checkout-protocol.js";

const startPath = `/_emdash/api/plugins/${COMMERCE_REGISTRY_RUNTIME_ID}/checkout/guest/start`;

describe("DINKUS_CHECKOUT_ENABLED gate", () => {
  it("is off by default and only exactly \"1\" enables it", () => {
    expect(isCheckoutEnabled({})).toBe(false);
    expect(isCheckoutEnabled({ DINKUS_CHECKOUT_ENABLED: "true" })).toBe(false);
    expect(isCheckoutEnabled({ DINKUS_CHECKOUT_ENABLED: "0" })).toBe(false);
    expect(isCheckoutEnabled({ DINKUS_CHECKOUT_ENABLED: "1" })).toBe(true);
  });

  it("keeps shipping stores as before and gates playground/demo on the flag", () => {
    for (const checkoutEnabled of [false, true]) {
      expect(offersCheckout({ profile: "shipping", isPlayground: false, checkoutEnabled })).toBe(true);
      expect(offersCheckout({ profile: "proof", isPlayground: false, checkoutEnabled })).toBe(false);
      expect(offersCheckout({ profile: "proof", isPlayground: true, checkoutEnabled })).toBe(checkoutEnabled);
      expect(offersCheckout({ profile: "shipping", isPlayground: true, checkoutEnabled })).toBe(checkoutEnabled);
      expect(offersCheckout({ profile: "proof", isPlayground: false, isDemo: true, checkoutEnabled })).toBe(checkoutEnabled);
    }
  });

  it("shows the sandbox notice only for playground/demo with the flag on", () => {
    expect(showsSandboxCheckoutNotice({ profile: "proof", isPlayground: true, checkoutEnabled: true })).toBe(true);
    expect(showsSandboxCheckoutNotice({ profile: "proof", isPlayground: true, checkoutEnabled: false })).toBe(false);
    expect(showsSandboxCheckoutNotice({ profile: "shipping", isPlayground: false, checkoutEnabled: true })).toBe(false);
  });
});

describe("sandbox checkout notice", () => {
  it("names the test card and the public per-visitor limit", () => {
    expect(SANDBOX_TEST_CARD_NOTICE).toContain("4242 4242 4242 4242");
    expect(SANDBOX_TEST_CARD_NOTICE).toMatch(/a future expiry date/);
    expect(SANDBOX_TEST_CARD_NOTICE).toMatch(/a CVC/);
    expect(SANDBOX_RATE_LIMIT_NOTICE).toBe("Each visitor is limited to 3 checkouts per 10 minutes.");
  });

  it("renders both notices on the cart and checkout and never pre-fills card fields", () => {
    const notice = readFileSync("starter/src/features/guest-cart/TestCheckoutNotice.astro", "utf8");
    expect(notice).toContain("{notice.card}");
    expect(notice).toContain("{notice.limit}");
    expect(notice).not.toMatch(/<input|<form/);
    const cart = readFileSync("starter/src/pages/cart.astro", "utf8");
    expect(cart).toContain("{testCheckoutNotice && <TestCheckoutNotice notice={testCheckoutNotice} />}");
    const checkout = readFileSync("starter/src/pages/checkout/index.astro", "utf8");
    expect(checkout).toContain("{testCheckoutNotice && <TestCheckoutNotice notice={testCheckoutNotice} />}");
    for (const file of [
      "starter/src/pages/cart.astro",
      "starter/src/pages/checkout/index.astro",
      "starter/src/features/guest-cart/GuestCart.astro",
      "starter/src/features/guest-cart/GuestCheckout.astro",
      "apps/playground/src/features/playground-checkout/index.ts",
    ]) {
      expect(readFileSync(file, "utf8")).not.toMatch(/cc-number|card-number|value="4242/i);
    }
  });
});

describe("checkout body validation", () => {

  it("recognizes only the guest checkout routes", () => {
    expect(checkoutRouteKind(startPath)).toBe("start");
    expect(checkoutRouteKind(startPath.replace("start", "prepare"))).toBe("prepare");
    expect(checkoutRouteKind(startPath.replace("start", "cart"))).toBe("cart");
    expect(checkoutRouteKind(startPath.replace("start", "status"))).toBeNull();
    expect(checkoutRouteKind(`${startPath}/x`)).toBeNull();
    // The retired native copy's path is no checkout route (template-one-build-registry-20261031).
    expect(checkoutRouteKind("/_emdash/api/plugins/dinkus-commerce/checkout/guest/start")).toBeNull();
    expect(checkoutRouteKind("/_emdash/api/plugins/other/checkout/guest/start")).toBeNull();
    expect(checkoutRouteKind("/cart")).toBeNull();
  });

  it("accepts a saved-cart start with optional contact, and cart reads and whole replacements", () => {
    expect(validateCheckoutBody("start", "{}")).toEqual({ ok: true });
    expect(validateCheckoutBody("start", JSON.stringify({
      contact: { email: "a@example.test", delivery: { name: "A", line1: "1 St", city: "X", postalCode: "1", country: "US" } },
    }))).toEqual({ ok: true });
    expect(validateCheckoutBody("start", JSON.stringify({
      contact: { email: "a@example.test", billing: { name: "B", line1: "2 St", city: "Y", postalCode: "2", country: "CA" } },
    }))).toEqual({ ok: true });
    expect(validateCheckoutBody("prepare", "{}")).toEqual({ ok: true });
    expect(validateCheckoutBody("cart", "{}")).toEqual({ ok: true });
    expect(validateCheckoutBody("cart", JSON.stringify({ version: null, lines: [{ catalogItemId: "item_1", quantity: 1 }] }))).toEqual({ ok: true });
    expect(validateCheckoutBody("cart", JSON.stringify({
      version: "v1", key: "retry-1", lines: [{ productId: "prod_1", options: { Size: "M" }, quantity: 2 }],
    }))).toEqual({ ok: true });
    expect(validateCheckoutBody("cart", JSON.stringify({ version: "v1", lines: [] }))).toEqual({ ok: true });
  });

  it("rejects client prices, unknown fields and malformed carts", () => {
    const badStart = [
      JSON.stringify({ lines: [{ catalogItemId: "item_1", quantity: 1 }] }),
      JSON.stringify({ amount: { minor: "1" } }),
      JSON.stringify({ contact: { email: "nope" } }),
      JSON.stringify({ contact: { email: "a@example.test", billing: { name: "B", cardNumber: "4242" } } }),
      JSON.stringify({ contact: { email: "a@example.test", billing: "same" } }),
      "not json",
      "[]",
      `{"contact":"${"x".repeat(5000)}"}`,
    ];
    for (const body of badStart) expect(validateCheckoutBody("start", body).ok).toBe(false);
    const badCart = [
      JSON.stringify({ lines: [{ catalogItemId: "item_1", quantity: 1 }] }),
      JSON.stringify({ version: null, lines: [{ catalogItemId: "item_1", quantity: 1, price: 1 }] }),
      JSON.stringify({ version: null, lines: [{ catalogItemId: "../x", quantity: 1 }] }),
      JSON.stringify({ version: null, lines: [{ catalogItemId: "item_1", quantity: 0 }] }),
      JSON.stringify({ version: null, lines: [{ catalogItemId: "item_1", quantity: 100 }] }),
      JSON.stringify({ version: null, lines: Array.from({ length: 41 }, (_, i) => ({ catalogItemId: `i${i}`, quantity: 1 })) }),
      JSON.stringify({ version: 7, lines: [] }),
      JSON.stringify({ version: null, lines: [], attemptId: "att_1" }),
      JSON.stringify({ version: null, lines: [{ productId: "p", options: { Size: 3 }, quantity: 1 }] }),
    ];
    for (const body of badCart) expect(validateCheckoutBody("cart", body).ok).toBe(false);
    expect(validateCheckoutBody("prepare", JSON.stringify({ price: 1 })).ok).toBe(false);
  });

  it("fails closed when the limiter is missing or denies", async () => {
    const request = new Request("https://p.test/x", { headers: { "cf-connecting-ip": "1.2.3.4" } });
    expect(await checkoutLimited(request, undefined)).toBe(true);
    expect(await checkoutLimited(request, { limit: async () => ({ success: false }) })).toBe(true);
    const limit = vi.fn(async () => ({ success: true }));
    expect(await checkoutLimited(request, { limit })).toBe(false);
    expect(limit).toHaveBeenCalledWith({ key: "checkout:1.2.3.4" });
  });

  it("guards checkout routes in middleware before seeding the playground DB", () => {
    const middleware = readFileSync("apps/playground/src/store-middleware.ts", "utf8");
    expect(middleware.indexOf("guardSandboxCheckout(context.request"))
      .toBeLessThan(middleware.indexOf("await seedVisitorStore("));
    expect(middleware.indexOf("guardSandboxCheckout(context.request"))
      .toBeLessThan(middleware.indexOf("withCheckoutVisitor("));
  });
});

describe("Payments config and store pass", () => {
  const storeKey = `dk_store_${"a".repeat(43)}`;
  const config = { baseUrl: "https://payments.example", storeKey };
  const passFetchImpl = vi.fn(async () => Response.json({ access_token: "h.p.s", token_type: "Bearer", expires_in: 300 }));
  beforeEach(() => { resetStorePassCache(); passFetchImpl.mockClear(); });

  it("reads PAYMENTS_URL and PAYMENTS_STORE_KEY, https and dk_store_ only", () => {
    expect(readPaymentsConfig({})).toBeNull();
    expect(readPaymentsConfig({ PAYMENTS_URL: "http://payments.example", PAYMENTS_STORE_KEY: storeKey })).toBeNull();
    expect(readPaymentsConfig({ PAYMENTS_URL: "https://payments.example/", PAYMENTS_STORE_KEY: "dk_store_short" })).toBeNull();
    expect(readPaymentsConfig({ PAYMENTS_URL: "https://payments.example/", PAYMENTS_CHECKOUT_TOKEN: "h.p.s" })).toBeNull();
    expect(readPaymentsConfig({ PAYMENTS_URL: "https://payments.example/", PAYMENTS_STORE_KEY: storeKey }))
      .toEqual({ baseUrl: "https://payments.example", storeKey });
  });

  it("trades the store key for a pass and caches it until 60 s before expiry", async () => {
    let now = 1_000_000;
    const deps = { fetchImpl: passFetchImpl as never, now: () => now };
    expect(await getStorePass(config, deps)).toBe("h.p.s");
    const [url, init] = passFetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://dinkuskit.com/api/store-passes");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${storeKey}`);
    expect(JSON.parse(init.body as string)).toEqual({ site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" });
    now += 239_000;
    expect(await getStorePass(config, deps)).toBe("h.p.s");
    expect(passFetchImpl).toHaveBeenCalledTimes(1);
    now += 2_000; // past expires_in - 60 s
    await getStorePass(config, deps);
    expect(passFetchImpl).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the exchange fails or returns a bad pass, and never logs", async () => {
    const log = vi.spyOn(console, "error");
    const bad = [
      async () => Response.json({ error: "invalid_store_key" }, { status: 401 }),
      async () => Response.json({ error: "service_not_enabled" }, { status: 403 }),
      async () => Response.json({ access_token: "nope", token_type: "Bearer", expires_in: 300 }),
      async () => Response.json({ access_token: "h.p.s", token_type: "Bearer", expires_in: 30 }),
      async () => { throw new Error("network"); },
    ];
    for (const fetchImpl of bad) {
      resetStorePassCache();
      expect(await getStorePass(config, { fetchImpl: fetchImpl as never })).toBeNull();
    }
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("keeps the rate-limit and client-IP refusals local to the middleware", () => {
    expect(SANDBOX_RATE_LIMITED_MESSAGE).toContain("Each visitor is limited to 3 checkouts per 10 minutes.");
    expect(SANDBOX_CLIENT_IP_MESSAGE).toMatch(/try again/);
    expect(visitorIp(new Request("https://p.test/"))).toBeNull();
    expect(visitorIp(new Request("https://p.test/", { headers: { "cf-connecting-ip": "not an ip" } }))).toBeNull();
    expect(visitorIp(new Request("https://p.test/", { headers: { "cf-connecting-ip": "2001:db8::1" } }))).toBe("2001:db8::1");
    const middleware = readFileSync("apps/playground/src/store-middleware.ts", "utf8");
    expect(middleware).toContain("checkoutJsonError(429, SANDBOX_RATE_LIMITED_MESSAGE)");
    expect(middleware).toMatch(/kind === "start" && !visitorIp\(request\)\) \{\s*return checkoutJsonError\(400, SANDBOX_CLIENT_IP_MESSAGE\)/);
  });

  it("success page confirms only through Commerce's paid order for the cart cookie", () => {
    const page = readFileSync("starter/src/pages/checkout/success.astro", "utf8");
    expect(page).toContain("<GuestCheckoutReturn result={result} contactHref={contactHref} />");
    expect(page).toContain("loadCheckoutReturn(");
    // No caller-selected Stripe session id is looked up under the shared playground credential.
    expect(page).not.toMatch(/session_id|lookupCheckoutReceipt|PAYMENTS_STORE_KEY|getStorePass/);
    expect(page).not.toMatch(/wakes\?|ackWake|wake-client/);
    expect(readFileSync("apps/playground/src/features/playground-checkout/index.ts", "utf8")).not.toContain("/v1/checkout/receipt");
  });
});

describe("playground flat-rate shipping", () => {
  it("is a flat USD Commerce shipping configuration (no Ship labels)", async () => {
    const source = readFileSync("apps/playground/src/features/playground/flat-rate-shipping.ts", "utf8");
    expect(source).toMatch(/PLAYGROUND_FLAT_RATE_SHIPPING = Object\.freeze\(\{\s*configurationId: "playground-flat-rate",\s*revision: 1,\s*mode: "flat" as const,\s*amount: Object\.freeze\(\{ currency: "USD" as const, minor: "500" \}\)/);
  });
});
