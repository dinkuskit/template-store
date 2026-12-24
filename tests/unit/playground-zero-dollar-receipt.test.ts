import { DatabaseSync } from "node:sqlite";
import {
  COMMERCE_PLUGIN_ID,
  createCatalogItem,
  setCatalogItemRegularPrice,
} from "@dinkuskit/playground-commerce";
import {
  NATIVE_GUEST_CHECKOUT_STORAGE,
  bindGuestCheckoutRuntime,
  cartGuestCheckout,
  createTrustedTestPaymentsCheckoutHost,
  prepareGuestCheckout,
  startGuestCheckout,
  type GuestCheckoutRuntime,
} from "@dinkuskit/playground-commerce/features/checkout";
import { PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { Kysely, sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
  SUPPORTED_GUEST_CHECKOUT_ROUTES,
} from "../../starter/src/features/guest-cart/index.js";
import {
  CART_COOKIE,
  addToServerCart,
  readServerCart,
  startDemoCheckout,
  type ServerCartContext,
} from "../../starter/src/features/guest-cart/server-cart.js";
import { startServerCheckout } from "../../starter/src/features/guest-cart/host-checkout.js";
import { loadCheckoutReturn } from "../../starter/src/features/guest-cart/server-return.js";
import {
  ZERO_DOLLAR_BINDING_TTL_MS,
  bindPlaygroundAttemptIfAbsent,
  isFreshCheckoutStartState,
  isZeroDollarCompletedCheckout,
  playgroundAttemptBelongsToVisitor,
  playgroundCartStartLockKey,
  publishPlaygroundCheckoutBindings,
} from "../../apps/playground/src/features/playground-checkout/binding-auth.js";
import {
  playgroundCheckoutBindingStore,
  sharedPlaygroundCheckoutBindingStore,
  type PlaygroundCheckoutBindingStore,
  type SharedCheckoutSqlStub,
} from "../../apps/playground/src/features/playground-checkout/binding-store.js";
import {
  PAYMENTS_PLAYGROUND_BINDING_REF,
  playgroundPaymentsFetch,
} from "../../apps/playground/src/features/playground-checkout/payments-port.js";
import { providePlaygroundStore } from "../../apps/playground/src/features/playground/store-services.js";
import type { AddonAnswer } from "../../starter/src/features/coupons/index.js";

const mockWithEmDashRuntime = vi.hoisted(() => vi.fn());

vi.mock("emdash/middleware", () => ({
  withEmDashRuntime: mockWithEmDashRuntime,
}));
vi.mock("astro:middleware", () => ({
  defineMiddleware: (handler: unknown) => handler,
}));
vi.mock("../../apps/playground/src/features/playground/demo-commerce-seed.js", () => ({
  ensurePlaygroundDemoCatalog: vi.fn(async () => ({ created: [] })),
}));

const { onRequest } = await import("./helpers/playground-middleware.js");

const PLAYGROUND_ORIGIN = "https://playground.dinkuskit.com";
const PLAYGROUND_ENV = {
  DINKUS_CHECKOUT_ENABLED: "1",
  PAYMENTS_URL: "https://payments.dinkuskit.com",
  PAYMENTS_STORE_KEY: `dk_store_${"k".repeat(43)}`,
  PAYMENTS_STRIPE_ACCOUNT_ID: "acct_TEST1",
  EMDASH_SITE_URL: PLAYGROUND_ORIGIN,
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
  cartKey?: string;
  jar?: ReturnType<typeof fakeCookies>;
  bindings: PlaygroundCheckoutBindingStore;
  dispatch: (pluginId: string, method: string, path: string, request: Request) => Promise<unknown>;
  url?: string;
}): ServerCartContext & { jar: ReturnType<typeof fakeCookies> } {
  const url = new URL(options.url ?? `${PLAYGROUND_ORIGIN}/checkout`);
  const jar = options.jar ?? fakeCookies({
    ...(options.cartKey ? { [CART_COOKIE]: options.cartKey } : {}),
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
  providePlaygroundStore(locals);
  publishPlaygroundCheckoutBindings(locals, options.bindings);
  return {
    locals: locals as unknown as App.Locals,
    request: new Request(url, {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.7" },
    }),
    url,
    cookies: jar.cookies as never,
    jar,
  };
}

/**
 * Wires a real @dinkuskit/commerce guest checkout runtime backed by SQLite PluginStorageRepository
 * and playgroundPaymentsFetch, with seeded $0.00 and $15.00 digital catalog items.
 */
async function createRealCommerceHarness(
  commerceDb: Kysely<never>,
  options: { nowSeconds: () => number; paymentsUpstream: ReturnType<typeof vi.fn> },
) {
  const repo = <T extends Record<string, unknown>>(collection: string, indexes: string[] = []) =>
    new PluginStorageRepository<T>(commerceDb as never, COMMERCE_PLUGIN_ID, collection, indexes);
  const storage: Record<string, unknown> = Object.fromEntries(
    Object.values(NATIVE_GUEST_CHECKOUT_STORAGE).map((collection) => [
      collection,
      repo(collection, collection === NATIVE_GUEST_CHECKOUT_STORAGE.catalogItems ? ["commandId", "skuKey"] : []),
    ]),
  );
  for (const field of ["commandId", "skuKey"] as const) {
    await sql.raw(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uidx_plugin_${COMMERCE_PLUGIN_ID}_${NATIVE_GUEST_CHECKOUT_STORAGE.catalogItems}_${field}" ON _plugin_storage(plugin_id, collection, json_extract(data, '$.${field}')) WHERE plugin_id = '${COMMERCE_PLUGIN_ID}' AND collection = '${NATIVE_GUEST_CHECKOUT_STORAGE.catalogItems}'`,
    ).execute(commerceDb);
  }
  const catalogStorage = storage[NATIVE_GUEST_CHECKOUT_STORAGE.catalogItems] as never;
  const priceStorage = storage[NATIVE_GUEST_CHECKOUT_STORAGE.prices] as never;

  const freeItem = await createCatalogItem(catalogStorage, {
    commandId: "cmd-free-guide",
    name: "Free Digital Guide",
    sku: "FREE-GUIDE",
    fulfillment: "digital",
  });
  await setCatalogItemRegularPrice(
    { catalog: catalogStorage, prices: priceStorage },
    { catalogItemId: freeItem.item.itemId, amount: { currency: "USD", minor: "0" } },
  );

  const paidItem = await createCatalogItem(catalogStorage, {
    commandId: "cmd-paid-guide",
    name: "Paid Digital Guide",
    sku: "PAID-GUIDE",
    fulfillment: "digital",
  });
  await setCatalogItemRegularPrice(
    { catalog: catalogStorage, prices: priceStorage },
    { catalogItemId: paidItem.item.itemId, amount: { currency: "USD", minor: "1500" } },
  );

  const paymentsFetch = playgroundPaymentsFetch(PLAYGROUND_ENV, {
    fetchImpl: options.paymentsUpstream as never,
  });
  const host = {
    ...createTrustedTestPaymentsCheckoutHost({
      paymentsOrigin: PLAYGROUND_ENV.PAYMENTS_URL,
      siteId: "playground",
      commerceOrigin: PLAYGROUND_ORIGIN,
      bindingRef: PAYMENTS_PLAYGROUND_BINDING_REF,
      providerId: "stripe",
      stripeAccountId: PLAYGROUND_ENV.PAYMENTS_STRIPE_ACCOUNT_ID,
      mode: "test",
      credentialResolver: async () => "test-store-pass",
      fetch: paymentsFetch,
    }),
    now: options.nowSeconds,
    loadCheckoutContactRequirements: async () => ({
      requirePhoneNumber: false,
      shippingCountries: ["US"],
      revision: "rev-1",
    }),
  };

  const runtime: GuestCheckoutRuntime = bindGuestCheckoutRuntime(
    storage,
    NATIVE_GUEST_CHECKOUT_STORAGE,
    { siteUrl: PLAYGROUND_ORIGIN, host },
  );

  const dispatch = async (_pluginId: string, _method: string, path: string, request: Request) => {
    const rawText = await request.text();
    const input = rawText ? JSON.parse(rawText) : {};
    if (path === "checkout/guest/prepare") {
      return { success: true, data: await prepareGuestCheckout(runtime, input) };
    }
    if (path === "checkout/guest/cart") {
      return { success: true, data: await cartGuestCheckout(runtime, input, request.headers) };
    }
    if (path === "checkout/guest/start") {
      return { success: true, data: await startGuestCheckout(runtime, input, request.headers) };
    }
    return { success: false, error: { code: "NOT_FOUND", message: "not found" } };
  };

  return {
    freeItemId: freeItem.item.itemId,
    paidItemId: paidItem.item.itemId,
    runtime,
    dispatch,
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

describe("isFreshCheckoutStartState and isZeroDollarCompletedCheckout", () => {
  it("recognizes only fresh or released-retry pre-start states", () => {
    expect(isFreshCheckoutStartState({ state: "pending", attemptId: null, order: null, retryAfter: null })).toBe(true);
    expect(
      isFreshCheckoutStartState({
        state: "released-retry",
        attemptId: "att_old",
        retryAfter: "att_old",
        order: null,
      }),
    ).toBe(true);

    // Completed, active pending, recoverable-failure, and mismatched retryAfter are not fresh starts.
    expect(isFreshCheckoutStartState(makePaidProjection({ attemptId: "att_done", minor: "0" }))).toBe(false);
    expect(isFreshCheckoutStartState({ state: "pending", attemptId: "att_open", order: null, retryAfter: null })).toBe(false);
    expect(isFreshCheckoutStartState({ state: "recoverable-failure", attemptId: "att_rec", order: null, retryAfter: null })).toBe(false);
    expect(isFreshCheckoutStartState({ state: "released-retry", attemptId: "att_old", retryAfter: "att_other", order: null })).toBe(false);
  });

  it("accepts only completed paid zero-dollar checkouts with no redirect", () => {
    expect(isZeroDollarCompletedCheckout(makePaidProjection({ attemptId: "att_free", minor: "0" }))).toBe(true);
    expect(
      isZeroDollarCompletedCheckout(
        makePaidProjection({ attemptId: "att_coupon", minor: "0", pricingFinalMinor: "0" }),
      ),
    ).toBe(true);

    expect(isZeroDollarCompletedCheckout(makePaidProjection({ attemptId: "att_paid", minor: "3000" }))).toBe(false);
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
    expect(
      isZeroDollarCompletedCheckout(
        makePaidProjection({ attemptId: "att_redir", minor: "0", redirectUrl: "https://checkout.stripe.com/pay" }),
      ),
    ).toBe(false);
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

    nowMs += 60_000;
    expect(await bindPlaygroundAttemptIfAbsent(attemptId, "visitor-a", storeB, PLAYGROUND_ENV)).toBe(true);
    expect((await storeA.get(attemptId))?.expiresAt).toBe(created!.expiresAt);

    expect(await bindPlaygroundAttemptIfAbsent(attemptId, "visitor-b", storeB, PLAYGROUND_ENV)).toBe(false);
    expect(await storeA.get(attemptId)).toEqual(created);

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

describe("Real @dinkuskit/commerce Playground zero-dollar authority chain", () => {
  let commerceDb: Kysely<never>;
  let paymentsUpstream: ReturnType<typeof vi.fn>;
  let harness: Awaited<ReturnType<typeof createRealCommerceHarness>>;

  beforeEach(async () => {
    commerceDb = new Kysely<never>({ dialect: createDialect({ url: ":memory:" }) });
    await runMigrations(commerceDb as never);
    paymentsUpstream = vi.fn(async () => {
      throw new Error("Unexpected Payments upstream call");
    });
    harness = await createRealCommerceHarness(commerceDb, {
      nowSeconds: () => Math.floor(nowMs / 1000),
      paymentsUpstream,
    });
  });

  afterEach(async () => {
    await commerceDb.destroy();
  });

  const contact = {
    email: "shopper@example.test",
    billing: {
      name: "Ada Lovelace",
      line1: "1 Main St",
      city: "Asheville",
      region: "NC",
      postalCode: "28801",
      country: "US",
    },
  };

  it("completes a real Commerce $0 order without Payments, shows Visitor A's receipt on submit/reload, and blocks Visitor B", async () => {
    const jarA = fakeCookies({ emdash_playground: "visitor-a" });
    const added = await addToServerCart(
      makePlaygroundContext({ sessionId: "visitor-a", jar: jarA, bindings: storeA, dispatch: harness.dispatch }),
      { catalogItemId: harness.freeItemId, quantity: 1 },
    );
    expect(added.ok).toBe(true);
    const cartKey = jarA.jar.get(CART_COOKIE)!;
    expect(cartKey).toBeTruthy();

    // Visitor A starts checkout through real Commerce without hitting Payments.
    const started = await startDemoCheckout(
      makePlaygroundContext({ sessionId: "visitor-a", cartKey, bindings: storeA, dispatch: harness.dispatch }),
      contact,
    );
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error("expected $0 checkout to succeed");
    expect(started.checkout.state).toBe("paid");
    expect(started.checkout.order?.total).toEqual({ currency: "USD", minor: "0" });
    expect(paymentsUpstream).not.toHaveBeenCalled();

    const attemptId = started.checkout.attemptId!;
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-a", storeA, PLAYGROUND_ENV)).toBe(true);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-b", storeB, PLAYGROUND_ENV)).toBe(false);

    // Visitor A opens and reloads /checkout/success and sees the $0.00 receipt.
    for (let reload = 0; reload < 2; reload += 1) {
      const confirmation = await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-a",
          cartKey,
          bindings: storeA,
          dispatch: harness.dispatch,
          url: `${PLAYGROUND_ORIGIN}/checkout/success`,
        }),
      );
      expect(confirmation).toMatchObject({
        kind: "paid",
        order: { totals: [{ label: "Total", amount: "$0.00" }] },
      });
    }

    // Visitor A's idempotent start replay still succeeds cleanly.
    const replayA = await startDemoCheckout(
      makePlaygroundContext({ sessionId: "visitor-a", cartKey, bindings: storeA, dispatch: harness.dispatch }),
      contact,
    );
    expect(replayA).toMatchObject({ ok: true, checkout: { state: "paid", attemptId } });

    // Visitor B is denied on cart read, confirmation return, and start replay; Visitor A's binding stays intact.
    expect(
      await readServerCart(
        makePlaygroundContext({ sessionId: "visitor-b", cartKey, bindings: storeB, dispatch: harness.dispatch }),
      ),
    ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(
      await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-b",
          cartKey,
          bindings: storeB,
          dispatch: harness.dispatch,
          url: `${PLAYGROUND_ORIGIN}/checkout/success`,
        }),
      ),
    ).toEqual({ kind: "unavailable" });
    expect(
      await startDemoCheckout(
        makePlaygroundContext({ sessionId: "visitor-b", cartKey, bindings: storeB, dispatch: harness.dispatch }),
        contact,
      ),
    ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-a", storeA, PLAYGROUND_ENV)).toBe(true);

    // After binding expiry, neither Visitor B nor Visitor A can recover authority via return or start replay.
    nowMs += ZERO_DOLLAR_BINDING_TTL_MS + 1;
    expect(
      await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-a",
          cartKey,
          bindings: storeA,
          dispatch: harness.dispatch,
          url: `${PLAYGROUND_ORIGIN}/checkout/success`,
        }),
      ),
    ).toEqual({ kind: "unavailable" });
    expect(
      await startDemoCheckout(
        makePlaygroundContext({ sessionId: "visitor-b", cartKey, bindings: storeB, dispatch: harness.dispatch }),
        contact,
      ),
    ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(
      await startDemoCheckout(
        makePlaygroundContext({ sessionId: "visitor-a", cartKey, bindings: storeA, dispatch: harness.dispatch }),
        contact,
      ),
    ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  });

  it("places a $0 order only for the cart the visitor was shown (template-store#287)", async () => {
    const jar = fakeCookies({ emdash_playground: "visitor-a" });
    const visit = () => makePlaygroundContext({ sessionId: "visitor-a", jar, bindings: storeA, dispatch: harness.dispatch });
    const shown = async () => {
      const read = await readServerCart(visit());
      if (!read.ok || !read.reviewToken) throw new Error("Commerce gave the cart no review token");
      return read.reviewToken;
    };
    await addToServerCart(visit(), { catalogItemId: harness.freeItemId, quantity: 1 });
    const first = await shown();
    // Another tab adds a second one. The total is $0.00 as before.
    await addToServerCart(visit(), { catalogItemId: harness.freeItemId, quantity: 1 });
    expect(await startServerCheckout(visit(), contact, { reviewToken: first, held: null })).toMatchObject({ ok: false, error: { code: "REVIEWED_CART_MISMATCH" } });
    expect(await readServerCart(visit())).toMatchObject({ ok: true, cart: { itemCount: 2 }, checkout: { attemptId: null } });

    expect(await startServerCheckout(visit(), contact, { reviewToken: await shown(), held: null })).toEqual({ ok: true, location: "/checkout/success" });
    expect(paymentsUpstream).not.toHaveBeenCalled();
  });

  it("refuses Visitor B replaying a completed-but-unbound real Commerce $0 order on both server-cart and middleware", async () => {
    // Prepare and complete a real $0 order in Commerce directly with NO binding stored
    // (models a pre-upgrade $0 order or a crash right after Commerce committed paid before binding write).
    const prep = await prepareGuestCheckout(harness.runtime, {});
    if (!prep.ok || !prep.capability) throw new Error("prepare failed");
    const cartKey = prep.capability.capability;
    const headers = { [GUEST_CHECKOUT_CAPABILITY_HEADER]: cartKey };
    const updated = await cartGuestCheckout(
      harness.runtime,
      { version: null, lines: [{ catalogItemId: harness.freeItemId, quantity: 1 }] },
      headers,
    );
    expect(updated.ok).toBe(true);
    const completed = await startGuestCheckout(harness.runtime, { contact }, headers);
    expect(completed.ok).toBe(true);
    if (!completed.ok) throw new Error("direct start failed");
    expect(completed.checkout.state).toBe("paid");
    const unboundAttemptId = completed.checkout.attemptId!;
    expect(await storeA.get(unboundAttemptId)).toBeNull();

    // Visitor B replaying startDemoCheckout MUST NOT claim the already-completed unbound attempt.
    const hijackStart = await startDemoCheckout(
      makePlaygroundContext({ sessionId: "visitor-b", cartKey, bindings: storeB, dispatch: harness.dispatch }),
      contact,
    );
    expect(hijackStart).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(await storeB.get(unboundAttemptId)).toBeNull();

    // Visitor B calling /checkout/success MUST NOT see the receipt or create a binding.
    expect(
      await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-b",
          cartKey,
          bindings: storeB,
          dispatch: harness.dispatch,
          url: `${PLAYGROUND_ORIGIN}/checkout/success`,
        }),
      ),
    ).toEqual({ kind: "unavailable" });
    expect(await storeB.get(unboundAttemptId)).toBeNull();

    // Visitor B replaying POST .../checkout/guest/start through middleware MUST get 403 and create NO binding.
    const startPath = `/_emdash/api/plugins/${COMMERCE_REGISTRY_RUNTIME_ID}/checkout/guest/start`;
    const payload = JSON.stringify({ contact });
    const req = new Request(`${PLAYGROUND_ORIGIN}${startPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(new TextEncoder().encode(payload).byteLength),
        "cf-connecting-ip": "203.0.113.7",
        [GUEST_CHECKOUT_CAPABILITY_HEADER]: cartKey,
      },
      body: payload,
    });
    const locals: Record<string, unknown> = {
      emdash: { handlePublicPluginApiRoute: harness.dispatch },
      __playgroundDb: {},
      __playgroundEnv: PLAYGROUND_ENV,
      __playgroundCheckoutLimiter: { limit: async () => ({ success: true }) },
    };
    providePlaygroundStore(locals);
    publishPlaygroundCheckoutBindings(locals, storeB);
    const mwResponse = await (onRequest as unknown as (c: unknown, n: unknown) => Promise<Response>)(
      {
        url: new URL(req.url),
        request: req,
        locals,
        cookies: { get: () => ({ value: "visitor-b" }) },
      },
      async () => Response.json(await harness.dispatch(COMMERCE_REGISTRY_RUNTIME_ID, "POST", "checkout/guest/start", req.clone())),
    );
    expect(mwResponse.status).toBe(403);
    expect(await storeB.get(unboundAttemptId)).toBeNull();
  });

  it("rejects denied cart-start leases before Commerce start on both server-cart and middleware, and lets the owner finish the same cart", async () => {
    const startPath = `/_emdash/api/plugins/${COMMERCE_REGISTRY_RUNTIME_ID}/checkout/guest/start`;
    const cartPath = `/_emdash/api/plugins/${COMMERCE_REGISTRY_RUNTIME_ID}/checkout/guest/cart`;
    const prep = await prepareGuestCheckout(harness.runtime, {});
    if (!prep.ok || !prep.capability) throw new Error("prepare failed");
    const cartKey = prep.capability.capability;
    const cartId = prep.capability.capabilityId;
    await cartGuestCheckout(
      harness.runtime,
      { version: null, lines: [{ catalogItemId: harness.freeItemId, quantity: 1 }] },
      { [GUEST_CHECKOUT_CAPABILITY_HEADER]: cartKey },
    );

    let startCalls = 0;
    const trackedDispatch = async (pluginId: string, method: string, path: string, request: Request) => {
      if (path === "checkout/guest/start") startCalls += 1;
      return harness.dispatch(pluginId, method, path, request);
    };

    const invokeMiddleware = async (
      path: string,
      route: "checkout/guest/start" | "checkout/guest/cart",
      sessionId: string,
      bindings: PlaygroundCheckoutBindingStore,
      bodyObj: Record<string, unknown>,
    ) => {
      const payload = JSON.stringify(bodyObj);
      const req = new Request(`${PLAYGROUND_ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(new TextEncoder().encode(payload).byteLength),
          "cf-connecting-ip": "203.0.113.7",
          [GUEST_CHECKOUT_CAPABILITY_HEADER]: cartKey,
        },
        body: payload,
      });
      const locals: Record<string, unknown> = {
        emdash: { handlePublicPluginApiRoute: trackedDispatch },
        __playgroundDb: {},
        __playgroundEnv: PLAYGROUND_ENV,
        __playgroundCheckoutLimiter: { limit: async () => ({ success: true }) },
      };
      providePlaygroundStore(locals);
      publishPlaygroundCheckoutBindings(locals, bindings);
      const next = vi.fn(async () =>
        Response.json(await trackedDispatch(COMMERCE_REGISTRY_RUNTIME_ID, "POST", route, req.clone())),
      );
      const response = await (onRequest as unknown as (c: unknown, n: unknown) => Promise<Response>)(
        {
          url: new URL(req.url),
          request: req,
          locals,
          cookies: { get: () => ({ value: sessionId }) },
        },
        next,
      );
      return { response, next };
    };

    // Hold the cart-start lease for Visitor A; Visitor B must be refused BEFORE Commerce start runs.
    const heldLease = await storeA.reserve(playgroundCartStartLockKey(cartId), "visitor-a", nowMs);
    expect(heldLease).not.toBeNull();

    const loserServerStart = await startDemoCheckout(
      makePlaygroundContext({ sessionId: "visitor-b", cartKey, bindings: storeB, dispatch: trackedDispatch }),
      contact,
    );
    expect(loserServerStart).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(startCalls).toBe(0);

    const loserMwStart = await invokeMiddleware(startPath, "checkout/guest/start", "visitor-b", storeB, { contact });
    expect(loserMwStart.response.status).toBe(403);
    expect(loserMwStart.next).not.toHaveBeenCalled();
    expect(startCalls).toBe(0);

    // Release the test-held lease and prove Visitor A completes and receives the receipt on THIS SAME cart.
    await heldLease!.release();

    const startA = await invokeMiddleware(startPath, "checkout/guest/start", "visitor-a", storeA, { contact });
    expect(startA.response.status).toBe(200);
    expect(startA.next).toHaveBeenCalledTimes(1);
    expect(startCalls).toBe(1);
    const startJson = await startA.response.json() as { data: { checkout: { state: string; attemptId: string } } };
    expect(startJson.data.checkout.state).toBe("paid");
    const attemptId = startJson.data.checkout.attemptId;

    const cartA = await invokeMiddleware(cartPath, "checkout/guest/cart", "visitor-a", storeA, {});
    expect(cartA.response.status).toBe(200);
    expect(
      await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-a",
          cartKey,
          bindings: storeA,
          dispatch: trackedDispatch,
          url: `${PLAYGROUND_ORIGIN}/checkout/success`,
        }),
      ),
    ).toMatchObject({ kind: "paid", order: { totals: [{ label: "Total", amount: "$0.00" }] } });

    const cartB = await invokeMiddleware(cartPath, "checkout/guest/cart", "visitor-b", storeB, {});
    expect(cartB.response.status).toBe(403);
    const replayB = await invokeMiddleware(startPath, "checkout/guest/start", "visitor-b", storeB, { contact });
    expect(replayB.response.status).toBe(403);
    expect(replayB.next).not.toHaveBeenCalled();
    expect(startCalls).toBe(1);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-a", storeA, PLAYGROUND_ENV)).toBe(true);
  });

  it("stops checkout before Commerce start when the pre-start freshness probe fails, and recovers cleanly on retry", async () => {
    const startPath = `/_emdash/api/plugins/${COMMERCE_REGISTRY_RUNTIME_ID}/checkout/guest/start`;
    const jarA = fakeCookies({ emdash_playground: "visitor-a" });
    await addToServerCart(
      makePlaygroundContext({ sessionId: "visitor-a", jar: jarA, bindings: storeA, dispatch: harness.dispatch }),
      { catalogItemId: harness.freeItemId, quantity: 1 },
    );
    const cartKey = jarA.jar.get(CART_COOKIE)!;

    let probeMode: "throw" | "refuse" | "malformed" | "ok" = "throw";
    let startCalls = 0;
    const flakyProbeDispatch = async (pluginId: string, method: string, path: string, request: Request) => {
      if (path === "checkout/guest/cart" && probeMode !== "ok") {
        if (probeMode === "throw") throw new Error("transient storage read error");
        if (probeMode === "refuse") return { success: true, data: { ok: false, error: { code: "UNAVAILABLE", message: "busy" } } };
        return { success: true, data: { malformed: true } };
      }
      if (path === "checkout/guest/start") startCalls += 1;
      return harness.dispatch(pluginId, method, path, request);
    };

    // Server-cart: every probe failure mode stops BEFORE calling Commerce start.
    for (const mode of ["throw", "refuse", "malformed"] as const) {
      probeMode = mode;
      const failed = await startDemoCheckout(
        makePlaygroundContext({ sessionId: "visitor-a", cartKey, bindings: storeA, dispatch: flakyProbeDispatch }),
        contact,
      );
      expect(failed, mode).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
      expect(startCalls, mode).toBe(0);
    }

    // Middleware: every probe failure mode stops BEFORE calling next() / Commerce start.
    for (const mode of ["throw", "refuse", "malformed"] as const) {
      probeMode = mode;
      const payload = JSON.stringify({ contact });
      const req = new Request(`${PLAYGROUND_ORIGIN}${startPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(new TextEncoder().encode(payload).byteLength),
          "cf-connecting-ip": "203.0.113.7",
          [GUEST_CHECKOUT_CAPABILITY_HEADER]: cartKey,
        },
        body: payload,
      });
      const locals: Record<string, unknown> = {
        emdash: { handlePublicPluginApiRoute: flakyProbeDispatch },
        __playgroundDb: {},
        __playgroundEnv: PLAYGROUND_ENV,
        __playgroundCheckoutLimiter: { limit: async () => ({ success: true }) },
      };
      providePlaygroundStore(locals);
      publishPlaygroundCheckoutBindings(locals, storeA);
      const next = vi.fn(async () =>
        Response.json(await flakyProbeDispatch(COMMERCE_REGISTRY_RUNTIME_ID, "POST", "checkout/guest/start", req.clone())),
      );
      const res = await (onRequest as unknown as (c: unknown, n: unknown) => Promise<Response>)(
        {
          url: new URL(req.url),
          request: req,
          locals,
          cookies: { get: () => ({ value: "visitor-a" }) },
        },
        next,
      );
      expect(res.status, mode).toBe(503);
      expect(next, mode).not.toHaveBeenCalled();
      expect(startCalls, mode).toBe(0);
    }

    // Once the transient probe issue clears, the cart is still fresh and Visitor A's retry succeeds with a receipt.
    probeMode = "ok";
    const recovered = await startDemoCheckout(
      makePlaygroundContext({ sessionId: "visitor-a", cartKey, bindings: storeA, dispatch: flakyProbeDispatch }),
      contact,
    );
    expect(recovered).toMatchObject({
      ok: true,
      checkout: { state: "paid", order: { total: { currency: "USD", minor: "0" } } },
    });
    expect(startCalls).toBe(1);
    expect(
      await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-a",
          cartKey,
          bindings: storeA,
          dispatch: flakyProbeDispatch,
          url: `${PLAYGROUND_ORIGIN}/checkout/success`,
        }),
      ),
    ).toMatchObject({ kind: "paid", order: { totals: [{ label: "Total", amount: "$0.00" }] } });
  });

  it("keeps real Commerce > $0 paid orders going through Payments binding with unchanged visitor isolation", async () => {
    let paidInStripe = false;
    paymentsUpstream.mockImplementation(async (url: string, init: RequestInit) => {
      const target = new URL(url);
      const body = JSON.parse(init.body as string) as { attemptId: string; total: { currency: string; minor: string } };
      const nowSec = Math.floor(nowMs / 1000);
      const session = {
        sessionId: `cs_${body.attemptId}`,
        redirectUrl: `https://checkout.stripe.com/c/pay/cs_${body.attemptId}`,
        createdAt: nowSec,
        expiresAt: nowSec + 1800,
      };
      if (target.pathname === "/v1/checkout/session") {
        return Response.json({ outcome: "open", attemptId: body.attemptId, total: body.total, session });
      }
      if (target.pathname === "/v1/checkout/lookup") {
        return Response.json(
          paidInStripe
            ? { outcome: "paid", attemptId: body.attemptId, paymentId: `pi_${body.attemptId}`, total: body.total, session }
            : { outcome: "open", attemptId: body.attemptId, total: body.total, session },
        );
      }
      throw new Error(`Unexpected path: ${target.pathname}`);
    });

    const jarA = fakeCookies({ emdash_playground: "visitor-a" });
    await addToServerCart(
      makePlaygroundContext({ sessionId: "visitor-a", jar: jarA, bindings: storeA, dispatch: harness.dispatch }),
      { catalogItemId: harness.paidItemId, quantity: 1 },
    );
    const cartKey = jarA.jar.get(CART_COOKIE)!;

    const started = await startDemoCheckout(
      makePlaygroundContext({ sessionId: "visitor-a", cartKey, bindings: storeA, dispatch: harness.dispatch }),
      contact,
    );
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error("expected paid checkout start to open Stripe session");
    expect(started.checkout.state).toBe("pending");
    expect(started.checkout.redirectUrl).toContain("https://checkout.stripe.com/c/pay/");
    expect(paymentsUpstream).toHaveBeenCalled();

    // Complete payment in Payments; Visitor A sees the $15.00 receipt and Visitor B is denied.
    paidInStripe = true;
    const returnA = await loadCheckoutReturn(
      makePlaygroundContext({
        sessionId: "visitor-a",
        cartKey,
        bindings: storeA,
        dispatch: harness.dispatch,
        url: `${PLAYGROUND_ORIGIN}/checkout/success`,
      }),
    );
    expect(returnA).toMatchObject({
      kind: "paid",
      order: { totals: [{ label: "Total", amount: "$15.00" }] },
    });
    const returnB = await loadCheckoutReturn(
      makePlaygroundContext({
        sessionId: "visitor-b",
        cartKey,
        bindings: storeB,
        dispatch: harness.dispatch,
        url: `${PLAYGROUND_ORIGIN}/checkout/success`,
      }),
    );
    expect(returnB).toEqual({ kind: "unavailable" });
  });
});

