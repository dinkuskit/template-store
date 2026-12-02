import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
  SUPPORTED_GUEST_CHECKOUT_ROUTES,
} from "../../src/features/guest-cart/index.js";
import {
  REVIEWED_CART_CHANGED_MESSAGE,
  REVIEWED_CART_FIELD,
  readReviewedToken,
  reviewedCartFingerprint,
  reviewedCartStale,
} from "../../src/features/guest-cart/reviewed-cart.js";
import type { GuestCartCatalogSnapshot } from "../../src/features/guest-cart/present.js";
import { COUPONS_OFF, type CouponBox } from "../../src/features/coupons/checkout.js";
import { COUPONS_SLUG } from "../../src/features/coupons/index.js";

type StoreRuntimeHandler = (
  pluginId: string,
  method: string,
  path: string,
  request: Request,
) => Promise<unknown>;

let activePrivateRuntime: {
  configuredPlugins: { id: string }[];
  getPluginRouteMeta: (id: string, path: string) => { public?: boolean; methods?: string[] } | null;
  handlePluginApiRoute: StoreRuntimeHandler;
} | null = null;

vi.mock("emdash", () => ({
  getEmDashCollection: async () => ({ entries: [] }),
  getEmDashEntry: async () => null,
  handleMediaGet: async () => ({ success: false }),
}));

vi.mock("emdash/middleware", () => ({
  withEmDashRuntime: async <R>(run: (runtime: unknown) => Promise<R>): Promise<R> => {
    if (!activePrivateRuntime) throw new Error("No active store runtime in test");
    return run(activePrivateRuntime);
  },
}));

const {
  addToServerCart,
  setServerCartQuantity,
} = await import("../../src/features/guest-cart/server-cart.js");
import type { ServerCartContext } from "../../src/features/guest-cart/server-cart.js";
const { loadServerCartPage } = await import("../../src/features/guest-cart/server-view.js");
const { handleCheckoutPost } = await import("../../src/features/guest-cart/checkout-post.js");

const cart = (lines: Record<string, number>, version: string | null = "v3") => ({
  lines: Object.entries(lines).map(([catalogItemId, quantity]) => ({ catalogItemId, quantity })),
  version,
  expiresAt: 1_900_000_000,
  itemCount: Object.values(lines).reduce((sum, quantity) => sum + quantity, 0),
});

const snapshot = (id: string, unitMinor?: string): GuestCartCatalogSnapshot => ({
  id,
  found: true,
  name: id,
  sku: id.toUpperCase(),
  fulfillment: "digital",
  price: unitMinor === undefined
    ? { listable: false, regularText: null, saleText: null }
    : { listable: true, regularText: `USD ${unitMinor}`, saleText: null, unitMinor },
  availability: { status: "in-stock", sellable: true, listable: true },
});

