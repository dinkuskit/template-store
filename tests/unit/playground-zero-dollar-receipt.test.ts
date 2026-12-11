import { DatabaseSync } from "node:sqlite";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
  SUPPORTED_GUEST_CHECKOUT_ROUTES,
} from "../../src/features/guest-cart/index.js";
import {
  CART_COOKIE,
  readServerCart,
  startServerCheckout,
  type ServerCartContext,
} from "../../src/features/guest-cart/server-cart.js";
import { loadCheckoutReturn } from "../../src/features/guest-cart/server-return.js";
import {
  ZERO_DOLLAR_BINDING_TTL_MS,
  bindPlaygroundAttemptIfAbsent,
  isZeroDollarCompletedCheckout,
  playgroundAttemptBelongsToVisitor,
  publishPlaygroundCheckoutBindings,
} from "../../src/features/playground-checkout/binding-auth.js";
import {
  playgroundCheckoutBindingStore,
  sharedPlaygroundCheckoutBindingStore,
  type PlaygroundCheckoutBindingStore,
  type SharedCheckoutSqlStub,
} from "../../src/features/playground-checkout/binding-store.js";
import type { AddonAnswer } from "../../src/features/coupons/index.js";

const mockWithEmDashRuntime = vi.hoisted(() => vi.fn());

vi.mock("emdash/middleware", () => ({
  withEmDashRuntime: mockWithEmDashRuntime,
}));
vi.mock("astro:middleware", () => ({
  defineMiddleware: (handler: unknown) => handler,
}));
vi.mock("../../src/features/playground/demo-commerce-seed.js", () => ({
  ensurePlaygroundDemoCatalog: vi.fn(async () => ({ created: [] })),
}));

const { onRequest } = await import("../../src/middleware.js");

const PLAYGROUND_ENV = {
  DINKUS_CHECKOUT_ENABLED: "1",
  PAYMENTS_URL: "https://payments.dinkuskit.com",
  PAYMENTS_STORE_KEY: `dk_store_${"k".repeat(43)}`,
  PAYMENTS_STRIPE_ACCOUNT_ID: "acct_TEST1",
  EMDASH_SITE_URL: "https://playground.dinkuskit.com",
};

function makePaidProjection(options: {
  attemptId: string;
  minor: string;
  orderNumber?: number;
  redirectUrl?: string | null;
  checkoutMinor?: string;
  pricingFinalMinor?: string;
}) {
  return {
    schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
    state: "paid" as const,
    attemptId: options.attemptId,
    redirectUrl: options.redirectUrl ?? null,
    retryAfter: null,
    total: { currency: "USD", minor: options.checkoutMinor ?? options.minor },
    ...(options.pricingFinalMinor !== undefined
      ? {
          pricing: {
            merchandiseSubtotal: { currency: "USD", minor: "1500" },
            couponDiscount: { currency: "USD", minor: "1500" },
            netMerchandise: { currency: "USD", minor: "0" },
            shipping: { mode: "free", charge: { currency: "USD", minor: "0" } },
            finalTotal: { currency: "USD", minor: options.pricingFinalMinor },
          },
        }
      : {}),
    order: {
      orderId: `order:${options.attemptId}`,
      receiptId: `receipt:${options.attemptId}`,
      number: options.orderNumber ?? 1042,
      lines: [
        {
          catalogItemId: "item_hat",
          name: "Hat",
          quantity: 1,
          unitPrice: { currency: "USD", minor: options.minor === "0" ? "0" : options.minor },
        },
      ],
      total: { currency: "USD", minor: options.minor },
      test: true,
    },
  };
}

function fakeCookies(initial: Record<string, string>) {
  const jar = new Map(Object.entries(initial));
  return {
    jar,
    cookies: {
      get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
      set: (name: string, value: string) => {
        jar.set(name, value);
      },
    },
  };
}

