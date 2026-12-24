/**
 * What a demo's pages run on instead of the merchant's services (../store-host/services.ts). Nothing here happens by
 * itself: src/playground-middleware.ts and src/middleware.ts call it for one request at a time.
 */
import { PLAYGROUND_CHECKOUT } from "../playground-checkout/cart-guard.js";
import {
  isCheckoutEnabled,
  playgroundCheckoutConfigured,
  playgroundEnvOf,
  SANDBOX_RATE_LIMIT_NOTICE,
  SANDBOX_SESSION_NOTICE,
  SANDBOX_TEST_CARD_NOTICE,
  showsSandboxCheckoutNotice,
} from "../playground-checkout/index.js";
import { storeServices, type TestCheckoutNotice } from "../store-host/services.js";
import { readStorefrontProfile } from "../store-shell/profile.js";
import { START_REAL_STORE_URL } from "./contract.js";
import { demoPlaceholderImage } from "./demo-products.js";

const TEST_CHECKOUT_NOTICE: TestCheckoutNotice = Object.freeze({
  card: SANDBOX_TEST_CARD_NOTICE,
  limit: SANDBOX_RATE_LIMIT_NOTICE,
  receipt: SANDBOX_SESSION_NOTICE,
});

function testCheckout(isPlayground: boolean, configured: boolean) {
  const gate = { profile: readStorefrontProfile(), isPlayground, isDemo: !isPlayground };
  return {
    testCheckoutNotice: showsSandboxCheckoutNotice({ ...gate, checkoutEnabled: isCheckoutEnabled() }) ? TEST_CHECKOUT_NOTICE : null,
    testCheckoutOpen: showsSandboxCheckoutNotice({ ...gate, checkoutEnabled: configured }),
  };
}

/**
 * Makes this request's store the playground visitor's own. EmDash's playground middleware has to have opened the
 * visitor's database first.
 */
export function providePlaygroundStore(locals: object): void {
  const db = (locals as { __playgroundDb?: unknown }).__playgroundDb;
  if (!db) throw new Error("PLAYGROUND_DATABASE: this request has no visitor's database, so it is no playground store.");
  const env = playgroundEnvOf(locals) ?? process.env;
  storeServices.provide(locals, {
    isDemoStore: true,
    database: async () => db,
    env,
    demoCheckout: PLAYGROUND_CHECKOUT,
    demoPlaceholderImage,
    startStoreUrl: START_REAL_STORE_URL,
    ...testCheckout(true, playgroundCheckoutConfigured(env)),
  });
}

/** The proof profile's demo catalog: a merchant's store, with art for the demo's products and word of test payments. */
export function provideDemoCatalog(locals: object): void {
  storeServices.provide(locals, { demoPlaceholderImage, ...testCheckout(false, playgroundCheckoutConfigured()) });
}