describe("reviewed cart fingerprint (v2 SHA-256 + code-unit sort)", () => {
  it("matches the shared commerce#342 SHA-256 test vector byte-for-byte", async () => {
    const token = await reviewedCartFingerprint(
      {
        lines: [
          { catalogItemId: "b", quantity: 1 },
          { catalogItemId: "a", quantity: 2 },
        ],
        version: "1",
        expiresAt: 1_900_000_000,
        itemCount: 3,
      },
      [snapshot("b", "900"), snapshot("a", "0")],
    );
    expect(token).toBe("review:55d663d8d6c631b95a6a7570060a5bbf95aabcb356c76a8ca815e0960931d308:2");
  });

  it("sorts lines by UTF-16 code-unit order rather than localeCompare", async () => {
    const token = await reviewedCartFingerprint(
      {
        lines: [
          { catalogItemId: "a", quantity: 1 },
          { catalogItemId: "B", quantity: 1 },
        ],
        version: "1",
        expiresAt: 1_900_000_000,
        itemCount: 2,
      },
      [snapshot("a", "100"), snapshot("B", "500")],
    );
    // Code-unit order puts "B" (0x42) before "a" (0x61), whereas en localeCompare puts "a" before "B".
    expect(token).toBe("review:83a273754934304dbcd2c0194f93dd0822e3b2a1f5f4132f8cb1bf5a122c0193:2");
  });

  it("is deterministic and ignores line order", async () => {
    const first = await reviewedCartFingerprint(
      cart({ item_east_map: 1, item_guide: 1 }),
      [snapshot("item_east_map", "0"), snapshot("item_guide", "900")],
    );
    const second = await reviewedCartFingerprint(
      cart({ item_guide: 1, item_east_map: 1 }),
      [snapshot("item_guide", "900"), snapshot("item_east_map", "0")],
    );
    expect(first).toBe(second);
    expect(first).toMatch(/^review:[0-9a-f]{64}:\d+$/u);
  });

  it("covers the cart version so any Commerce write is a stale form", async () => {
    const snaps = [snapshot("item_east_map", "0")];
    expect(await reviewedCartFingerprint(cart({ item_east_map: 1 }, "v3"), snaps))
      .not.toBe(await reviewedCartFingerprint(cart({ item_east_map: 1 }, "v4"), snaps));
  });

  it("detects a removed $9 guide leaving a $0 order", async () => {
    const before = await reviewedCartFingerprint(
      cart({ item_east_map: 1, item_guide: 1 }),
      [snapshot("item_east_map", "0"), snapshot("item_guide", "900")],
    );
    const after = await reviewedCartFingerprint(
      cart({ item_east_map: 1 }),
      [snapshot("item_east_map", "0")],
    );
    expect(before).not.toBe(after);
    expect(reviewedCartStale(before, after)).toBe(true);
    expect(reviewedCartStale(after, after)).toBe(false);
  });

  it("detects a same-price $0 East map replaced by a $0 West map", async () => {
    const east = await reviewedCartFingerprint(cart({ item_east_map: 1 }), [snapshot("item_east_map", "0")]);
    const west = await reviewedCartFingerprint(cart({ item_west_map: 1 }), [snapshot("item_west_map", "0")]);
    expect(east).not.toBe(west);
  });

  it("detects quantity and price changes", async () => {
    const snaps = [snapshot("item_guide", "900")];
    expect(await reviewedCartFingerprint(cart({ item_guide: 1 }), snaps))
      .not.toBe(await reviewedCartFingerprint(cart({ item_guide: 2 }), snaps));
    expect(await reviewedCartFingerprint(cart({ item_guide: 1 }), [snapshot("item_guide", "900")]))
      .not.toBe(await reviewedCartFingerprint(cart({ item_guide: 1 }), [snapshot("item_guide", "800")]));
  });

  it("treats missing, legacy 8-hex, or malformed tokens as stale", () => {
    const valid = `review:${"a".repeat(64)}:1`;
    expect(reviewedCartStale(null, valid)).toBe(true);
    expect(reviewedCartStale("", valid)).toBe(true);
    expect(reviewedCartStale("review:deadbeef:1", valid)).toBe(true);
    expect(reviewedCartStale("tampered", valid)).toBe(true);
    expect(readReviewedToken(new FormData())).toBeNull();
    const legacy = new FormData();
    legacy.set(REVIEWED_CART_FIELD, "review:deadbeef:1");
    expect(readReviewedToken(legacy)).toBeNull();
  });

  it("reads a valid 64-hex SHA-256 token from the checkout form", () => {
    const token = `review:${"0123456789abcdef".repeat(4)}:2`;
    const form = new FormData();
    form.set(REVIEWED_CART_FIELD, token);
    expect(readReviewedToken(form)).toBe(token);
    expect(REVIEWED_CART_CHANGED_MESSAGE).toContain("changed");
  });
});

type Line = { catalogItemId: string; quantity: number };
type CatalogEntry = {
  id: string;
  name: string;
  sku: string;
  minor: string;
  fulfillment: "digital" | "physical";
};
type PersistedOrder = {
  orderId: string;
  receiptId: string;
  lines: { catalogItemId: string; quantity: number; unitPrice: { currency: "USD"; minor: string } }[];
  total: { currency: "USD"; minor: string };
};
type StartCall = {
  route: "checkout/guest/start" | "checkout/addons/start";
  body: Record<string, unknown>;
  outcome: "paid" | "pending" | "refused";
  errorCode?: string;
};

const CATALOG: Readonly<Record<string, CatalogEntry>> = {
  item_east_map: { id: "item_east_map", name: "East Trail Map", sku: "MAP-EAST", minor: "0", fulfillment: "digital" },
  item_west_map: { id: "item_west_map", name: "West Trail Map", sku: "MAP-WEST", minor: "0", fulfillment: "digital" },
  item_guide: { id: "item_guide", name: "Trail Guide", sku: "GUIDE-9", minor: "900", fulfillment: "digital" },
};