function makePlaygroundContext(options: {
  sessionId: string;
  cartKey: string;
  bindings: PlaygroundCheckoutBindingStore;
  dispatch: (pluginId: string, method: string, path: string, request: Request) => Promise<unknown>;
  url?: string;
}): ServerCartContext {
  const url = new URL(options.url ?? "https://playground.dinkuskit.com/checkout");
  const jar = fakeCookies({
    [CART_COOKIE]: options.cartKey,
    ...(options.sessionId ? { emdash_playground: options.sessionId } : {}),
  });
  const locals: Record<string, unknown> = {
    __playgroundDb: {},
    __playgroundEnv: PLAYGROUND_ENV,
    __playgroundCheckoutLimiter: { limit: async () => ({ success: true }) },
    emdash: {
      handlePublicPluginApiRoute: options.dispatch,
      getRuntimePluginSettingsSchema: () => ({}),
      getPluginRouteMeta: (_id: string, path: string) =>
        SUPPORTED_GUEST_CHECKOUT_ROUTES.includes(path as never) ? { public: true, methods: ["POST"] } : null,
    },
  };
  publishPlaygroundCheckoutBindings(locals, options.bindings);
  return {
    locals: locals as unknown as App.Locals,
    request: new Request(url, {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.7" },
    }),
    url,
    cookies: jar.cookies as never,
  };
}

let db: Kysely<never>;
let storeA: PlaygroundCheckoutBindingStore;
let storeB: PlaygroundCheckoutBindingStore;
let nowMs: number;

