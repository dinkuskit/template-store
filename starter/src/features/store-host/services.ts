import { createStoreServices, type StoreServices } from "@dinkuskit/host";
import type { DemoCheckout } from "../guest-cart/server-cart.js";

/** What the cart, the checkout and the return page say where payments are only tests. */
export type TestCheckoutNotice = Readonly<{ card: string; limit: string; receipt: string }>;

/**
 * What the storefront runs on, request by request. Below is a merchant's store. A demo is given its own by the
 * middleware that makes it one: a hosted demo's own, which runs before the store's, and src/middleware.ts for the proof
 * profile's demo catalog. Pages and features ask here and never look for a demo themselves.
 */
export interface StorefrontServices extends StoreServices {
  /** What src/middleware.ts upgrades, or fills for a demo. EmDash itself opens the one that pages read their content from. */
  database: () => Promise<unknown>;
  env: Readonly<Record<string, unknown>>;
  /** A demo store's own checkout. Every other store's goes through @dinkuskit/host. */
  demoCheckout: DemoCheckout | null;
  /** A demo's middleware has checked this request to Commerce's checkout itself, and answers for what comes back. */
  checkoutAdmitted: boolean;
  /** Art for a demo catalog product without an image, by its SKU and its page's entry id. */
  demoPlaceholderImage: (sku: string, entryId: string | null | undefined) => string | null;
  /** Where a demo store's visitor goes to start a real store. */
  startStoreUrl: string | null;
  testCheckoutNotice: TestCheckoutNotice | null;
  /** The product page says that checkout is a test. */
  testCheckoutOpen: boolean;
}

export const storeServices = createStoreServices<StorefrontServices>({
  database: async () => (await import("emdash/runtime")).getDb(),
  env: process.env,
  demoCheckout: null,
  checkoutAdmitted: false,
  demoPlaceholderImage: () => null,
  startStoreUrl: null,
  testCheckoutNotice: null,
  testCheckoutOpen: false,
});