/**
 * Stand-in for installed Commerce + Coupons serving real public catalog lookups,
 * saved server carts, and atomic freeze-time `reviewToken` validation on BOTH
 * `checkout/guest/start` and `checkout/addons/start`.
 */
function fakeStore() {
  const carts = new Map<string, {
    lines: Line[];
    version: string | null;
    writes: number;
    attempt?: { attemptId: string; state: "pending" | "paid"; redirectUrl: string | null; order: PersistedOrder | null };
  }>();
  const orders: PersistedOrder[] = [];
  const startCalls: StartCall[] = [];
  const couponCalls: { hold: boolean; codes: string[]; lines: unknown[] }[] = [];
  let nextCap = 0;
  let nextOrder = 0;

  const projection = (attempt?: { attemptId: string; state: "pending" | "paid"; redirectUrl: string | null; order: PersistedOrder | null }) => ({
    schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
    state: attempt?.state ?? "pending",
    attemptId: attempt?.attemptId ?? null,
    redirectUrl: attempt?.redirectUrl ?? null,
    retryAfter: null,
    lines: [],
    order: attempt?.order ?? null,
  });

  const ok = (id: string, extra: Record<string, unknown> = {}) => {
    const record = carts.get(id)!;
    return {
      success: true,
      data: {
        ok: true,
        capabilityId: id,
        checkout: projection(record.attempt),
        cart: {
          lines: record.attempt?.state === "paid" ? [] : record.lines,
          version: record.version,
          expiresAt: 1_900_000_000,
        },
        ...extra,
      },
    };
  };

  const refuse = (code: string, message = code) => ({
    success: true,
    data: { ok: false, error: { code, message } },
  });

  async function expectedTokenFor(record: { lines: Line[]; version: string | null }): Promise<string> {
    const sorted = [...record.lines].sort((a, b) =>
      a.catalogItemId < b.catalogItemId ? -1 : a.catalogItemId > b.catalogItemId ? 1 : 0,
    );
    let subtotal = 0n;
    const parts = sorted.map((line) => {
      const entry = CATALOG[line.catalogItemId];
      const unit = entry?.minor ?? "unpriced";
      subtotal += BigInt(unit) * BigInt(line.quantity);
      return `${line.catalogItemId}:${line.quantity}:${unit}`;
    });
    const canonical = `v2|${record.version}|USD|${parts.join("|")}|${subtotal.toString()}`;
    const bytes = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)),
    );
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) hex += bytes[i]!.toString(16).padStart(2, "0");
    return `review:${hex}:${record.lines.length}`;
  }

  async function handleStart(
    route: "checkout/guest/start" | "checkout/addons/start",
    id: string,
    record: NonNullable<ReturnType<typeof carts.get>>,
    body: Record<string, unknown>,
  ) {
    if (!record.lines.length) {
      startCalls.push({ route, body, outcome: "refused", errorCode: "INVALID_CART" });
      return refuse("INVALID_CART");
    }
    if (body.reviewToken !== undefined) {
      if (typeof body.reviewToken !== "string" || !/^review:[0-9a-f]{64}:\d+$/u.test(body.reviewToken)) {
        startCalls.push({ route, body, outcome: "refused", errorCode: "INVALID_CART" });
        return refuse("INVALID_CART");
      }
      const expected = await expectedTokenFor(record);
      if (body.reviewToken !== expected) {
        startCalls.push({ route, body, outcome: "refused", errorCode: "REVIEWED_CART_MISMATCH" });
        return refuse("REVIEWED_CART_MISMATCH", "Your cart changed. Review your cart and try checkout again.");
      }
    }
    const subtotal = record.lines.reduce((sum, line) => sum + BigInt(CATALOG[line.catalogItemId]!.minor) * BigInt(line.quantity), 0n);
    const addons = Array.isArray(body.addons) ? body.addons as { lines: { off: string }[] }[] : [];
    const discount = addons.reduce(
      (sum, addon) => sum + addon.lines.reduce((lineSum, line) => lineSum + BigInt(line.off), 0n),
      0n,
    );
    const total = subtotal > discount ? subtotal - discount : 0n;
    if (total === 0n) {
      const order: PersistedOrder = {
        orderId: `ord_${++nextOrder}`,
        receiptId: `rcpt_${nextOrder}`,
        lines: record.lines.map((line) => ({
          catalogItemId: line.catalogItemId,
          quantity: line.quantity,
          unitPrice: { currency: "USD", minor: CATALOG[line.catalogItemId]!.minor },
        })),
        total: { currency: "USD", minor: "0" },
      };
      orders.push(order);
      record.attempt = { attemptId: `att_${nextOrder}`, state: "paid", redirectUrl: null, order };
      startCalls.push({ route, body, outcome: "paid" });
      return ok(id);
    }
    record.attempt = {
      attemptId: `att_${++nextOrder}`,
      state: "pending",
      redirectUrl: `https://checkout.stripe.com/c/pay/cs_test_${nextOrder}`,
      order: null,
    };
    startCalls.push({ route, body, outcome: "pending" });
    return ok(id);
  }

  const catalogProjection = (entry: CatalogEntry) => ({
    id: entry.id,
    name: entry.name,
    sku: entry.sku,
    price: { currency: "USD", minor: entry.minor },
    availability: { status: "in-stock", sellable: true, listable: true },
    variants: {
      schema: "dinkuskit.commerce.product-variants/v1",
      productId: entry.id,
      options: [],
      members: [{ catalogItemId: entry.id, selections: [], fulfillment: entry.fulfillment }],
    },
  });

  const dispatchPublic = async (pluginId: string, method: string, path: string, request: Request) => {
    expect(pluginId).toBe(COMMERCE_REGISTRY_RUNTIME_ID);
    if (method === "GET" && path === "catalog/public") {
      return { success: true, data: { products: Object.values(CATALOG).map(catalogProjection) } };
    }
    if (method === "GET" && path === "catalog/public/item") {
      const itemId = new URL(request.url).searchParams.get("itemId") ?? "";
      const entry = CATALOG[itemId];
      if (!entry) return { success: true, data: null };
      return { success: true, data: catalogProjection(entry) };
    }
    if (!path.startsWith("checkout/guest/")) return { success: false, error: { code: "NOT_FOUND", message: "not found" } };
    expect(method).toBe("POST");
    const route = path.replace("checkout/guest/", "");
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    const presented = request.headers.get(GUEST_CHECKOUT_CAPABILITY_HEADER);
    if (route === "prepare") {
      const id = `cap${++nextCap}`;
      carts.set(id, { lines: [], version: null, writes: 0 });
      return ok(id, {
        capability: {
          capabilityId: id,
          capability: `${id}.secret`,
          retention: "json-body",
          header: GUEST_CHECKOUT_CAPABILITY_HEADER,
        },
      });
    }
    const id = presented?.split(".")[0] ?? "";
    const record = carts.get(id);
    if (!record || presented !== `${id}.secret`) return refuse("CAPABILITY_DENIED");
    if (route === "cart") {
      if (!("lines" in body)) return ok(id);
      if (record.attempt) return refuse("CHECKOUT_FROZEN");
      if (body.version !== record.version) return refuse("CONTENTION");
      const merged = new Map<string, number>();
      for (const line of body.lines as Line[]) {
        if (!CATALOG[line.catalogItemId]) return refuse("PRODUCT_UNAVAILABLE");
        merged.set(line.catalogItemId, (merged.get(line.catalogItemId) ?? 0) + line.quantity);
      }
      record.lines = [...merged]
        .map(([catalogItemId, quantity]) => ({ catalogItemId, quantity }))
        .sort((a, b) => (a.catalogItemId < b.catalogItemId ? -1 : a.catalogItemId > b.catalogItemId ? 1 : 0));
      record.version = `v${++record.writes}`;
      return ok(id);
    }
    if (route === "start") {
      return handleStart("checkout/guest/start", id, record, body);
    }
    return refuse("UNAVAILABLE");
  };

  const dispatchPrivate: StoreRuntimeHandler = async (pluginId, method, path, request) => {
    expect(method).toBe("POST");
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    if (pluginId === COMMERCE_REGISTRY_RUNTIME_ID && path === "checkout/addons/start") {
      const presented = request.headers.get(GUEST_CHECKOUT_CAPABILITY_HEADER);
      const id = presented?.split(".")[0] ?? "";
      const record = carts.get(id);
      if (!record || presented !== `${id}.secret`) return refuse("CAPABILITY_DENIED");
      return handleStart("checkout/addons/start", id, record, body);
    }
    if (pluginId === COUPONS_SLUG && path === "checkout/answer") {
      const codes = (body.codes as string[]) ?? [];
      const lines = (body.lines as { item: string; price: string; quantity: number }[]) ?? [];
      couponCalls.push({ hold: Boolean(body.hold), codes, lines });
      const guideLine = lines.find((line) => line.item === "item_guide");
      const off = codes.includes("FREE9") && guideLine ? guideLine.price : "0";
      const results = codes.map((code) =>
        code === "FREE9"
          ? { code, ok: true, off, freeShipping: false }
          : { code, ok: false, reason: "not-found", message: "Unknown code." },
      );
      return {
        success: true,
        data: {
          codes: results,
          answer: codes.includes("FREE9")
            ? {
                from: COUPONS_SLUG,
                codes: ["FREE9"],
                lines: lines.map((line) => ({
                  item: line.item,
                  price: line.price,
                  qty: line.quantity,
                  off: line.item === "item_guide" ? line.price : "0",
                })),
              }
            : null,
        },
      };
    }
    if (pluginId === COUPONS_SLUG && path === "checkout/release") {
      return { success: true, data: { ok: true } };
    }
    return { success: false, error: { code: "NOT_FOUND", message: "not found" } };
  };

  activePrivateRuntime = {
    configuredPlugins: [{ id: COMMERCE_REGISTRY_RUNTIME_ID }, { id: COUPONS_SLUG }],
    getPluginRouteMeta: (id: string, path: string) => {
      if (id === COMMERCE_REGISTRY_RUNTIME_ID && path === "checkout/addons/start") {
        return { public: false, methods: ["POST"] };
      }
      if (id === COUPONS_SLUG && (path === "checkout/answer" || path === "checkout/release")) {
        return { public: false, methods: ["POST"] };
      }
      return null;
    },
    handlePluginApiRoute: dispatchPrivate,
  };

  return { carts, orders, startCalls, couponCalls, dispatchPublic };
}

