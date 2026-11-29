import { beforeEach, describe, expect, it, vi } from "vitest";

// The store's runtime as EmDash hands it to server code, with Coupons installed and its private routes declared.
// Every private plugin call is recorded, so the test sees exactly what the store sends to Coupons' release route.
const calls: { id: string; method: string; path: string; body: unknown }[] = [];
let releaseThrows = false;
vi.mock("emdash/middleware", () => ({
  withEmDashRuntime: async (run: (runtime: unknown) => Promise<unknown>) => run({
    configuredPlugins: [{ id: "dinkus-coupons" }],
    getPluginRouteMeta: (id: string, path: string) =>
      id === "dinkus-coupons" && path === "checkout/answer" ? { public: false, methods: ["POST"] } : null,
    handlePluginApiRoute: async (id: string, method: string, path: string, request: Request) => {
      calls.push({ id, method, path, body: JSON.parse(await request.text()) as unknown });
      if (releaseThrows) throw new Error("Coupons did not answer");
      return { success: true, data: {} };
    },
  }),
}));

const { releaseCouponsAfterReleasedCheckout } = await import("../../src/features/coupons/checkout.js");

const ctx = {
  locals: {}, request: new Request("https://store.example/checkout", { method: "POST" }), url: new URL("https://store.example/checkout"),
  cookies: { get: (name: string) => (name === "dk_cart" ? { value: "cap-mine." + "s".repeat(64) } : undefined) },
} as never;
const page = (ok: boolean) => ({ result: ok ? { ok: true, cart: { lines: [{ catalogItemId: "mug", quantity: 1 }] } } : { ok: false, error: "NO_CART" } }) as never;
// The answer Coupons gave on Pay, holding the last use of LASTONE for this cart under this attempt's ref.
const answer = { from: "dinkus-coupons", ref: "h_1.c_2", codes: ["LASTONE"], lines: [{ item: "mug", price: "1800", qty: 1, off: "1800" }] } as never;

const started = (state: string, retryAfter: string | null = state === "released-retry" ? "att_1" : null) => ({
  ok: true,
  cart: { lines: [{ catalogItemId: "mug", quantity: 1 }], version: "v1", expiresAt: 1_900_000_000, itemCount: 1 },
  checkout: {
    schema: "dinkuskit.commerce.guest-checkout-projection/v1", state, attemptId: "att_1",
    redirectUrl: state === "pending" ? "https://checkout.stripe.com/c/pay/cs_test_1" : null, order: null, retryAfter,
  },
}) as never;
const refused = {
  ok: false, error: { code: "UNAVAILABLE", message: "The cart is unavailable right now. Try again in a moment." },
  // An error answer may carry the cart's last-known checkout; that alone is never this start's release fence.
  checkout: {
    schema: "dinkuskit.commerce.guest-checkout-projection/v1", state: "released-retry", attemptId: "att_0",
    redirectUrl: null, order: null, retryAfter: "att_0",
  },
} as never;

describe("a checkout Commerce released before a payment session existed gives the held uses back", () => {
  beforeEach(() => { calls.length = 0; releaseThrows = false; });

  it("releases this attempt's hold by cart and ref on the released-retry fence, so the next shopper can use the code", async () => {
    await releaseCouponsAfterReleasedCheckout(ctx, page(true), answer, started("released-retry"));
    expect(calls).toEqual([{
      id: "dinkus-coupons", method: "POST", path: "checkout/release",
      body: { cart: "cap-mine", ref: "h_1.c_2" },
    }]);
  });

  it("keeps the hold on recoverable-failure: the attempt may still create its payment session", async () => {
    await releaseCouponsAfterReleasedCheckout(ctx, page(true), answer, started("recoverable-failure"));
    expect(calls).toEqual([]);
  });

  it("keeps the hold when checkout started (pending with a payment page) or was paid", async () => {
    await releaseCouponsAfterReleasedCheckout(ctx, page(true), answer, started("pending"));
    await releaseCouponsAfterReleasedCheckout(ctx, page(true), answer, started("paid"));
    expect(calls).toEqual([]);
  });

  it("keeps the hold on an unavailable or otherwise refused start, whose outcome is unknown", async () => {
    await releaseCouponsAfterReleasedCheckout(ctx, page(true), answer, refused);
    expect(calls).toEqual([]);
  });

  it("keeps the hold when released-retry does not name its own attempt as the retry fence", async () => {
    await releaseCouponsAfterReleasedCheckout(ctx, page(true), answer, started("released-retry", "att_other"));
    await releaseCouponsAfterReleasedCheckout(ctx, page(true), answer, started("released-retry", null));
    expect(calls).toEqual([]);
  });

  it("releases nothing when Pay held nothing, or for a cart key Commerce refused", async () => {
    await releaseCouponsAfterReleasedCheckout(ctx, page(true), null, started("released-retry"));
    await releaseCouponsAfterReleasedCheckout(ctx, page(false), answer, started("released-retry"));
    expect(calls).toEqual([]);
  });

  it("releases nothing without the hold's exact ref: never a cart-wide release that could delete a successor", async () => {
    const noRef = { from: "dinkus-coupons", codes: ["LASTONE"], lines: [{ item: "mug", price: "1800", qty: 1, off: "1800" }] } as never;
    const emptyRef = { from: "dinkus-coupons", ref: "", codes: ["LASTONE"], lines: [{ item: "mug", price: "1800", qty: 1, off: "1800" }] } as never;
    await releaseCouponsAfterReleasedCheckout(ctx, page(true), noRef, started("released-retry"));
    await releaseCouponsAfterReleasedCheckout(ctx, page(true), emptyRef, started("released-retry"));
    expect(calls).toEqual([]);
  });

  it("does not fail checkout when the release call itself fails", async () => {
    releaseThrows = true;
    await expect(releaseCouponsAfterReleasedCheckout(ctx, page(true), answer, started("released-retry"))).resolves.toBeUndefined();
    expect(calls.map((call) => call.path)).toEqual(["checkout/release"]);
  });
});
