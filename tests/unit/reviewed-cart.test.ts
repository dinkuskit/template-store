import { describe, expect, it } from "vitest";

import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
  SUPPORTED_GUEST_CHECKOUT_ROUTES,
} from "../../src/features/guest-cart/index.js";
import {
  REVIEWED_CART_CHANGED_MESSAGE,
  readReviewedToken,
  reviewedCartFingerprint,
  reviewedCartStale,
  REVIEWED_CART_FIELD,
} from "../../src/features/guest-cart/reviewed-cart.js";
import {
  addToServerCart,
  readContactForm,
  setServerCartQuantity,
  startServerCheckout,
  type ServerCartContext,
} from "../../src/features/guest-cart/server-cart.js";
import { loadServerCartPage } from "../../src/features/guest-cart/server-view.js";
import type { GuestCartCatalogSnapshot } from "../../src/features/guest-cart/present.js";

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

describe("reviewed cart fingerprint", () => {
  it("is deterministic and ignores line order", () => {
    const first = reviewedCartFingerprint(
      cart({ item_east_map: 1, item_guide: 1 }),
      [snapshot("item_east_map", "0"), snapshot("item_guide", "900")],
    );
    const second = reviewedCartFingerprint(
      cart({ item_guide: 1, item_east_map: 1 }),
      [snapshot("item_guide", "900"), snapshot("item_east_map", "0")],
    );
    expect(first).toBe(second);
    expect(first).toMatch(/^review:[0-9a-f]{8}:\d+$/u);
  });

  it("covers the cart version so any Commerce write is a stale form", () => {
    const snaps = [snapshot("item_east_map", "0")];
    expect(reviewedCartFingerprint(cart({ item_east_map: 1 }, "v3"), snaps))
      .not.toBe(reviewedCartFingerprint(cart({ item_east_map: 1 }, "v4"), snaps));
  });

  it("detects a removed $9 guide leaving a $0 order", () => {
    const before = reviewedCartFingerprint(
      cart({ item_east_map: 1, item_guide: 1 }),
      [snapshot("item_east_map", "0"), snapshot("item_guide", "900")],
    );
    const after = reviewedCartFingerprint(
      cart({ item_east_map: 1 }),
      [snapshot("item_east_map", "0")],
    );
    expect(before).not.toBe(after);
    expect(reviewedCartStale(before, after)).toBe(true);
    expect(reviewedCartStale(after, after)).toBe(false);
  });

  it("detects a same-price $0 East map replaced by a $0 West map", () => {
    const east = reviewedCartFingerprint(cart({ item_east_map: 1 }), [snapshot("item_east_map", "0")]);
    const west = reviewedCartFingerprint(cart({ item_west_map: 1 }), [snapshot("item_west_map", "0")]);
    expect(east).not.toBe(west);
  });

  it("detects quantity and price changes", () => {
    const snaps = [snapshot("item_guide", "900")];
    expect(reviewedCartFingerprint(cart({ item_guide: 1 }), snaps))
      .not.toBe(reviewedCartFingerprint(cart({ item_guide: 2 }), snaps));
    expect(reviewedCartFingerprint(cart({ item_guide: 1 }), [snapshot("item_guide", "900")]))
      .not.toBe(reviewedCartFingerprint(cart({ item_guide: 1 }), [snapshot("item_guide", "800")]));
  });

  it("treats a missing or malformed submitted token as stale", () => {
    expect(reviewedCartStale(null, "review:00000000:1")).toBe(true);
    expect(reviewedCartStale("", "review:00000000:1")).toBe(true);
    expect(reviewedCartStale("tampered", "review:00000000:1")).toBe(true);
    expect(readReviewedToken(new FormData())).toBeNull();
  });

  it("reads the hidden token from the checkout form", () => {
    const form = new FormData();
    form.set(REVIEWED_CART_FIELD, "review:deadbeef:2");
    expect(readReviewedToken(form)).toBe("review:deadbeef:2");
    expect(REVIEWED_CART_CHANGED_MESSAGE).toContain("changed");
  });
});