function fakeCookies(initial: Record<string, string> = {}) {
  const jar = new Map(Object.entries(initial));
  const set: { name: string; value: string; options: Record<string, unknown> }[] = [];
  return {
    jar,
    set,
    cookies: {
      get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
      set: (name: string, value: string, options: Record<string, unknown>) => {
        jar.set(name, value);
        set.push({ name, value, options });
      },
    },
  };
}

function context(
  store: ReturnType<typeof fakeStore>,
  jar = fakeCookies(),
  request?: Request,
): ServerCartContext & { jar: ReturnType<typeof fakeCookies> } {
  const url = new URL(request?.url ?? "https://shop.test/checkout");
  return {
    locals: {
      emdash: {
        handlePublicPluginApiRoute: store.dispatchPublic,
        getRuntimePluginSettingsSchema: () => ({}),
        getPluginRouteMeta: (_id: string, path: string) => {
          if (path === "catalog/public" || path === "catalog/public/item") return { public: true, methods: ["GET"] };
          if (SUPPORTED_GUEST_CHECKOUT_ROUTES.includes(path as never)) return { public: true, methods: ["POST"] };
          return null;
        },
      },
    } as unknown as App.Locals,
    request: request ?? new Request(url),
    url,
    cookies: jar.cookies as never,
    jar,
  };
}

