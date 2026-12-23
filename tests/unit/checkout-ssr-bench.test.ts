import { describe, expect, it } from "vitest";
import {
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
} from "../../src/features/guest-cart/index.js";
import {
  CART_COOKIE,
  CART_COUNT_COOKIE,
  resetContactRequirementsCacheForTest,
  startPlaygroundCheckout,
  type ServerCartContext,
} from "../../src/features/guest-cart/server-cart.js";
import { loadGuestCheckoutSsrData } from "../../src/features/guest-cart/server-view.js";

const SUBREQUEST_MS = 15;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class VirtualSubrequestClock {
  now = 0;
  waves = 0;
  subrequests = 0;
  private queue: Array<{ finishAt: number; res: (v: unknown) => void; rej: (e: unknown) => void; fn: () => unknown }> = [];
  private scheduled = false;
  private prng: (() => number) | null;

  constructor(jitterSeed: number | null = null) {
    this.prng = jitterSeed === null ? null : mulberry32(jitterSeed);
  }

  schedule<T>(costMs: number, fn: () => T): Promise<T> {
    this.subrequests++;
    const cost = this.prng ? 1 + Math.floor(this.prng() * 25) : costMs;
    return new Promise<T>((res, rej) => {
      this.queue.push({ finishAt: this.now + cost, res: res as (v: unknown) => void, rej, fn });
      this.arm();
    });
  }

  private arm() {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (!this.queue.length) return;
      this.waves++;
      let minAt = Infinity;
      for (const item of this.queue) if (item.finishAt < minAt) minAt = item.finishAt;
      this.now = minAt;
      const ready: typeof this.queue = [];
      const pending: typeof this.queue = [];
      for (const item of this.queue) (item.finishAt <= minAt ? ready : pending).push(item);
      this.queue = pending;
      for (const item of ready) {
        try { item.res(item.fn()); } catch (err) { item.rej(err); }
      }
      if (this.queue.length) this.arm();
    });
  }
}

function makeFakeCookies(initial: Record<string, string>) {
  const jar = new Map(Object.entries(initial));
  return {
    jar,
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value); },
    delete: (name: string) => { jar.delete(name); },
  };
}