type Line = { catalogItemId: string; quantity: number };
type Commerce = ReturnType<typeof fakeCommerce>;

/** A stand-in for Commerce's public guest routes: prepare, cart and start. */
function fakeCommerce() {
  const carts = new Map<string, { lines: Line[]; version: string | null; writes: number; started: number }>();
  const calls: { route: string }[] = [];
  let next = 0;
  const projection = () => ({
    schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
    state: "pending" as const,
    attemptId: null,
    redirectUrl: null,
    retryAfter: null,
    lines: [],
    order: null,
  });
  const ok = (id: string, extra: Record<string, unknown> = {}) => {
    const cart = carts.get(id)!;
    return {
      success: true,
      data: {
        ok: true, capabilityId: id, checkout: projection(),
        cart: { lines: cart.lines, version: cart.version, expiresAt: 1_900_000_000 },
        ...extra,
      },
    };
  };
  const refuse = (code: string) => ({ success: true, data: { ok: false, error: { code, message: code } } });
  const dispatch = async (pluginId: string, method: string, path: string, request: Request) => {
    if (!path.startsWith("checkout/guest/")) return { success: false, error: { code: "NOT_FOUND", message: "not found" } };
    expect(pluginId).toBe(COMMERCE_REGISTRY_RUNTIME_ID);
    expect(method).toBe("POST");
    const route = path.replace("checkout/guest/", "");
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    const presented = request.headers.get(GUEST_CHECKOUT_CAPABILITY_HEADER);
    calls.push({ route });
    if (route === "prepare") {
      const id = `cap${++next}`;
      carts.set(id, { lines: [], version: null, writes: 0, started: 0 });
      return ok(id, { capability: { capabilityId: id, capability: `${id}.secret`, retention: "json-body", header: GUEST_CHECKOUT_CAPABILITY_HEADER } });
    }
    const id = presented?.split(".")[0] ?? "";
    const cart = carts.get(id);
    if (!cart || presented !== `${id}.secret`) return refuse("CAPABILITY_DENIED");
    if (route === "cart") {
      if (!("lines" in body)) return ok(id);
      if (body.version !== cart.version) return refuse("CONTENTION");
      const merged = new Map<string, number>();
      for (const line of body.lines as (Line & { productId?: string; options?: Record<string, string> })[]) {
        const itemId = line.catalogItemId ?? (line.productId === "prod_tee" && line.options?.Size === "M" ? "item_tee_m" : null);
        if (!itemId || itemId === "item_gone") return refuse("PRODUCT_UNAVAILABLE");
        merged.set(itemId, (merged.get(itemId) ?? 0) + line.quantity);
      }
      cart.lines = [...merged].map(([catalogItemId, quantity]) => ({ catalogItemId, quantity })).sort((a, b) => a.catalogItemId.localeCompare(b.catalogItemId));
      cart.version = `v${++cart.writes}`;
      return ok(id);
    }
    if (route === "start") {
      if (!cart.lines.length) return refuse("INVALID_CART");
      cart.started += 1;
      return ok(id);
    }
    return refuse("UNAVAILABLE");
  };
  return {
    carts, calls, dispatch,
    starts: () => calls.filter((call) => call.route === "start").length,
  };
}

function fakeCookies(initial: Record<string, string> = {}) {
  const jar = new Map(Object.entries(initial));
  const set: { name: string; value: string; options: Record<string, unknown> }[] = [];
  return {
    jar,
    set,
    cookies: {
      get: (name: string) => jar.has(name) ? { value: jar.get(name)! } : undefined,
      set: (name: string, value: string, options: Record<string, unknown>) => { jar.set(name, value); set.push({ name, value, options }); },
    },
  };
}

function context(commerce: Commerce, jar = fakeCookies(), init: RequestInit & { url?: string } = {}): ServerCartContext & { jar: ReturnType<typeof fakeCookies> } {
  const url = new URL(init.url ?? "https://shop.test/checkout");
  return {
    locals: {
      emdash: {
        handlePublicPluginApiRoute: commerce.dispatch,
        getRuntimePluginSettingsSchema: () => ({}),
        getPluginRouteMeta: (_id: string, path: string) =>
          SUPPORTED_GUEST_CHECKOUT_ROUTES.includes(path as never) ? { public: true, methods: ["POST"] } : null,
      },
    } as unknown as App.Locals,
    request: new Request(url, init),
    url,
    cookies: jar.cookies as never,
    jar,
  };
}