function formParams(token: string | null, extra: Record<string, string> = {}): URLSearchParams {
  const params = new URLSearchParams();
  if (token !== null) params.set(REVIEWED_CART_FIELD, token);
  params.set("email", "shopper@example.test");
  params.set("billing[name]", "Ada Lovelace");
  params.set("billing[line1]", "1 Main St");
  params.set("billing[city]", "Asheville");
  params.set("billing[region]", "NC");
  params.set("billing[postalCode]", "28801");
  params.set("billing[country]", "US");
  for (const [k, v] of Object.entries(extra)) params.set(k, v);
  return params;
}

/**
 * Builds a real same-origin POST /checkout request. When `mutateDuringBodyRead`
 * is supplied, it runs while the server streams the POST body — after
 * `loadServerCartPage` has already read the cart, reproducing a concurrent tab
 * save between storefront read and Commerce freeze.
 */
function postRequest(
  params: URLSearchParams,
  mutateDuringBodyRead?: () => Promise<void>,
): Request {
  const encoded = new TextEncoder().encode(params.toString());
  const headers = {
    "content-type": "application/x-www-form-urlencoded",
    origin: "https://shop.test",
    "sec-fetch-site": "same-origin",
  };
  if (!mutateDuringBodyRead) {
    return new Request("https://shop.test/checkout", { method: "POST", headers, body: encoded });
  }
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent) return;
      sent = true;
      await mutateDuringBodyRead();
      controller.enqueue(encoded);
      controller.close();
    },
  });
  return new Request("https://shop.test/checkout", {
    method: "POST",
    headers,
    body,
    duplex: "half",
  } as RequestInit);
}

