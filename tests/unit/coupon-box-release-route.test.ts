import { beforeEach, describe, expect, it, vi } from "vitest";

// The shipped checkout POST / Pay sequence, exercised against real store code: checkCoupons (real ask + parse +
// hold), startServerCheckout (real Commerce start through the add-ons door), openPaymentUrl (real redirect gate)
// and releaseCouponsAfterReleasedCheckout. Only the two external plugins are faked, at the EmDash runtime seam
// the store calls them through; every wire body goes through the store's own real parsers, so a wrong route, a
// wrong fence, or a wrong ref fails here. The fake Coupons honors the documented release contract: a release
// deletes only the hold whose ref it names exactly, for that cart; one without a ref deletes that cart's holds.
const holds: { cart: string; ref: string }[] = [];
const releaseCalls: { cart: string; ref?: string }[] = [];
let answerCalls = 0;
let refCounter = 0;
let commerceState = "released-retry";
let couponsPresent = true;
let answerFails = false;
let releaseFails = false;
let omitRef = false;
let sawAddonsDoor = false;

const PROJECTION = "dinkuskit.commerce.guest-checkout-projection/v1";
const checkoutWire = (state: string) => ({
  schema: PROJECTION,
  state,
  attemptId: "att_1",
  redirectUrl: state === "pending" ? "https://checkout.stripe.com/c/pay/cs_test_1" : null,
  order: state === "paid" ? { orderId: "ord_1", receiptId: "rcp_1", lines: [{ catalogItemId: "mug", quantity: 1 }] } : null,
  retryAfter: state === "released-retry" ? "att_1" : null,
});
const wire = (checkout: unknown, cart?: unknown) => ({
  success: true,
  data: { ok: true, capabilityId: "cap-mine", ...(cart ? { cart } : {}), checkout },
});
const cartWire = wire(
  { schema: PROJECTION, state: "pending", attemptId: null, redirectUrl: null, order: null, retryAfter: null },
  { lines: [{ catalogItemId: "mug", quantity: 1 }], version: "v1", expiresAt: 1_900_000_000 },
);

const runtime = {
  configuredPlugins: couponsPresent ? [{ id: "dinkus-coupons" }] : [],
  getPluginRouteMeta: (id: string, path: string) => {
    if (path === "checkout/answer") return { public: false, methods: ["POST"] };
    if (["checkout/guest/prepare", "checkout/guest/cart", "checkout/guest/start"].includes(path)) {
      return { public: true, methods: ["POST"] };
    }
    return null;
  },
  handlePluginApiRoute: async (id: string, method: string, path: string, request: Request) => {
    if (path === "checkout/answer") {
      if (!couponsPresent || answerFails) throw new Error("Coupons did not answer");
      answerCalls++;
      const body = JSON.parse(await request.text()) as { cart: string; hold?: boolean };
      const ref = omitRef ? undefined : `h_${++refCounter}.c_${refCounter}`;
      if (body.hold && !omitRef) holds.push({ cart: body.cart, ref: ref! });
      return {
        success: true,
        data: {
          codes: [{ code: "SAVE10", ok: true, off: "1800", freeShipping: false }],
          answer: {
            from: "dinkus-coupons",
            ...(ref ? { ref } : {}),
            codes: ["SAVE10"],
            lines: [{ item: "mug", price: "1800", qty: 1, off: "1800" }],
          },
        },
      };
    }
    if (path === "checkout/release") {
      if (releaseFails) throw new Error("Coupons release refused");
      const body = JSON.parse(await request.text()) as { cart: string; ref?: string };
      releaseCalls.push(body);
      for (let index = holds.length - 1; index >= 0; index--) {
        if (holds[index]!.cart !== body.cart) continue;
        if (body.ref === undefined || holds[index]!.ref === body.ref) holds.splice(index, 1);
      }
      return { success: true, data: {} };
    }
    if (path === "checkout/addons/start") {
      sawAddonsDoor = true;
      return wire(checkoutWire(commerceState));
    }
    throw new Error(`unknown private route ${path}`);
  },
  handlePublicPluginApiRoute: async (_id: string, _method: string, path: string, _request: Request) => {
    if (path === "checkout/guest/cart") return cartWire;
    if (path === "checkout/guest/start") return wire(checkoutWire(commerceState));
    throw new Error(`unknown public route ${path}`);
  },
};
vi.mock("emdash/middleware", () => ({ withEmDashRuntime: async (run: (r: unknown) => Promise<unknown>) => run(runtime) }));
vi.mock("../../src/features/coupons/lines.js", () => ({
  couponLines: async () => [{ item: "mug", product: "mug", price: "1800", quantity: 1, sale: false, categories: [] }],
}));

const { checkCoupons, releaseCouponsAfterReleasedCheckout } = await import("../../src/features/coupons/checkout.js");
const { startServerCheckout } = await import("../../src/features/guest-cart/server-cart.js");
const { openPaymentUrl } = await import("../../src/features/guest-cart/server-view.js");