function checkoutForm(token: string): FormData {
  const form = new FormData();
  form.set(REVIEWED_CART_FIELD, token);
  form.set("email", "shopper@example.test");
  for (const [field, value] of Object.entries({ name: "Ada", line1: "1 Main St", city: "Asheville", region: "NC", postalCode: "28801", country: "us" })) {
    form.set(`delivery[${field}]`, value);
  }
  form.set("billingSame", "on");
  return form;
}

/**
 * One checkout POST, mirroring src/pages/checkout/index.astro: read contact,
 * refuse a stale reviewed-cart stamp before starting checkout, otherwise start.
 */
async function checkoutPost(commerce: Commerce, jar: ReturnType<typeof fakeCookies>, form: FormData) {
  const ctx = context(commerce, jar);
  const page = await loadServerCartPage(ctx, true);
  const read = readContactForm(form, page.view.needsDelivery);
  if (read.error) return { stale: null, started: null, read, page };
  if (reviewedCartStale(readReviewedToken(form), page.reviewToken)) {
    return { stale: true as const, started: null, read, page };
  }
  const started = await startServerCheckout(ctx, read.contact!, read.news, []);
  return { stale: false as const, started, read, page };
}

describe("reviewed cart checkout guard (POST)", () => {
  it("places an unchanged $0 free cart order", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_east_map", quantity: 1 });
    const rendered = await loadServerCartPage(context(commerce, jar), true);
    const result = await checkoutPost(commerce, jar, checkoutForm(rendered.reviewToken));
    expect(result.stale).toBe(false);
    expect(result.started?.ok).toBe(true);
    expect(commerce.starts()).toBe(1);
  });

  it("blocks a stale tab after the $9 guide is removed, then places on resubmit", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_east_map", quantity: 1 });
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_guide", quantity: 1 });
    const rendered = await loadServerCartPage(context(commerce, jar), true);
    const staleForm = checkoutForm(rendered.reviewToken);
    await setServerCartQuantity(context(commerce, jar), "item_guide", 0);
    const blocked = await checkoutPost(commerce, jar, staleForm);
    expect(blocked.stale).toBe(true);
    expect(blocked.started).toBeNull();
    expect(commerce.starts()).toBe(0);
    expect(blocked.page.result.cart?.lines).toEqual([{ catalogItemId: "item_east_map", quantity: 1 }]);
    expect(blocked.read.values.email).toBe("shopper@example.test");
    expect(blocked.page.reviewToken).not.toBe(rendered.reviewToken);
    const retried = await checkoutPost(commerce, jar, checkoutForm(blocked.page.reviewToken));
    expect(retried.stale).toBe(false);
    expect(retried.started?.ok).toBe(true);
    expect(commerce.starts()).toBe(1);
  });

  it("blocks a same-price $0 East map replaced by a $0 West map, then places on resubmit", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_east_map", quantity: 1 });
    const rendered = await loadServerCartPage(context(commerce, jar), true);
    const staleForm = checkoutForm(rendered.reviewToken);
    await setServerCartQuantity(context(commerce, jar), "item_east_map", 0);
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_west_map", quantity: 1 });
    const blocked = await checkoutPost(commerce, jar, staleForm);
    expect(blocked.stale).toBe(true);
    expect(commerce.starts()).toBe(0);
    expect(blocked.page.result.cart?.lines).toEqual([{ catalogItemId: "item_west_map", quantity: 1 }]);
    expect(blocked.read.values.email).toBe("shopper@example.test");
    const retried = await checkoutPost(commerce, jar, checkoutForm(blocked.page.reviewToken));
    expect(retried.stale).toBe(false);
    expect(retried.started?.ok).toBe(true);
    expect(commerce.starts()).toBe(1);
  });
});
