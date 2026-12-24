import { describe, expect, it, vi } from "vitest";

vi.mock("../../starter/src/features/store-host/index.js", () => ({ storeHost: {}, checkoutIsOpen: async () => true }));

import { GUEST_CHECKOUT_PROJECTION_SCHEMA } from "../../starter/src/features/guest-cart/checkout-protocol.js";
import { CART_COOKIE, type ServerCartContext } from "../../starter/src/features/guest-cart/server-cart.js";
import { loadServerCartPage, reviewError, type ServerCartPage } from "../../starter/src/features/guest-cart/server-view.js";

// Checkout starts only from the cart the shopper was shown (template-store#287). That Commerce refuses every other one
// is proven on the real plugins (packages/host/tests/integration), and the page itself in tests/host-checkout.
const token = (digit: string) => `review:${digit.repeat(64)}:1`;
const CHANGED = "Your cart or a price changed since you opened this page. Check your items and total, then continue.";

/** The checkout page for a cart Commerce answers with this review token. */
async function pageFor(reviewToken: unknown, lines = [{ catalogItemId: "east-map", quantity: 1 }]): Promise<ServerCartPage> {
  const url = new URL("https://shop.test/checkout");
  const checkout = { schema: GUEST_CHECKOUT_PROJECTION_SCHEMA, state: "pending", attemptId: null, redirectUrl: null, retryAfter: null, order: null };
  const answer = { ok: true, capabilityId: "cart1", checkout, cart: { lines, version: "v1", expiresAt: 1_900_000_000 }, ...(reviewToken === undefined ? {} : { reviewToken }) };
  return loadServerCartPage({
    url, request: new Request(url), locals: { emdash: { handlePublicPluginApiRoute: async () => ({ success: true, data: answer }) } },
    cookies: { get: (name: string) => (name === CART_COOKIE ? { value: "cart1.secret" } : undefined), set: () => {} },
  } as unknown as ServerCartContext, true);
}

describe("the cart a checkout form was drawn from", () => {
  it("is named by Commerce's own token for it, which anything unlike one never replaces", async () => {
    expect((await pageFor(token("a"))).reviewToken).toBe(token("a"));
    for (const odd of [undefined, null, 7, "", "with space", "\"><script>", "x".repeat(257)]) expect((await pageFor(odd)).reviewToken, String(odd)).toBeNull();
  });

  it("has to be the cart as it is now", async () => {
    const page = await pageFor(token("a"));
    expect(reviewError(page, token("a"))).toBeNull();
    // Another tab's change or a new price, and a form from before the store named carts at all.
    for (const posted of [token("b"), `${token("a")}0`, ""]) expect(reviewError(page, posted), posted).toBe(CHANGED);
  });

  it("goes on to Commerce when the page can't tell, but never unnamed", async () => {
    const page = await pageFor(undefined);
    expect(reviewError(page, token("a"))).toBeNull();
    expect(reviewError(page, "")).toBe("The cart is unavailable right now. Try again in a moment.");
  });

  it("is not asked for when nothing is in the cart: the page says that itself", async () => {
    const page = await pageFor(undefined, []);
    expect(page.view.empty).toBe(true);
    expect([reviewError(page, token("a")), reviewError(page, "")]).toEqual([null, null]);
  });
});