beforeEach(async () => {
  db = new Kysely<never>({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db as never);
  storeA = playgroundCheckoutBindingStore(db as never);
  storeB = playgroundCheckoutBindingStore(db as never);
  nowMs = 1_800_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  mockWithEmDashRuntime.mockReset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db.destroy();
});

describe("isZeroDollarCompletedCheckout", () => {
  it("accepts only completed paid zero-dollar checkouts with no redirect", () => {
    expect(isZeroDollarCompletedCheckout(makePaidProjection({ attemptId: "att_free", minor: "0" }))).toBe(true);
    expect(
      isZeroDollarCompletedCheckout(
        makePaidProjection({ attemptId: "att_coupon", minor: "0", pricingFinalMinor: "0" }),
      ),
    ).toBe(true);

    // Non-zero orders are rejected.
    expect(isZeroDollarCompletedCheckout(makePaidProjection({ attemptId: "att_paid", minor: "3000" }))).toBe(false);
    // Conflicting totals are rejected fail-closed.
    expect(
      isZeroDollarCompletedCheckout(
        makePaidProjection({ attemptId: "att_mismatch", minor: "0", checkoutMinor: "3000" }),
      ),
    ).toBe(false);
    expect(
      isZeroDollarCompletedCheckout(
        makePaidProjection({ attemptId: "att_pricing_mismatch", minor: "0", pricingFinalMinor: "100" }),
      ),
    ).toBe(false);
    // Paid checkout with a redirectUrl is rejected.
    expect(
      isZeroDollarCompletedCheckout(
        makePaidProjection({ attemptId: "att_redir", minor: "0", redirectUrl: "https://checkout.stripe.com/pay" }),
      ),
    ).toBe(false);
    // Missing totals, non-paid states, or missing order fail closed.
    expect(isZeroDollarCompletedCheckout({ state: "paid", attemptId: "att_no_total", redirectUrl: null, order: {} })).toBe(false);
    expect(isZeroDollarCompletedCheckout({ state: "pending", attemptId: "att_pending", redirectUrl: null, total: { currency: "USD", minor: "0" }, order: null })).toBe(false);
  });
});

describe("bindPlaygroundAttemptIfAbsent", () => {
  it("atomically inserts once, preserves owner isolation, and never resurrects expired bindings", async () => {
    const attemptId = "att_zero_atomic";
    expect(await bindPlaygroundAttemptIfAbsent(attemptId, "visitor-a", storeA, PLAYGROUND_ENV)).toBe(true);
    const created = await storeB.get(attemptId);
    expect(created).toEqual({
      recordKind: "playground-checkout-binding",
      attemptId,
      sessionId: "visitor-a",
      expiresAt: nowMs + ZERO_DOLLAR_BINDING_TTL_MS,
    });
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-a", storeB, PLAYGROUND_ENV)).toBe(true);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-b", storeB, PLAYGROUND_ENV)).toBe(false);

    // Same visitor replay is idempotent and does not extend expiresAt.
    nowMs += 60_000;
    expect(await bindPlaygroundAttemptIfAbsent(attemptId, "visitor-a", storeB, PLAYGROUND_ENV)).toBe(true);
    expect((await storeA.get(attemptId))?.expiresAt).toBe(created!.expiresAt);

    // Competing visitor cannot steal or overwrite the existing binding.
    expect(await bindPlaygroundAttemptIfAbsent(attemptId, "visitor-b", storeB, PLAYGROUND_ENV)).toBe(false);
    expect(await storeA.get(attemptId)).toEqual(created);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-a", storeA, PLAYGROUND_ENV)).toBe(true);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-b", storeA, PLAYGROUND_ENV)).toBe(false);

    // After expiry, neither visitor can reclaim or resurrect the attempt.
    nowMs = created!.expiresAt + 1;
    expect(await bindPlaygroundAttemptIfAbsent(attemptId, "visitor-b", storeB, PLAYGROUND_ENV)).toBe(false);
    expect(await bindPlaygroundAttemptIfAbsent(attemptId, "visitor-a", storeA, PLAYGROUND_ENV)).toBe(false);
    expect(await storeA.get(attemptId)).toEqual(created);
  });

  it("allows only one winner under concurrent insert-if-absent across independent stores", async () => {
    const attemptId = "att_zero_race";
    const [wonA, wonB] = await Promise.all([
      bindPlaygroundAttemptIfAbsent(attemptId, "visitor-a", storeA, PLAYGROUND_ENV),
      bindPlaygroundAttemptIfAbsent(attemptId, "visitor-b", storeB, PLAYGROUND_ENV),
    ]);
    expect(Number(wonA) + Number(wonB)).toBe(1);
    const winner = wonA ? "visitor-a" : "visitor-b";
    const loser = wonA ? "visitor-b" : "visitor-a";
    expect(await playgroundAttemptBelongsToVisitor(attemptId, winner, storeA, PLAYGROUND_ENV)).toBe(true);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, loser, storeB, PLAYGROUND_ENV)).toBe(false);
  });

  it("enforces insert-if-absent and respects committed reservations on the shared DO binding store", async () => {
    const sharedSqlite = new DatabaseSync(":memory:");
    try {
      const makeStub = (): SharedCheckoutSqlStub => ({
        query(querySql, params = []) {
          const stmt = sharedSqlite.prepare(querySql);
          if (/^\s*(SELECT|PRAGMA|EXPLAIN|WITH)\b/iu.test(querySql)) {
            return { rows: stmt.all(...(params as (string | number | null)[])) as Record<string, unknown>[] };
          }
          const runRes = stmt.run(...(params as (string | number | null)[]));
          return { rows: [], changes: Number(runRes.changes) };
        },
      });
      const doStoreA = sharedPlaygroundCheckoutBindingStore(makeStub());
      const doStoreB = sharedPlaygroundCheckoutBindingStore(makeStub());

      expect(await bindPlaygroundAttemptIfAbsent("att_do_zero", "visitor-a", doStoreA, PLAYGROUND_ENV)).toBe(true);
      expect(await bindPlaygroundAttemptIfAbsent("att_do_zero", "visitor-b", doStoreB, PLAYGROUND_ENV)).toBe(false);
      expect(await playgroundAttemptBelongsToVisitor("att_do_zero", "visitor-a", doStoreB, PLAYGROUND_ENV)).toBe(true);
      expect(await playgroundAttemptBelongsToVisitor("att_do_zero", "visitor-b", doStoreB, PLAYGROUND_ENV)).toBe(false);

      // A committed reservation owned by Visitor A blocks Visitor B from binding the same attemptId.
      const lease = await doStoreA.reserve("att_do_reserved", "visitor-a", nowMs);
      expect(lease).not.toBeNull();
      await lease!.commitOwnership!(nowMs + 86_400_000);
      expect(await bindPlaygroundAttemptIfAbsent("att_do_reserved", "visitor-b", doStoreB, PLAYGROUND_ENV)).toBe(false);
      expect(await playgroundAttemptBelongsToVisitor("att_do_reserved", "visitor-a", doStoreB, PLAYGROUND_ENV)).toBe(true);
      expect(await playgroundAttemptBelongsToVisitor("att_do_reserved", "visitor-b", doStoreB, PLAYGROUND_ENV)).toBe(false);
    } finally {
      sharedSqlite.close();
    }
  });
});