/** Runs the exact GET-then-POST lifecycle of src/pages/checkout/index.astro via handleCheckoutPost. */
async function postCheckout(
  store: ReturnType<typeof fakeStore>,
  jar: ReturnType<typeof fakeCookies>,
  request: Request,
  coupons: CouponBox = COUPONS_OFF,
) {
  const ctx = context(store, jar, request);
  const initialPage = await loadServerCartPage(ctx, true);
  return handleCheckoutPost(ctx, initialPage, true, coupons);
}

describe("reviewed cart checkout handler (real handleCheckoutPost + catalog + Commerce atomic check)", () => {
  beforeEach(() => {
    activePrivateRuntime = null;
  });

  it("places an unchanged $0 free cart order and forwards reviewToken to checkout/guest/start", async () => {
    const store = fakeStore();
    const jar = fakeCookies();
    await addToServerCart(context(store, jar), { catalogItemId: "item_east_map", quantity: 1 });
    const rendered = await loadServerCartPage(context(store, jar), true);
    expect(rendered.view.checkoutEnabled).toBe(true);
    expect(rendered.view.subtotalText).toBe("$0.00");

    const outcome = await postCheckout(store, jar, postRequest(formParams(rendered.reviewToken)));
    expect(outcome).toEqual({ redirect: "/checkout/success" });
    expect(store.orders).toHaveLength(1);
    expect(store.orders[0]!.lines).toEqual([
      { catalogItemId: "item_east_map", quantity: 1, unitPrice: { currency: "USD", minor: "0" } },
    ]);
    expect(store.orders[0]!.total).toEqual({ currency: "USD", minor: "0" });
    expect(store.startCalls).toHaveLength(1);
    expect(store.startCalls[0]!.route).toBe("checkout/guest/start");
    expect(store.startCalls[0]!.body.reviewToken).toBe(rendered.reviewToken);
  });

  it("refuses a pre-read removal ($9 guide removed leaving $0 map) before calling Commerce, then places on resubmit", async () => {
    const store = fakeStore();
    const jar = fakeCookies();
    await addToServerCart(context(store, jar), { catalogItemId: "item_east_map", quantity: 1 });
    await addToServerCart(context(store, jar), { catalogItemId: "item_guide", quantity: 1 });
    const rendered = await loadServerCartPage(context(store, jar), true);
    expect(rendered.view.subtotalText).toBe("$9.00");

    // Another tab removes the $9 guide before the stale checkout tab submits.
    await setServerCartQuantity(context(store, jar), "item_guide", 0);

    const blocked = await postCheckout(store, jar, postRequest(formParams(rendered.reviewToken)));
    expect(blocked.redirect).toBeNull();
    if (blocked.redirect !== null) throw new Error("expected 422 redraw");
    expect(blocked.status).toBe(422);
    expect(blocked.error).toEqual({ field: null, message: REVIEWED_CART_CHANGED_MESSAGE });
    expect(blocked.values?.email).toBe("shopper@example.test");
    expect(blocked.page.result.cart?.lines).toEqual([{ catalogItemId: "item_east_map", quantity: 1 }]);
    expect(blocked.page.view.subtotalText).toBe("$0.00");
    expect(blocked.page.reviewToken).not.toBe(rendered.reviewToken);
    expect(store.startCalls).toHaveLength(0);
    expect(store.orders).toHaveLength(0);

    // Resubmitting with the refreshed token confirms and places the $0 order.
    const confirmed = await postCheckout(store, jar, postRequest(formParams(blocked.page.reviewToken)));
    expect(confirmed).toEqual({ redirect: "/checkout/success" });
    expect(store.orders).toHaveLength(1);
    expect(store.orders[0]!.lines.map((line) => line.catalogItemId)).toEqual(["item_east_map"]);
  });

  it("refuses a pre-read same-price swap ($0 East map -> $0 West map), then places on resubmit", async () => {
    const store = fakeStore();
    const jar = fakeCookies();
    await addToServerCart(context(store, jar), { catalogItemId: "item_east_map", quantity: 1 });
    const rendered = await loadServerCartPage(context(store, jar), true);

    await setServerCartQuantity(context(store, jar), "item_east_map", 0);
    await addToServerCart(context(store, jar), { catalogItemId: "item_west_map", quantity: 1 });

    const blocked = await postCheckout(store, jar, postRequest(formParams(rendered.reviewToken)));
    expect(blocked.redirect).toBeNull();
    if (blocked.redirect !== null) throw new Error("expected 422 redraw");
    expect(blocked.status).toBe(422);
    expect(blocked.error?.message).toBe(REVIEWED_CART_CHANGED_MESSAGE);
    expect(blocked.page.result.cart?.lines).toEqual([{ catalogItemId: "item_west_map", quantity: 1 }]);
    expect(store.startCalls).toHaveLength(0);
    expect(store.orders).toHaveLength(0);

    const confirmed = await postCheckout(store, jar, postRequest(formParams(blocked.page.reviewToken)));
    expect(confirmed).toEqual({ redirect: "/checkout/success" });
    expect(store.orders).toHaveLength(1);
    expect(store.orders[0]!.lines.map((line) => line.catalogItemId)).toEqual(["item_west_map"]);
  });

  it("refuses a pre-upgrade submission without reviewToken and returns a fresh token", async () => {
    const store = fakeStore();
    const jar = fakeCookies();
    await addToServerCart(context(store, jar), { catalogItemId: "item_east_map", quantity: 1 });

    const blocked = await postCheckout(store, jar, postRequest(formParams(null)));
    expect(blocked.redirect).toBeNull();
    if (blocked.redirect !== null) throw new Error("expected 422 redraw");
    expect(blocked.status).toBe(422);
    expect(blocked.error?.message).toBe(REVIEWED_CART_CHANGED_MESSAGE);
    expect(blocked.page.reviewToken).toMatch(/^review:[0-9a-f]{64}:1$/u);
    expect(store.startCalls).toHaveLength(0);
    expect(store.orders).toHaveLength(0);
  });

  it("closes the read-to-start race on checkout/guest/start when $9 guide is removed after POST cart read", async () => {
    const store = fakeStore();
    const jar = fakeCookies();
    await addToServerCart(context(store, jar), { catalogItemId: "item_east_map", quantity: 1 });
    await addToServerCart(context(store, jar), { catalogItemId: "item_guide", quantity: 1 });
    const rendered = await loadServerCartPage(context(store, jar), true);

    // Tab 2 mutates the cart AFTER POST's loadServerCartPage read, while the request body decodes.
    const racingRequest = postRequest(formParams(rendered.reviewToken), async () => {
      await setServerCartQuantity(context(store, jar), "item_guide", 0);
    });

    const blocked = await postCheckout(store, jar, racingRequest);
    expect(blocked.redirect).toBeNull();
    if (blocked.redirect !== null) throw new Error("expected 422 redraw");
    expect(blocked.status).toBe(422);
    expect(blocked.error).toEqual({ field: null, message: REVIEWED_CART_CHANGED_MESSAGE });
    expect(blocked.values?.email).toBe("shopper@example.test");
    expect(blocked.page.result.cart?.lines).toEqual([{ catalogItemId: "item_east_map", quantity: 1 }]);
    expect(blocked.page.view.subtotalText).toBe("$0.00");
    expect(blocked.page.reviewToken).not.toBe(rendered.reviewToken);
    // Commerce received the stale token on checkout/guest/start and rejected atomically with 0 orders.
    expect(store.startCalls).toHaveLength(1);
    expect(store.startCalls[0]).toMatchObject({
      route: "checkout/guest/start",
      outcome: "refused",
      errorCode: "REVIEWED_CART_MISMATCH",
    });
    expect(store.startCalls[0]!.body.reviewToken).toBe(rendered.reviewToken);
    expect(store.orders).toHaveLength(0);

    // Reviewing and resubmitting the refreshed $0 cart succeeds.
    const confirmed = await postCheckout(store, jar, postRequest(formParams(blocked.page.reviewToken)));
    expect(confirmed).toEqual({ redirect: "/checkout/success" });
    expect(store.orders).toHaveLength(1);
    expect(store.orders[0]!.lines.map((line) => line.catalogItemId)).toEqual(["item_east_map"]);
  });

  it("closes the read-to-start race on checkout/guest/start for a same-price $0 East -> West swap", async () => {
    const store = fakeStore();
    const jar = fakeCookies();
    await addToServerCart(context(store, jar), { catalogItemId: "item_east_map", quantity: 1 });
    const rendered = await loadServerCartPage(context(store, jar), true);

    const racingRequest = postRequest(formParams(rendered.reviewToken), async () => {
      await setServerCartQuantity(context(store, jar), "item_east_map", 0);
      await addToServerCart(context(store, jar), { catalogItemId: "item_west_map", quantity: 1 });
    });

    const blocked = await postCheckout(store, jar, racingRequest);
    expect(blocked.redirect).toBeNull();
    if (blocked.redirect !== null) throw new Error("expected 422 redraw");
    expect(blocked.status).toBe(422);
    expect(blocked.error?.message).toBe(REVIEWED_CART_CHANGED_MESSAGE);
    expect(blocked.page.result.cart?.lines).toEqual([{ catalogItemId: "item_west_map", quantity: 1 }]);
    expect(store.startCalls[0]).toMatchObject({
      route: "checkout/guest/start",
      outcome: "refused",
      errorCode: "REVIEWED_CART_MISMATCH",
    });
    expect(store.orders).toHaveLength(0);

    const confirmed = await postCheckout(store, jar, postRequest(formParams(blocked.page.reviewToken)));
    expect(confirmed).toEqual({ redirect: "/checkout/success" });
    expect(store.orders).toHaveLength(1);
    expect(store.orders[0]!.lines.map((line) => line.catalogItemId)).toEqual(["item_west_map"]);
  });

  it("forwards reviewToken through checkout/addons/start and handles 409 REVIEWED_CART_MISMATCH on a post-read mutation", async () => {
    const store = fakeStore();
    const jar = fakeCookies();
    await addToServerCart(context(store, jar), { catalogItemId: "item_east_map", quantity: 1 });
    await addToServerCart(context(store, jar), { catalogItemId: "item_guide", quantity: 1 });
    const rendered = await loadServerCartPage(context(store, jar), true);
    const couponsOn: CouponBox = { ...COUPONS_OFF, on: true };

    // Apply FREE9 coupon ($9 off guide -> $0 total) while Tab 2 removes the guide after POST's cart read.
    const racingRequest = postRequest(
      formParams(rendered.reviewToken, { coupon: "FREE9" }),
      async () => {
        await setServerCartQuantity(context(store, jar), "item_guide", 0);
      },
    );

    const blocked = await postCheckout(store, jar, racingRequest, couponsOn);
    expect(blocked.redirect).toBeNull();
    if (blocked.redirect !== null) throw new Error("expected 422 redraw");
    expect(blocked.status).toBe(422);
    expect(blocked.error).toEqual({ field: null, message: REVIEWED_CART_CHANGED_MESSAGE });
    expect(blocked.values?.email).toBe("shopper@example.test");
    expect(blocked.page.result.cart?.lines).toEqual([{ catalogItemId: "item_east_map", quantity: 1 }]);
    expect(blocked.page.reviewToken).not.toBe(rendered.reviewToken);
    expect(store.startCalls).toHaveLength(1);
    expect(store.startCalls[0]).toMatchObject({
      route: "checkout/addons/start",
      outcome: "refused",
      errorCode: "REVIEWED_CART_MISMATCH",
    });
    expect(store.startCalls[0]!.body.reviewToken).toBe(rendered.reviewToken);
    expect(store.orders).toHaveLength(0);
    // Coupons was re-evaluated (hold: false) against the refreshed cart after the mismatch.
    expect(store.couponCalls.at(-1)).toMatchObject({ hold: false, codes: ["FREE9"] });

    // Resubmitting through checkout/addons/start with the refreshed token succeeds and places the order.
    const confirmed = await postCheckout(
      store,
      jar,
      postRequest(formParams(blocked.page.reviewToken, { coupon: "FREE9" })),
      couponsOn,
    );
    expect(confirmed).toEqual({ redirect: "/checkout/success" });
    expect(store.startCalls).toHaveLength(2);
    expect(store.startCalls[1]).toMatchObject({
      route: "checkout/addons/start",
      outcome: "paid",
    });
    expect(store.startCalls[1]!.body.reviewToken).toBe(blocked.page.reviewToken);
    expect(store.orders).toHaveLength(1);
    expect(store.orders[0]!.lines.map((line) => line.catalogItemId)).toEqual(["item_east_map"]);
  });
});