function createHarness(opts: {
  lineCount?: number;
  empty?: boolean;
  paidZeroDollar?: boolean;
  admitted?: boolean;
  couponsEnabled?: boolean;
  jitterSeed?: number | null;
} = {}) {
  const { lineCount = 5, empty = false, paidZeroDollar = false, admitted = true, couponsEnabled = true, jitterSeed = null } = opts;
  const clock = new VirtualSubrequestClock(jitterSeed);
  const routesCalled: string[] = [];
  const lines = empty ? [] : Array.from({ length: lineCount }, (_, i) => ({ catalogItemId: `item_${i}`, quantity: 1 }));
  let startedState: "pending" | "paid" = "pending";

  const runtime = {
    getRuntimePluginSettingsSchema: () => ({}),
    getPluginRouteMeta: (_id: string, path: string) => {
      if (path === "checkout/guest/readiness") return { public: true, methods: ["GET"] };
      if (path === "catalog/public" || path === "catalog/public/item") return { public: true, methods: ["GET"] };
      if (path.startsWith("checkout/guest/")) return { public: true, methods: ["POST"] };
      if (path === "checkout/addons/start") return { public: false, methods: ["POST"] };
      return null;
    },
    handlePublicPluginApiRoute: async (_id: string, _method: string, path: string, req: Request) => {
      routesCalled.push(path);
      return clock.schedule(SUBREQUEST_MS, () => {
        if (path === "checkout/guest/readiness") {
          return {
            success: true,
            data: admitted
              ? {
                  schema: "dinkuskit.commerce.checkout-readiness/v1",
                  status: "supported",
                  mode: "test",
                  contactRequirements: { requirePhoneNumber: false },
                }
              : { schema: "dinkuskit.commerce.checkout-readiness/v1", status: "unavailable" },
          };
        }
        if (path === "checkout/guest/cart") {
          const isPaid = startedState === "paid";
          return {
            success: true,
            data: {
              ok: true,
              capabilityId: "cap_bench",
              cart: { lines: isPaid ? [] : lines, version: "v1", expiresAt: 1_900_000_000 },
              checkout: {
                schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
                state: isPaid ? "paid" : "pending",
                attemptId: isPaid ? "att_zero" : null,
                redirectUrl: null,
                retryAfter: null,
                lines: [],
                order: isPaid ? { orderId: "ord_1", receiptId: "rcpt_1", lines: [{ catalogItemId: "item_0", name: "Item 0", quantity: 1, unitPrice: { currency: "USD", minor: "0" } }], total: { currency: "USD", minor: "0" } } : null,
              },
            },
          };
        }
        if (path === "catalog/public/item") {
          const itemId = new URL(req.url).searchParams.get("itemId") ?? "";
          const idx = lines.findIndex((l) => l.catalogItemId === itemId);
          if (idx === -1) return { success: true, data: null };
          return {
            success: true,
            data: {
              id: itemId,
              name: `Item ${idx}`,
              sku: `SKU-${idx}`,
              price: { currency: "USD", minor: "1500" },
              availability: { status: "in-stock", sellable: true, listable: true },
            },
          };
        }
        if (path === "catalog/public") {
          return {
            success: true,
            data: {
              products: lines.map((l, i) => ({
                id: l.catalogItemId,
                name: `Item ${i}`,
                sku: `SKU-${i}`,
                price: { currency: "USD", minor: "1500" },
                availability: { status: "in-stock", sellable: true, listable: true },
              })),
            },
          };
        }
        if (path === "checkout/guest/start") {
          if (paidZeroDollar) {
            startedState = "paid";
            return {
              success: true,
              data: {
                ok: true,
                capabilityId: "cap_bench",
                checkout: {
                  schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
                  state: "paid",
                  attemptId: "att_zero",
                  redirectUrl: null,
                  retryAfter: null,
                  lines: lines.map((l, i) => ({ catalogItemId: l.catalogItemId, name: `Item ${i}`, quantity: l.quantity, unitPrice: { currency: "USD", minor: "0" } })),
                  order: { orderId: "ord_1", receiptId: "rcpt_1", lines: [{ catalogItemId: "item_0", name: "Item 0", quantity: 1, unitPrice: { currency: "USD", minor: "0" } }], total: { currency: "USD", minor: "0" } },
                },
              },
            };
          }
          return {
            success: true,
            data: {
              ok: true,
              capabilityId: "cap_bench",
              checkout: {
                schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
                state: "pending",
                attemptId: "att_1",
                redirectUrl: "https://checkout.stripe.com/c/pay/cs_test_bench",
                retryAfter: null,
                lines: lines.map((l, i) => ({ catalogItemId: l.catalogItemId, name: `Item ${i}`, quantity: l.quantity, unitPrice: { currency: "USD", minor: "1500" } })),
                order: null,
              },
            },
          };
        }
        return { success: false, error: { code: "NOT_FOUND", message: path } };
      });
    },
  };

  const cookies = makeFakeCookies({ [CART_COOKIE]: "cap_bench.secret_token", [CART_COUNT_COOKIE]: String(lines.length) });
  const request = new Request("https://store.example.test/checkout", {
    method: "GET",
    headers: { "sec-fetch-site": "same-origin", [GUEST_CHECKOUT_CAPABILITY_HEADER]: "cap_bench.secret_token" },
  });
  const cartContext: ServerCartContext = {
    locals: { emdash: runtime } as unknown as App.Locals,
    request,
    url: new URL("https://store.example.test/checkout"),
    cookies: cookies as unknown as ServerCartContext["cookies"],
  };
  const couponsOff = { on: false, results: [], codes: [], discountMinor: null, freeShipping: false, message: null };
  const loadCouponBox = () => {
    routesCalled.push("coupons:installed");
    return clock.schedule(SUBREQUEST_MS, () => ({ ...couponsOff, on: couponsEnabled }));
  };

  return { clock, routesCalled, cookies, cartContext, couponsOff, loadCouponBox };
}

const VALID_CONTACT = {
  email: "shopper@example.test",
  delivery: { name: "Ada", line1: "1 Main St", city: "Asheville", region: "NC", postalCode: "28801", country: "US" },
  billing: { name: "Ada", line1: "1 Main St", city: "Asheville", region: "NC", postalCode: "28801", country: "US" },
};