describe("Playground zero-dollar receipts in server-cart and confirmation return", () => {
  it("shows Visitor A's $0 receipt on submit and reload while denying Visitor B (direct start)", async () => {
    const attemptId = "att_zero_direct";
    const paidCheckout = makePaidProjection({ attemptId, minor: "0", orderNumber: 2001 });
    let completed = false;
    const dispatch = vi.fn(async (_pluginId: string, _method: string, path: string, request: Request) => {
      expect(request.headers.get(GUEST_CHECKOUT_CAPABILITY_HEADER)).toBe("cap1.secret");
      if (path === "checkout/guest/start") {
        completed = true;
      }
      return {
        success: true,
        data: {
          ok: true,
          capabilityId: "cap1",
          checkout: completed
            ? paidCheckout
            : { schema: GUEST_CHECKOUT_PROJECTION_SCHEMA, state: "pending", attemptId: null, redirectUrl: null, retryAfter: null, order: null },
          cart: { lines: completed ? [] : [{ catalogItemId: "item_hat", quantity: 1 }], version: "v1", expiresAt: 1_900_000_000 },
        },
      };
    });

    // Visitor A submits the $0 order in Playground.
    const started = await startServerCheckout(
      makePlaygroundContext({ sessionId: "visitor-a", cartKey: "cap1.secret", bindings: storeA, dispatch }),
      { email: "a@example.test" },
    );
    expect(started).toMatchObject({
      ok: true,
      checkout: { state: "paid", attemptId, order: { total: { currency: "USD", minor: "0" } } },
    });

    // Visitor A opens and reloads /checkout/success and sees the receipt.
    for (let reload = 0; reload < 2; reload += 1) {
      const confirmation = await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-a",
          cartKey: "cap1.secret",
          bindings: storeA,
          dispatch,
          url: "https://playground.dinkuskit.com/checkout/success",
        }),
      );
      expect(confirmation).toMatchObject({
        kind: "paid",
        order: { orderNumber: "2001", totals: [{ label: "Total", amount: "$0.00" }] },
      });
    }

    // Visitor B cannot view Visitor A's $0 receipt via read or return routes.
    expect(
      await readServerCart(
        makePlaygroundContext({ sessionId: "visitor-b", cartKey: "cap1.secret", bindings: storeB, dispatch }),
      ),
    ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(
      await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-b",
          cartKey: "cap1.secret",
          bindings: storeB,
          dispatch,
          url: "https://playground.dinkuskit.com/checkout/success",
        }),
      ),
    ).toEqual({ kind: "unavailable" });

    // Visitor B replaying start cannot steal or overwrite Visitor A's binding.
    expect(
      await startServerCheckout(
        makePlaygroundContext({ sessionId: "visitor-b", cartKey: "cap1.secret", bindings: storeB, dispatch }),
        { email: "b@example.test" },
      ),
    ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-a", storeA, PLAYGROUND_ENV)).toBe(true);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-b", storeB, PLAYGROUND_ENV)).toBe(false);
  });

  it("binds and shows Visitor A's 100%-off coupon $0 receipt via the addons start door", async () => {
    const attemptId = "att_zero_coupon";
    const paidCheckout = makePaidProjection({ attemptId, minor: "0", orderNumber: 2002, pricingFinalMinor: "0" });
    const handlePluginApiRoute = vi.fn(async (pluginId: string, _method: string, path: string) => {
      expect(pluginId).toBe(COMMERCE_REGISTRY_RUNTIME_ID);
      expect(path).toBe("checkout/addons/start");
      return {
        success: true,
        data: {
          ok: true,
          capabilityId: "cap2",
          checkout: paidCheckout,
          cart: { lines: [], version: "v2", expiresAt: 1_900_000_000 },
        },
      };
    });
    mockWithEmDashRuntime.mockImplementation(async (run: (runtime: { handlePluginApiRoute: typeof handlePluginApiRoute }) => Promise<unknown>) =>
      run({ handlePluginApiRoute }),
    );
    const dispatch = vi.fn(async () => ({
      success: true,
      data: {
        ok: true,
        capabilityId: "cap2",
        checkout: paidCheckout,
        cart: { lines: [], version: "v2", expiresAt: 1_900_000_000 },
      },
    }));
    const couponAddon: AddonAnswer = {
      from: "dinkus-coupons",
      codes: ["FREE100"],
      ship: "free",
      lines: [{ item: "item_hat", price: "1500", qty: 1, off: "1500" }],
    };

    const started = await startServerCheckout(
      makePlaygroundContext({ sessionId: "visitor-a", cartKey: "cap2.secret", bindings: storeA, dispatch }),
      { email: "a@example.test" },
      false,
      [couponAddon],
    );
    expect(started).toMatchObject({ ok: true, checkout: { state: "paid", attemptId } });
    expect(handlePluginApiRoute).toHaveBeenCalledTimes(1);

    const confirmation = await loadCheckoutReturn(
      makePlaygroundContext({
        sessionId: "visitor-a",
        cartKey: "cap2.secret",
        bindings: storeA,
        dispatch,
        url: "https://playground.dinkuskit.com/checkout/success",
      }),
    );
    expect(confirmation).toMatchObject({
      kind: "paid",
      order: { orderNumber: "2002" },
    });

    // Visitor B still cannot view the coupon-discounted $0 receipt.
    expect(
      await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-b",
          cartKey: "cap2.secret",
          bindings: storeB,
          dispatch,
          url: "https://playground.dinkuskit.com/checkout/success",
        }),
      ),
    ).toEqual({ kind: "unavailable" });
  });

  it("never binds on read routes and preserves paid (> $0) binding enforcement unchanged", async () => {
    // Unbound $0 order on a read route stays denied and does not bind.
    const unboundZero = makePaidProjection({ attemptId: "att_unbound_zero", minor: "0" });
    const zeroReadDispatch = vi.fn(async () => ({
      success: true,
      data: { ok: true, capabilityId: "cap3", checkout: unboundZero, cart: { lines: [], version: "v1", expiresAt: 1_900_000_000 } },
    }));
    expect(
      await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-b",
          cartKey: "cap3.secret",
          bindings: storeB,
          dispatch: zeroReadDispatch,
          url: "https://playground.dinkuskit.com/checkout/success",
        }),
      ),
    ).toEqual({ kind: "unavailable" });
    expect(await storeB.get("att_unbound_zero")).toBeNull();

    // Paid (> $0) order without a Payments binding is STILL refused on start and return.
    const paidOrder = makePaidProjection({ attemptId: "att_paid_3000", minor: "3000", orderNumber: 2003 });
    const paidDispatch = vi.fn(async () => ({
      success: true,
      data: { ok: true, capabilityId: "cap4", checkout: paidOrder, cart: { lines: [], version: "v1", expiresAt: 1_900_000_000 } },
    }));
    expect(
      await startServerCheckout(
        makePlaygroundContext({ sessionId: "visitor-a", cartKey: "cap4.secret", bindings: storeA, dispatch: paidDispatch }),
        { email: "a@example.test" },
      ),
    ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(await storeA.get("att_paid_3000")).toBeNull();

    // Once Payments binds the > $0 attempt to Visitor A, Visitor A sees it and Visitor B does not.
    await storeA.put("att_paid_3000", {
      recordKind: "playground-checkout-binding",
      attemptId: "att_paid_3000",
      sessionId: "visitor-a",
      expiresAt: nowMs + 1_800_000,
    });
    expect(
      await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-a",
          cartKey: "cap4.secret",
          bindings: storeA,
          dispatch: paidDispatch,
          url: "https://playground.dinkuskit.com/checkout/success",
        }),
      ),
    ).toMatchObject({
      kind: "paid",
      order: { orderNumber: "2003", totals: [{ label: "Total", amount: "$30.00" }] },
    });
    expect(
      await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-b",
          cartKey: "cap4.secret",
          bindings: storeB,
          dispatch: paidDispatch,
          url: "https://playground.dinkuskit.com/checkout/success",
        }),
      ),
    ).toEqual({ kind: "unavailable" });
  });
});