const cartKey = "cap-mine." + "s".repeat(64);
const page = { result: { ok: true, cart: { lines: [{ catalogItemId: "mug", quantity: 1 }] } } } as never;
const ctx = () => {
  const jar = new Map<string, string>([["dk_cart", cartKey]]);
  return {
    locals: { emdash: runtime },
    request: new Request("https://store.example/checkout", { method: "POST" }),
    url: new URL("https://store.example/checkout"),
    cookies: {
      get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
      set: (name: string, value: string) => jar.set(name, value),
    },
  } as never;
};
const email = "sam@example.test";
const contact = { email } as never;

// The Pay sequence from /checkout's POST handler, same calls in the same order.
async function pay() {
  const context = ctx();
  const checked = await checkCoupons(context, page, ["SAVE10"], email, true);
  if (!checked.ok) return "stopped";
  const started = await startServerCheckout(context, contact, false, checked.answer ? [checked.answer] : []);
  if (!started) return "stopped";
  if (started.ok && started.checkout.state === "paid") return "success";
  if (started.ok && openPaymentUrl(started)) return "redirect";
  await releaseCouponsAfterReleasedCheckout(context, page, checked.answer, started);
  return "error-page";
}

describe("the shipped checkout Pay sequence and the coupon hold", () => {
  beforeEach(() => {
    holds.length = 0;
    releaseCalls.length = 0;
    answerCalls = 0;
    refCounter = 0;
    commerceState = "released-retry";
    couponsPresent = true;
    runtime.configuredPlugins = [{ id: "dinkus-coupons" }];
    answerFails = false;
    releaseFails = false;
    omitRef = false;
    sawAddonsDoor = false;
  });

  it("checkout failure with no payment session releases the exact coupon hold reference cleanly", async () => {
    await expect(pay()).resolves.toBe("error-page");
    expect(sawAddonsDoor).toBe(true);
    expect(answerCalls).toBe(1);
    expect(releaseCalls).toEqual([{ cart: "cap-mine", ref: "h_1.c_1" }]);
    expect(holds).toEqual([]);
  });

  it("a checkout that created a payment session (or was paid) never calls coupon release", async () => {
    commerceState = "pending";
    await expect(pay()).resolves.toBe("redirect");
    expect(releaseCalls).toEqual([]);
    expect(holds.map((hold) => hold.ref)).toEqual(["h_1.c_1"]);

    holds.length = 0;
    refCounter = 0;
    commerceState = "paid";
    await expect(pay()).resolves.toBe("success");
    expect(releaseCalls).toEqual([]);
    expect(holds.map((hold) => hold.ref)).toEqual(["h_1.c_1"]);
  });

  it("a failure that may still create its payment session keeps the hold", async () => {
    commerceState = "recoverable-failure";
    await expect(pay()).resolves.toBe("error-page");
    expect(releaseCalls).toEqual([]);
    expect(holds.map((hold) => hold.ref)).toEqual(["h_1.c_1"]);
  });

  it("a delayed stale release with an older hold reference cannot delete a successor or another cart's hold", async () => {
    holds.push({ cart: "cap-victim", ref: "h_9.c_9" });
    const context = ctx();
    // First Pay holds h_1; its start is the released-retry fence, as the shopper's first attempt.
    const first = await checkCoupons(context, page, ["SAVE10"], email, true);
    const started = await startServerCheckout(context, contact, false, first.answer ? [first.answer] : []);
    // A successor Pay (or another tab) places a new hold before the first attempt's release runs.
    await checkCoupons(context, page, ["SAVE10"], email, true);
    // The first attempt's delayed release lands now, carrying only its own older ref.
    await releaseCouponsAfterReleasedCheckout(context, page, first.answer, started);
    expect(releaseCalls).toEqual([{ cart: "cap-mine", ref: "h_1.c_1" }]);
    expect(holds.map((hold) => `${hold.cart}:${hold.ref}`).sort()).toEqual(["cap-mine:h_2.c_2", "cap-victim:h_9.c_9"]);
    expect(releaseCalls.every((call) => call.ref !== "h_2.c_2" && call.ref !== "h_9.c_9")).toBe(true);
  });

  it("a held answer without a ref releases nothing on the failure path", async () => {
    omitRef = true;
    await expect(pay()).resolves.toBe("error-page");
    expect(releaseCalls).toEqual([]);
  });

  it("stays on the error page when Coupons is absent or its answer route fails", async () => {
    couponsPresent = false;
    runtime.configuredPlugins = [];
    await expect(pay()).resolves.toBe("stopped");
    expect(releaseCalls).toEqual([]);

    couponsPresent = true;
    runtime.configuredPlugins = [{ id: "dinkus-coupons" }];
    answerFails = true;
    await expect(pay()).resolves.toBe("stopped");
    expect(releaseCalls).toEqual([]);
  });

  it("a refused release still lands on the error page: checkout never fails because the hold gave back badly", async () => {
    releaseFails = true;
    await expect(pay()).resolves.toBe("error-page");
    expect(releaseCalls).toEqual([]);
  });
});