describe("Playground 100%-off coupon addons start door", () => {
  it("binds a fresh 100%-off coupon $0 order via checkout/addons/start and blocks Visitor B", async () => {
    const attemptId = "att_zero_coupon";
    const paidCheckout = makePaidProjection({ attemptId, minor: "0", orderNumber: 2002, pricingFinalMinor: "0" });
    let completed = false;
    const handlePluginApiRoute = vi.fn(async (pluginId: string, _method: string, path: string) => {
      expect(pluginId).toBe(COMMERCE_REGISTRY_RUNTIME_ID);
      expect(path).toBe("checkout/addons/start");
      completed = true;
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
    mockWithEmDashRuntime.mockImplementation(
      async (run: (runtime: { handlePluginApiRoute: typeof handlePluginApiRoute }) => Promise<unknown>) =>
        run({ handlePluginApiRoute }),
    );
    const dispatch = vi.fn(async () => ({
      success: true,
      data: {
        ok: true,
        capabilityId: "cap2",
        checkout: completed
          ? paidCheckout
          : {
              schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
              state: "pending",
              attemptId: null,
              redirectUrl: null,
              retryAfter: null,
              order: null,
            },
        cart: { lines: completed ? [] : [{ catalogItemId: "item_hat", quantity: 1 }], version: "v2", expiresAt: 1_900_000_000 },
      },
    }));
    const couponAddon: AddonAnswer = {
      from: "dinkus-coupons",
      codes: ["FREE100"],
      ship: "free",
      lines: [{ item: "item_hat", price: "1500", qty: 1, off: "1500" }],
    };

    const started = await startDemoCheckout(
      makePlaygroundContext({ sessionId: "visitor-a", cartKey: "cap2.secret", bindings: storeA, dispatch }),
      { email: "a@example.test" },
      false,
      [couponAddon],
    );
    expect(started).toMatchObject({ ok: true, checkout: { state: "paid", attemptId } });
    expect(handlePluginApiRoute).toHaveBeenCalledTimes(1);

    expect(
      await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-a",
          cartKey: "cap2.secret",
          bindings: storeA,
          dispatch,
          url: `${PLAYGROUND_ORIGIN}/checkout/success`,
        }),
      ),
    ).toMatchObject({ kind: "paid", order: { orderNumber: "2002" } });

    expect(
      await loadCheckoutReturn(
        makePlaygroundContext({
          sessionId: "visitor-b",
          cartKey: "cap2.secret",
          bindings: storeB,
          dispatch,
          url: `${PLAYGROUND_ORIGIN}/checkout/success`,
        }),
      ),
    ).toEqual({ kind: "unavailable" });
  });
});