describe("Playground middleware checkout/guest/start and cart for zero-dollar orders", () => {
  const startPath = `/_emdash/api/plugins/${COMMERCE_REGISTRY_RUNTIME_ID}/checkout/guest/start`;
  const cartPath = `/_emdash/api/plugins/${COMMERCE_REGISTRY_RUNTIME_ID}/checkout/guest/cart`;

  async function callMiddleware(options: {
    path: string;
    sessionId: string;
    bindings: PlaygroundCheckoutBindingStore;
    body: Record<string, unknown>;
    responseBody: Record<string, unknown>;
  }) {
    const payload = JSON.stringify(options.body);
    const request = new Request(`https://playground.dinkuskit.com${options.path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(new TextEncoder().encode(payload).byteLength),
        "cf-connecting-ip": "203.0.113.7",
      },
      body: payload,
    });
    const locals: Record<string, unknown> = {
      emdash: null,
      __playgroundDb: {},
      __playgroundEnv: PLAYGROUND_ENV,
      __playgroundCheckoutLimiter: { limit: async () => ({ success: true }) },
    };
    publishPlaygroundCheckoutBindings(locals, options.bindings);
    const next = vi.fn(async () => Response.json(options.responseBody));
    return (onRequest as unknown as (c: unknown, n: unknown) => Promise<Response>)(
      {
        url: new URL(request.url),
        request,
        locals,
        cookies: { get: () => ({ value: options.sessionId }) },
      },
      next,
    );
  }

  it("binds $0 orders on start for Visitor A, allows Visitor A cart read, and denies Visitor B", async () => {
    const zeroOrder = makePaidProjection({ attemptId: "att_mw_zero", minor: "0" });
    const responseBody = { success: true, data: { ok: true, capabilityId: "cap1", checkout: zeroOrder } };

    const startA = await callMiddleware({
      path: startPath,
      sessionId: "visitor-a",
      bindings: storeA,
      body: { contact: { email: "a@example.test" } },
      responseBody,
    });
    expect(startA.status).toBe(200);

    const cartA = await callMiddleware({
      path: cartPath,
      sessionId: "visitor-a",
      bindings: storeA,
      body: {},
      responseBody,
    });
    expect(cartA.status).toBe(200);

    // Visitor B gets 403 on both cart read and start replay, without altering Visitor A's binding.
    const cartB = await callMiddleware({
      path: cartPath,
      sessionId: "visitor-b",
      bindings: storeB,
      body: {},
      responseBody,
    });
    expect(cartB.status).toBe(403);

    const startB = await callMiddleware({
      path: startPath,
      sessionId: "visitor-b",
      bindings: storeB,
      body: { contact: { email: "b@example.test" } },
      responseBody,
    });
    expect(startB.status).toBe(403);
    expect(await playgroundAttemptBelongsToVisitor("att_mw_zero", "visitor-a", storeA, PLAYGROUND_ENV)).toBe(true);

    // Paid (> $0) terminal order without a Payments binding is still denied with 403 on start.
    const paidUnbound = makePaidProjection({ attemptId: "att_mw_paid", minor: "1500" });
    const paidStart = await callMiddleware({
      path: startPath,
      sessionId: "visitor-a",
      bindings: storeA,
      body: { contact: { email: "a@example.test" } },
      responseBody: { success: true, data: { ok: true, capabilityId: "cap2", checkout: paidUnbound } },
    });
    expect(paidStart.status).toBe(403);
    expect(await storeA.get("att_mw_paid")).toBeNull();
  });
});