describe("Checkout SSR & Start virtual-clock benchmark and equivalence", () => {
  it("verifies equivalence across deterministic and randomized completion schedules", async () => {
    resetContactRequirementsCacheForTest();
    // 1. Populated cart SSR + open-payment start
    const h = createHarness({ lineCount: 5, admitted: true, couponsEnabled: true });
    const ssr = await loadGuestCheckoutSsrData({
      cartContext: h.cartContext,
      playgroundAdmission: null,
      couponsOff: h.couponsOff,
      loadCouponBox: h.loadCouponBox,
    });
    const ssrMs = h.clock.now;
    const ssrDepth = h.clock.waves;
    const ssrSubrequests = h.clock.subrequests;

    expect(ssr.admitted).toBe(true);
    expect(ssr.page.view.empty).toBe(false);
    expect(ssr.page.view.snapshotError).toBeNull();
    expect(ssr.page.view.checkoutEnabled).toBe(true);
    expect(ssr.page.view.lines.length).toBe(5);
    for (const line of ssr.page.view.lines) {
      expect(line.regularText).toBe("$15.00");
      expect(line.lineTotalText).toBe("$15.00");
      expect(line.sellable).toBe(true);
      expect(line.reasonCode).toBeNull();
    }
    expect(ssr.page.view.subtotalText).toBe("$75.00");
    expect(ssr.coupons.on).toBe(true);
    expect(ssr.contactRequirements.phoneMode).toBe("hidden");
    expect(h.routesCalled.filter((r) => r === "catalog/public/item")).toHaveLength(5);
    expect(ssrMs).toBe(30);
    expect(ssrDepth).toBe(2);

    const startStartMs = h.clock.now;
    const startStartReqs = h.clock.subrequests;
    const started = await startPlaygroundCheckout(h.cartContext, VALID_CONTACT);
    const startMs = h.clock.now - startStartMs;
    const startSubrequests = h.clock.subrequests - startStartReqs;

    expect(started.ok).toBe(true);
    expect(started.checkout?.state).toBe("pending");
    expect(started.checkout?.redirectUrl).toBe("https://checkout.stripe.com/c/pay/cs_test_bench");
    expect(startMs).toBe(15);
    expect(startSubrequests).toBe(1);

    // 2. Zero-dollar paid checkout must clear cart count cookie to "0"
    const hz = createHarness({ lineCount: 2, paidZeroDollar: true });
    const paid = await startPlaygroundCheckout(hz.cartContext, VALID_CONTACT);
    expect(paid.ok).toBe(true);
    expect(paid.checkout?.state).toBe("paid");
    expect(hz.cookies.jar.get(CART_COUNT_COOKIE)).toBe("0");

    // 3. Empty cart must return couponsOff even if coupons plugin is installed
    const he = createHarness({ empty: true, couponsEnabled: true });
    const emptySsr = await loadGuestCheckoutSsrData({
      cartContext: he.cartContext,
      playgroundAdmission: null,
      couponsOff: he.couponsOff,
      loadCouponBox: he.loadCouponBox,
    });
    expect(emptySsr.page.view.empty).toBe(true);
    expect(emptySsr.coupons.on).toBe(false);

    // 4. Unadmitted store preserves checkoutEnabled=false across randomized schedules
    for (let seed = 1; seed <= 15; seed++) {
      resetContactRequirementsCacheForTest();
      const hu = createHarness({ lineCount: 3, admitted: false, jitterSeed: seed * 131 });
      const uSsr = await loadGuestCheckoutSsrData({
        cartContext: hu.cartContext,
        playgroundAdmission: null,
        couponsOff: hu.couponsOff,
        loadCouponBox: hu.loadCouponBox,
      });
      expect(uSsr.admitted).toBe(false);
      expect(uSsr.page.view.snapshotError).toBeNull();
      expect(uSsr.page.view.subtotalText).toBe("$45.00");
      expect(uSsr.page.view.checkoutEnabled).toBe(false);
      expect(uSsr.page.view.lines.length).toBe(3);
    }

    if (process.env.BENCH_EMIT === "1") {
      console.log(`METRIC ssr_and_start_vc_ms=${(ssrMs + startMs).toFixed(2)}`);
      console.log(`METRIC ssr_vc_ms=${ssrMs.toFixed(2)}`);
      console.log(`METRIC start_vc_ms=${startMs.toFixed(2)}`);
      console.log(`METRIC ssr_dependency_depth=${ssrDepth}`);
      console.log(`METRIC total_subrequests=${ssrSubrequests + startSubrequests}`);
      console.log(`METRIC start_subrequests=${startSubrequests}`);
    }
  });
});
