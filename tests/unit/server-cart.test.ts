import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { settleCheckout } = vi.hoisted(() => ({ settleCheckout: vi.fn() }));
vi.mock("../../starter/src/features/store-host/index.js", () => ({ storeHost: { settleCheckout }, checkoutIsOpen: async () => true }));

import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  GUEST_CART_MAX_LINES,
  GUEST_CART_MAX_QUANTITY,
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
  SUPPORTED_GUEST_CHECKOUT_ROUTES,
  parseGuestCheckoutWireResult,
} from "../../starter/src/features/guest-cart/index.js";
import {
  CART_COOKIE,
  CART_COUNT_COOKIE,
  CART_LINK_COOKIE,
  CART_STOP_COOKIE,
  addToServerCart,
  changeServerCart,
  cartJson,
  readBoundedBody,
  readBoundedForm,
  readAddForm,
  readContactForm,
  readContactRequirements,
  readServerCart,
  readUpdatesForm,
  resetContactRequirementsCacheForTest,
  sameStoreRequest,
  setServerCartQuantity,
  startDemoCheckout,
  type ServerCartContext,
} from "../../starter/src/features/guest-cart/server-cart.js";
import { getPickUp, postAdd, postChange, postStop, postUpdate, postUpdateForm } from "../../starter/src/features/guest-cart/cart-routes.js";
import { loadCheckoutReturn } from "../../starter/src/features/guest-cart/server-return.js";
import { loadServerCartPage } from "../../starter/src/features/guest-cart/server-view.js";
import {
  publishPlaygroundCheckoutBindings,
  type PlaygroundCheckoutBindingRecord,
  type PlaygroundCheckoutBindingStore,
} from "../../apps/playground/src/features/playground-checkout/binding-auth.js";
import { playgroundPaymentsFetch, withCheckoutVisitor } from "../../apps/playground/src/features/playground-checkout/payments-port.js";
import { PLAYGROUND_COOKIE_NAME } from "../../apps/playground/src/features/playground/contract.js";
import { providePlaygroundStore } from "../../apps/playground/src/features/playground/store-services.js";

type Line = { catalogItemId: string; quantity: number };
type Attempt = { attemptId: string; state: "pending" | "paid" | "recoverable-failure" | "released-retry"; redirectUrl: string | null; order?: Record<string, unknown> };

/**
 * A stand-in for Commerce's public guest routes: prepare, cart (read or versioned replace) and start. With `catalog`
 * it also answers what an item is, and only item_gone is sold out.
 */
function fakeCommerce(options: { requirePhoneNumber?: boolean; catalog?: boolean } = {}) {
  const carts = new Map<string, { lines: Line[]; version: string | null; writes: number; attempt?: Attempt }>();
  const calls: { route: string; body: Record<string, unknown>; key: string | null }[] = [];
  let next = 0;
  const projection = (attempt?: Attempt) => ({
    schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
    state: attempt?.state ?? "pending",
    attemptId: attempt?.attemptId ?? null,
    redirectUrl: attempt?.redirectUrl ?? null,
    retryAfter: attempt?.state === "released-retry" ? attempt.attemptId : null,
    lines: [],
    order: attempt?.state === "paid"
      ? {
          orderId: "order:internal-id", receiptId: "rcpt_1",
          lines: [{ catalogItemId: "item_hat", name: "Hat", quantity: 2, unitPrice: { currency: "USD", minor: "1500" } }],
          total: { currency: "USD", minor: "3000" },
          ...attempt.order,
        }
      : null,
  });
  const ok = (id: string, extra: Record<string, unknown> = {}) => {
    const cart = carts.get(id)!;
    return {
      success: true,
      data: {
        ok: true, capabilityId: id, checkout: projection(cart.attempt),
        cart: { lines: cart.attempt?.state === "paid" ? [] : cart.lines, version: cart.version, expiresAt: 1_900_000_000 },
        ...extra,
      },
    };
  };
  const refuse = (code: string) => ({ success: true, data: { ok: false, error: { code, message: code } } });
  const dispatch = async (pluginId: string, method: string, path: string, request: Request) => {
    if (options.catalog && path === "catalog/public/item") {
      const id = new URL(request.url).searchParams.get("itemId")!, sellable = id !== "item_gone";
      return { success: true, data: { id, name: id, sku: id, price: { currency: "USD", minor: "1500" }, availability: { status: sellable ? "in-stock" : "out-of-stock", sellable, listable: true } } };
    }
    if (!path.startsWith("checkout/guest/")) return { success: false, error: { code: "NOT_FOUND", message: "not found" } };
    expect(pluginId).toBe(COMMERCE_REGISTRY_RUNTIME_ID);
    expect(method).toBe("POST");
    expect(request.headers.get("sec-fetch-site")).toBe("same-origin");
    const route = path.replace("checkout/guest/", "");
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    const presented = request.headers.get(GUEST_CHECKOUT_CAPABILITY_HEADER);
    calls.push({ route, body, key: presented });
    if (route === "prepare") {
      const id = `cap${++next}`;
      carts.set(id, { lines: [], version: null, writes: 0 });
      return ok(id, {
        capability: { capabilityId: id, capability: `${id}.secret`, retention: "json-body", header: GUEST_CHECKOUT_CAPABILITY_HEADER },
        contactRequirements: { requirePhoneNumber: options.requirePhoneNumber ?? false },
      });
    }
    const id = presented?.split(".")[0] ?? "";
    const cart = carts.get(id);
    if (!cart || presented !== `${id}.secret`) return refuse("CAPABILITY_DENIED");
    if (route === "cart") {
      if (!("lines" in body)) return ok(id);
      if (cart.attempt && cart.attempt.state !== "released-retry") return refuse("CHECKOUT_FROZEN");
      if (body.version !== cart.version) return refuse("CONTENTION");
      const merged = new Map<string, number>();
      for (const line of body.lines as (Line & { productId?: string; options?: Record<string, string> })[]) {
        const itemId = line.catalogItemId ?? (line.productId === "prod_tee" && line.options?.Size === "M" ? "item_tee_m" : null);
        if (!itemId || itemId === "item_gone") return refuse("PRODUCT_UNAVAILABLE");
        merged.set(itemId, (merged.get(itemId) ?? 0) + line.quantity);
      }
      cart.lines = [...merged].map(([catalogItemId, quantity]) => ({ catalogItemId, quantity })).sort((a, b) => a.catalogItemId.localeCompare(b.catalogItemId));
      // As in Commerce, no two carts ever share a version.
      cart.version = `${id === "cap1" ? "" : `${id}-`}v${++cart.writes}`;
      return ok(id);
    }
    if (route === "start") {
      if (!cart.lines.length) return refuse("INVALID_CART");
      cart.attempt = { attemptId: `att_${id}`, state: "pending", redirectUrl: "https://checkout.stripe.com/c/pay/cs_test_1" };
      return ok(id);
    }
    return refuse("UNAVAILABLE");
  };
  return { carts, calls, dispatch, catalog: options.catalog ?? false };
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

function context(commerce: ReturnType<typeof fakeCommerce>, jar = fakeCookies(), init: RequestInit & { url?: string } = {}): ServerCartContext & { jar: ReturnType<typeof fakeCookies> } {
  const url = new URL(init.url ?? "https://shop.test/cart");
  return {
    locals: {
      emdash: {
        handlePublicPluginApiRoute: commerce.dispatch,
        getRuntimePluginSettingsSchema: () => ({}),
        getPluginRouteMeta: (_id: string, path: string) =>
          SUPPORTED_GUEST_CHECKOUT_ROUTES.includes(path as never) ? { public: true, methods: ["POST"] }
            : commerce.catalog && path === "catalog/public/item" ? { public: true, methods: ["GET"] } : null,
      },
    } as unknown as App.Locals,
    request: new Request(url, init),
    url,
    cookies: jar.cookies as never,
    jar,
  };
}

// What @dinkuskit/host makes of a checkout is its own to prove (packages/host); here it answers what each test needs.
beforeEach(() => settleCheckout.mockReset().mockResolvedValue({ status: "paid", orderId: "order:internal-id", checkout: null }));
afterEach(() => {
  resetContactRequirementsCacheForTest();
});

/** The same store as the playground, whose released Commerce still checks its own payments. */
function playgroundContext(...args: Parameters<typeof context>) {
  const ctx = context(...args);
  Object.assign(ctx.locals, { __playgroundDb: {} });
  providePlaygroundStore(ctx.locals);
  return ctx;
}

describe("server cart", () => {
  it("makes a cart on the first add and keeps its key only in an HttpOnly cookie", async () => {
    const commerce = fakeCommerce();
    const ctx = context(commerce);
    const result = await addToServerCart(ctx, { catalogItemId: "item_hat", quantity: 2 });
    expect(result).toMatchObject({ ok: true, cart: { itemCount: 2, version: "v1" } });
    const key = ctx.jar.set.find((entry) => entry.name === CART_COOKIE)!;
    expect(key).toMatchObject({ value: "cap1.secret", options: { httpOnly: true, sameSite: "lax", secure: true, path: "/" } });
    const count = ctx.jar.set.find((entry) => entry.name === CART_COUNT_COOKIE)!;
    expect(count).toMatchObject({ value: "2" });
    expect(count.options.httpOnly).toBeUndefined();
    expect(commerce.calls.map((call) => call.route)).toEqual(["prepare", "cart"]);
  });

  it("keeps the smaller UTF-8 response limit when preparing a cart key", async () => {
    const commerce = fakeCommerce();
    const dispatch = commerce.dispatch;
    commerce.dispatch = async (...args) => ({ ...await dispatch(...args), fixturePadding: "山".repeat(22_000) });
    const ctx = context(commerce);
    expect(await addToServerCart(ctx, { catalogItemId: "item_hat", quantity: 1 }))
      .toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(commerce.calls.map(call => call.route)).toEqual(["prepare"]);
    expect(ctx.jar.set).toHaveLength(0);
  });

  it("renews the cart key's 30 days with every saved change", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    jar.set.length = 0;
    await setServerCartQuantity(context(commerce, jar), "item_hat", 2);
    expect(jar.set.find((entry) => entry.name === CART_COOKIE)).toMatchObject({ value: "cap1.secret", options: { httpOnly: true, secure: true, maxAge: 30 * 86_400 } });
  });

  it("adds to, changes and removes from the same cart, quoting what it read", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    await addToServerCart(context(commerce, jar), { productId: "prod_tee", options: { Size: "M" }, quantity: 1 });
    expect(commerce.calls.at(-1)?.body).toEqual({
      version: "v1",
      lines: [{ catalogItemId: "item_hat", quantity: 1 }, { productId: "prod_tee", options: { Size: "M" }, quantity: 1 }],
    });
    expect(await setServerCartQuantity(context(commerce, jar), "item_hat", 4)).toMatchObject({ ok: true, cart: { itemCount: 5 } });
    expect(await setServerCartQuantity(context(commerce, jar), "item_tee_m", 0)).toMatchObject({
      ok: true, cart: { lines: [{ catalogItemId: "item_hat", quantity: 4 }] },
    });
  });

  it("starts a fresh cart once the old one is paid, or its key is refused", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    commerce.carts.get("cap1")!.attempt = { attemptId: "att_1", state: "paid", redirectUrl: null };
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_cap", quantity: 1 });
    expect(jar.jar.get(CART_COOKIE)).toBe("cap2.secret");
    const stale = fakeCookies({ [CART_COOKIE]: "cap9.secret" });
    expect(await addToServerCart(context(commerce, stale), { catalogItemId: "item_hat", quantity: 1 })).toMatchObject({ ok: true });
    expect(stale.jar.get(CART_COOKIE)).toBe("cap3.secret");
  });

  it("keeps the cart held while a payment is open and says so", async () => {
    settleCheckout.mockResolvedValue({ status: "unpaid", orderId: "order:att_1" });
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    commerce.carts.get("cap1")!.attempt = { attemptId: "att_1", state: "pending", redirectUrl: "https://checkout.stripe.com/c/pay/x" };
    const held = await addToServerCart(context(commerce, jar), { catalogItemId: "item_cap", quantity: 1 });
    expect(held).toMatchObject({ ok: false, error: { code: "CHECKOUT_FROZEN" }, cart: { itemCount: 1 } });
    expect(cartJson(held)).toMatchObject({ ok: false, checkout: { open: true, continueUrl: "/checkout" } });
    expect(settleCheckout).toHaveBeenCalledWith({ cartKey: "cap1.secret" });
  });

  it("takes the change after all when the payment that held the cart turns out to be over", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    const cart = commerce.carts.get("cap1")!;
    const hold = () => { cart.attempt = { attemptId: "att_1", state: "pending", redirectUrl: "https://checkout.stripe.com/c/pay/x" }; };
    const becomes = (status: "ended" | "paid") => settleCheckout.mockImplementationOnce(async () => {
      cart.attempt!.state = status === "paid" ? "paid" : "released-retry";
      cart.version = `v${++cart.writes}`;
      return { status, orderId: "order:att_1" };
    });
    hold();
    becomes("ended");
    expect(await addToServerCart(context(commerce, jar), { catalogItemId: "item_cap", quantity: 1 })).toMatchObject({ ok: true, cart: { itemCount: 2 } });
    expect(jar.jar.get(CART_COOKIE)).toBe("cap1.secret");

    // An agent quoted the held cart: whatever became of the payment, it reads the cart again, and this cart stays its own.
    for (const status of ["ended", "paid"] as const) {
      hold();
      becomes(status);
      const quoted = { version: cart.version };
      const answer = await changeServerCart(context(commerce, jar), () => [{ catalogItemId: "item_cap", quantity: 5 }], quoted);
      expect(answer).toMatchObject({ ok: false, error: { code: "CONTENTION" } });
      expect(jar.jar.get(CART_COOKIE)).toBe("cap1.secret");
    }

    hold();
    becomes("paid");
    expect(await addToServerCart(context(commerce, jar), { catalogItemId: "item_cap", quantity: 1 })).toMatchObject({ ok: true, cart: { itemCount: 1 } });
    expect(jar.jar.get(CART_COOKIE)).toBe("cap2.secret");
  });

  it("keeps the cart held independently of whether the attempt has a usable payment link", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    const ctx = playgroundContext(commerce, jar);
    await addToServerCart(ctx, { catalogItemId: "item_hat", quantity: 1 });
    const cart = commerce.carts.get("cap1")!;
    const pay = "https://checkout.stripe.com/c/pay/x";
    expect(await loadServerCartPage(ctx, true)).toMatchObject({ paymentHeld: false, openPayment: null });
    cart.attempt = { attemptId: "att_1", state: "pending", redirectUrl: pay };
    // Every other store goes on through /checkout, whatever address Commerce has.
    expect(await loadServerCartPage(context(commerce, jar), true)).toMatchObject({ paymentHeld: true, continuePayment: true, openPayment: null });
    expect(await loadServerCartPage(ctx, true)).toMatchObject({ paymentHeld: true, continuePayment: false, openPayment: pay });
    cart.attempt.redirectUrl = null;
    expect(await loadServerCartPage(ctx, true)).toMatchObject({ paymentHeld: true, continuePayment: false, openPayment: null });
    cart.attempt.state = "recoverable-failure";
    expect(await loadServerCartPage(ctx, true)).toMatchObject({ paymentHeld: true, openPayment: null });
    cart.attempt.state = "released-retry";
    expect(await loadServerCartPage(ctx, true)).toMatchObject({ paymentHeld: false, openPayment: null });
    cart.attempt.state = "paid";
    expect(await loadServerCartPage(context(commerce, jar), true)).toMatchObject({ paymentHeld: false, continuePayment: false, openPayment: null });
    expect(jar.jar.get(CART_COOKIE)).toBe("cap1.secret");
    expect(commerce.calls.some(({ route }) => route === "start")).toBe(false);
  });

  it("reads no cookie as an empty cart and puts a stale count right", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies({ [CART_COUNT_COOKIE]: "3" });
    expect(await readServerCart(context(commerce, jar))).toMatchObject({ ok: false, error: { code: "NO_CART" }, cart: { itemCount: 0 } });
    expect(jar.jar.get(CART_COUNT_COOKIE)).toBe("0");
    expect(commerce.calls).toEqual([]);

    const roJar = fakeCookies({ [CART_COUNT_COOKIE]: "3" });
    expect(await readServerCart(context(commerce, roJar), { readOnly: true })).toMatchObject({ ok: false, error: { code: "NO_CART" }, cart: { itemCount: 0 } });
    expect(roJar.jar.get(CART_COUNT_COOKIE)).toBe("0");

    const deniedJar = fakeCookies({ [CART_COOKIE]: "bad.secret", [CART_COUNT_COOKIE]: "2" });
    expect(await readServerCart(context(commerce, deniedJar), { readOnly: true })).toMatchObject({ ok: false, error: { code: "NO_CART" }, cart: { itemCount: 0 } });
    expect(deniedJar.jar.get(CART_COUNT_COOKIE)).toBe("0");

    const okJar = fakeCookies();
    await addToServerCart(context(commerce, okJar), { catalogItemId: "item_hat", quantity: 2 });
    okJar.jar.set(CART_COUNT_COOKIE, "9");
    const callsBefore = commerce.calls.length;
    expect(await readServerCart(context(commerce, okJar), { readOnly: true })).toMatchObject({ ok: true, cart: { itemCount: 2 } });
    expect(okJar.jar.get(CART_COUNT_COOKIE)).toBe("2");
    expect(commerce.calls.slice(callsBefore).find((c) => c.route === "cart")?.body).toEqual({ readOnly: true });
  });

  it("starts checkout from the saved cart with only the contact", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    const started = await startDemoCheckout(context(commerce, jar), { email: "a@example.test" });
    expect(started).toMatchObject({ ok: true, checkout: { state: "pending", attemptId: "att_cap1" } });
    expect(commerce.calls.find((call) => call.route === "start")?.body).toEqual({ contact: { email: "a@example.test" } });
    expect(await startDemoCheckout(context(commerce, fakeCookies()), { email: "a@example.test" })).toMatchObject({ ok: false, error: { code: "NO_CART" } });
  });

  it("sends the news tick only when the shopper ticked it (commerce-abandoned-cart-email-20261122)", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    await startDemoCheckout(context(commerce, jar), { email: "a@example.test" }, true);
    expect(commerce.calls.find((call) => call.route === "start")?.body).toEqual({ contact: { email: "a@example.test" }, news: true });
  });
});

describe("store forms", () => {
  it("reads the add form by item id, or by product and options", () => {
    const single = new FormData();
    single.set("id", "item_hat");
    single.set("quantity", "3");
    expect(readAddForm(single)).toEqual({ catalogItemId: "item_hat", quantity: 3 });
    const sized = new FormData();
    sized.set("productId", "prod_tee");
    sized.set("options[Size]", "M");
    expect(readAddForm(sized)).toEqual({ productId: "prod_tee", options: { Size: "M" }, quantity: 1 });
    sized.set("quantity", "0");
    expect(readAddForm(sized)).toBeNull();
    expect(readAddForm(new FormData())).toBeNull();
  });

  it("keeps the whole option when its first 120 characters name another variant", () => {
    const form = new FormData();
    form.set("productId", "prod_map");
    const basic = "Trail map".padEnd(120, "山");
    const withTracks = `${basic} + GPX`;
    form.set("options[Edition]", withTracks);
    expect(readAddForm(form)).toEqual({ productId: "prod_map", options: { Edition: withTracks }, quantity: 1 });
  });

  it("accepts Commerce's 160-character option names and values but refuses longer ones whole", () => {
    const form = new FormData();
    form.set("productId", "prod_map");
    form.set("options[Format]", "PDF");
    const name = "Region".padEnd(160, "山"), choice = "East".padEnd(160, "山");
    form.set(`options[${name}]`, choice);
    expect(readAddForm(form)).toEqual({ productId: "prod_map", options: { Format: "PDF", [name]: choice }, quantity: 1 });
    form.set(`options[${name}]`, `${choice}!`);
    expect(readAddForm(form)).toBeNull();
    form.delete(`options[${name}]`);
    form.set(`options[${name}!]`, choice);
    expect(readAddForm(form)).toBeNull();
  });

  it("defaults an omitted add quantity but does not treat blank or truncated values as an add", () => {
    const form = new FormData();
    form.set("id", "item_hat");
    expect(readAddForm(form)).toEqual({ catalogItemId: "item_hat", quantity: 1 });
    for (const quantity of ["", "  ", "2.05", "100", "2abc"]) {
      form.set("quantity", quantity);
      expect(readAddForm(form), JSON.stringify(quantity)).toBeNull();
    }
    form.set("quantity", " 2 ");
    expect(readAddForm(form)).toEqual({ catalogItemId: "item_hat", quantity: 2 });
  });

  it("reads the checkout form with billing same as delivery by default, and names the first missing field", () => {
    const form = new FormData();
    form.set("email", "a@example.test");
    for (const [field, value] of Object.entries({ name: "Ada", line1: "1 Main St", city: "Asheville", region: "NC", postalCode: "28801", country: "us" })) {
      form.set(`delivery[${field}]`, value);
    }
    form.set("billingSame", "on");
    const read = readContactForm(form, true);
    expect(read.error).toBeNull();
    expect(read.contact).toEqual({
      email: "a@example.test",
      delivery: { name: "Ada", line1: "1 Main St", city: "Asheville", region: "NC", postalCode: "28801", country: "US" },
      billing: { name: "Ada", line1: "1 Main St", city: "Asheville", region: "NC", postalCode: "28801", country: "US" },
    });
    form.delete("billingSame");
    expect(readContactForm(form, true).error).toMatchObject({ field: "billing[name]" });
    form.delete("delivery[region]");
    expect(readContactForm(form, true).error).toMatchObject({ field: "delivery[region]" });
    form.set("email", "nope");
    expect(readContactForm(form, true)).toMatchObject({ contact: null, error: { field: "email" }, values: { email: "nope" } });
  });

  it("reads the unticked news box as no, and keeps a tick on a refused post", () => {
    const form = new FormData();
    form.set("email", "a@example.test");
    for (const [field, value] of Object.entries({ name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" })) form.set(`billing[${field}]`, value);
    expect(readContactForm(form, false)).toMatchObject({ error: null, news: false, values: { news: "" } });
    form.set("news", "on");
    expect(readContactForm(form, false)).toMatchObject({ error: null, news: true });
    form.set("email", "");
    expect(readContactForm(form, false)).toMatchObject({ error: { field: "email" }, values: { news: "on" } });
  });

  it("takes writes only from this store", () => {
    const commerce = fakeCommerce();
    expect(sameStoreRequest(context(commerce, fakeCookies(), { headers: { "sec-fetch-site": "same-origin", origin: "https://shop.test" } }))).toBe(true);
    expect(sameStoreRequest(context(commerce, fakeCookies(), { headers: { "sec-fetch-site": "cross-site" } }))).toBe(false);
    expect(sameStoreRequest(context(commerce, fakeCookies(), { headers: { origin: "https://evil.test" } }))).toBe(false);
  });
});

describe("phone number at checkout", () => {
  it("reads Commerce's phone requirement from prepare and defaults to not required when absent", async () => {
    expect(await readContactRequirements(context(fakeCommerce({ requirePhoneNumber: true })))).toEqual({
      phoneMode: "required",
      requirePhoneNumber: true,
    });
    resetContactRequirementsCacheForTest();
    expect(await readContactRequirements(context(fakeCommerce({ requirePhoneNumber: false })))).toEqual({
      phoneMode: "hidden",
      requirePhoneNumber: false,
    });
    resetContactRequirementsCacheForTest();
    expect(await readContactRequirements(context(fakeCommerce()))).toEqual({
      phoneMode: "hidden",
      requirePhoneNumber: false,
    });
  });

  it("parses contactRequirements and a phone contact from the wire result", () => {
    const parsed = parseGuestCheckoutWireResult({
      success: true,
      data: {
        ok: true,
        capabilityId: "cap1",
        contactRequirements: { requirePhoneNumber: true },
        checkout: {
          schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
          state: "pending",
          attemptId: null,
          redirectUrl: null,
          retryAfter: null,
          order: null,
          contact: { email: "a@example.test", phone: "555-0100" },
        },
      },
    });
    expect(parsed?.ok && parsed.contactRequirements).toEqual({ phoneMode: "required", requirePhoneNumber: true });
    expect(parsed?.ok && parsed.checkout.contact).toEqual({ email: "a@example.test", phone: "555-0100" });
    expect(parseGuestCheckoutWireResult({
      success: true,
      data: {
        ok: true, capabilityId: "cap1",
        checkout: { schema: GUEST_CHECKOUT_PROJECTION_SCHEMA, state: "pending", attemptId: null, redirectUrl: null, retryAfter: null, order: null },
      },
    })?.ok).toBe(true);
  });

  it("requires a phone number only when Commerce requires one and keeps the typed value on refusal", () => {
    const form = new FormData();
    form.set("email", "a@example.test");
    for (const [field, value] of Object.entries({ name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" })) form.set(`billing[${field}]`, value);
    const missing = readContactForm(form, false, true);
    expect(missing).toMatchObject({ contact: null, error: { field: "phone" }, values: { email: "a@example.test", phone: "" } });
    // Without the requirement, the same form starts checkout with no phone.
    expect(readContactForm(form, false, false)).toMatchObject({ error: null, values: { phone: "" } });
    expect(readContactForm(form, false)).toMatchObject({ error: null });
  });

  it("submits the phone number to Commerce and keeps it on a refused post", async () => {
    const form = new FormData();
    form.set("email", "a@example.test");
    form.set("phone", "555-0100");
    for (const [field, value] of Object.entries({ name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" })) form.set(`billing[${field}]`, value);
    const read = readContactForm(form, false, true);
    expect(read.error).toBeNull();
    expect(read.contact).toEqual({ email: "a@example.test", phone: "555-0100", billing: { name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" } });
    const commerce = fakeCommerce({ requirePhoneNumber: true });
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    const started = await startDemoCheckout(context(commerce, jar), read.contact!, false, []);
    expect(started).toMatchObject({ ok: true });
    expect(commerce.calls.find((call) => call.route === "start")?.body).toEqual({
      contact: { email: "a@example.test", phone: "555-0100", billing: { name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" } },
    });
    // A refused post keeps the typed phone alongside the other fields.
    form.set("email", "");
    expect(readContactForm(form, false, true)).toMatchObject({ error: { field: "email" }, values: { phone: "555-0100" } });
  });

  it("refuses control characters in a phone number as a phone field error", () => {
    const form = new FormData();
    form.set("email", "a@example.test");
    form.set("phone", "555\u0000" + "0100");
    for (const [field, value] of Object.entries({ name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" })) form.set(`billing[${field}]`, value);
    expect(readContactForm(form, false, true)).toMatchObject({ contact: null, error: { field: "phone" } });
  });
});

function apiContext(commerce: ReturnType<typeof fakeCommerce>, jar: ReturnType<typeof fakeCookies>, path: string, body: BodyInit, headers: Record<string, string> = {}) {
  const ctx = context(commerce, jar, { url: `https://shop.test${path}`, method: "POST", body, headers: { origin: "https://shop.test", ...headers } });
  return { ...ctx, locals: ctx.locals, request: ctx.request, url: ctx.url, cookies: ctx.cookies } as never;
}

describe("cart routes", () => {
  it("answers a plain add form with a redirect to the cart, and a script with JSON", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    const form = new FormData();
    form.set("id", "item_hat");
    form.set("quantity", "2");
    const plain = await postAdd(apiContext(commerce, jar, "/cart/add", form));
    expect(plain.status).toBe(303);
    expect(plain.headers.get("location")).toBe("/cart?added=2");
    const script = await postAdd(apiContext(commerce, jar, "/cart/add.js", form));
    expect(script.status).toBe(200);
    expect(await script.json()).toMatchObject({ ok: true, cart: { itemCount: 4 } });
  });

  it("adds to an item already in a full cart instead of refusing a 41st line", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    const ctx = context(commerce, jar);
    for (let index = 0; index < GUEST_CART_MAX_LINES; index += 1) {
      expect((await addToServerCart(ctx, { catalogItemId: `item_${String(index).padStart(2, "0")}`, quantity: 1 })).ok).toBe(true);
    }
    const more = await addToServerCart(ctx, { catalogItemId: "item_07", quantity: 2 });
    expect(more).toMatchObject({ ok: true });
    expect(more.ok && more.cart.lines.length).toBe(GUEST_CART_MAX_LINES);
    expect(more.ok && more.cart.lines.find((line) => line.catalogItemId === "item_07")?.quantity).toBe(3);
    expect(await addToServerCart(ctx, { catalogItemId: "item_new", quantity: 1 })).toMatchObject({ ok: false, error: { code: "CART_FULL" } });
  });

  it("merges a size picked by its options into a full cart, and never writes a cart that would not fit", async () => {
    const commerce = fakeCommerce();
    const ctx = context(commerce, fakeCookies());
    for (let index = 0; index < GUEST_CART_MAX_LINES - 1; index += 1) {
      expect((await addToServerCart(ctx, { catalogItemId: `item_${String(index).padStart(2, "0")}`, quantity: 1 })).ok).toBe(true);
    }
    expect((await addToServerCart(ctx, { catalogItemId: "item_tee_m", quantity: 1 })).ok).toBe(true);
    const sized = await addToServerCart(ctx, { productId: "prod_tee", options: { Size: "M" }, quantity: 1 });
    expect(sized).toMatchObject({ ok: true });
    expect(sized.ok && sized.cart.lines.length).toBe(GUEST_CART_MAX_LINES);
    expect(sized.ok && sized.cart.lines.find((line) => line.catalogItemId === "item_tee_m")?.quantity).toBe(2);

    const other = fakeCommerce();
    const full = context(other, fakeCookies());
    for (let index = 0; index < GUEST_CART_MAX_LINES; index += 1) {
      expect((await addToServerCart(full, { catalogItemId: `item_${String(index).padStart(2, "0")}`, quantity: 1 })).ok).toBe(true);
    }
    const shopperKey = other.calls.at(-1)?.key;
    const shopperWrites = () => other.calls.filter((call) => call.route === "cart" && call.key === shopperKey && "lines" in call.body).length;
    const before = shopperWrites();
    const refused = await addToServerCart(full, { productId: "prod_tee", options: { Size: "M" }, quantity: 1 });
    expect(refused).toMatchObject({ ok: false, error: { code: "CART_FULL" } });
    // Commerce worked out the size in a throwaway cart; the shopper's cart was never written.
    expect(shopperWrites()).toBe(before);
    const after = await readServerCart(full);
    expect(after.ok && after.cart.lines.length).toBe(GUEST_CART_MAX_LINES);
    expect(after.ok && after.cart.lines.some((line) => line.catalogItemId === "item_tee_m")).toBe(false);
    const scratch = [...other.carts.values()].filter((cart) => cart.writes > 0 && cart.lines.length === 0);
    expect(scratch.length).toBe(1);

    const tooMany = await addToServerCart(full, { productId: "prod_tee", options: { Size: "M" }, quantity: GUEST_CART_MAX_QUANTITY });
    expect(tooMany).toMatchObject({ ok: false, error: { code: "CART_FULL" } });
    const gone = await addToServerCart(full, { productId: "prod_tee", options: { Size: "XL" }, quantity: 1 });
    expect(gone).toMatchObject({ ok: false, error: { code: "PRODUCT_UNAVAILABLE" } });
    expect(shopperWrites()).toBe(before);
  });

  it("refuses a size whose merged quantity would pass the limit, without writing the cart", async () => {
    const commerce = fakeCommerce();
    const ctx = context(commerce, fakeCookies());
    expect((await addToServerCart(ctx, { catalogItemId: "item_tee_m", quantity: GUEST_CART_MAX_QUANTITY - 1 })).ok).toBe(true);
    const key = commerce.calls.at(-1)?.key;
    const writes = () => commerce.calls.filter((call) => call.route === "cart" && call.key === key && "lines" in call.body).length;
    const before = writes();
    expect(await addToServerCart(ctx, { productId: "prod_tee", options: { Size: "M" }, quantity: 2 })).toMatchObject({ ok: false, error: { code: "CART_FULL" } });
    expect(writes()).toBe(before);
    const fits = await addToServerCart(ctx, { productId: "prod_tee", options: { Size: "M" }, quantity: 1 });
    expect(fits.ok && fits.cart.lines).toEqual([{ catalogItemId: "item_tee_m", quantity: GUEST_CART_MAX_QUANTITY }]);
  });

  it("never parses a public form longer than the limit, even without a Content-Length", async () => {
    const commerce = fakeCommerce();
    const big = "x".repeat(64 * 1024);
    const stream = () => new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`id=item_hat&quantity=1&pad=${big}`));
      controller.close();
    } });
    const request = new Request("https://shop.test/cart/add", { method: "POST", body: stream(), duplex: "half",
      headers: { "content-type": "application/x-www-form-urlencoded" } } as RequestInit);
    expect(request.headers.get("content-length")).toBeNull();
    expect(await readBoundedForm(request, 8 * 1024)).toBeNull();
    const small = new Request("https://shop.test/cart/add", { method: "POST", body: "id=item_hat&quantity=1",
      headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect((await readBoundedForm(small, 8 * 1024))?.get("id")).toBe("item_hat");
    const json = new Request("https://shop.test/cart/update.js", { method: "POST", body: stream(), duplex: "half",
      headers: { "content-type": "application/json" } } as RequestInit);
    expect(await readBoundedBody(json, 8 * 1024)).toBeNull();
    const response = await postAdd(apiContext(commerce, fakeCookies(), "/cart/add", `id=item_hat&quantity=1&pad=${big}`,
      { "content-type": "application/x-www-form-urlencoded" }));
    expect(response.headers.get("location")).toBe("/cart?cart_error=INVALID_CART");
    expect(commerce.calls).toHaveLength(0);
  });

  it("refuses explicit empty quantities on both add routes without asking Commerce to write", async () => {
    const commerce = fakeCommerce();
    const form = new FormData();
    form.set("id", "item_hat");
    form.set("quantity", "");
    const plain = await postAdd(apiContext(commerce, fakeCookies(), "/cart/add", form));
    expect(plain.status).toBe(303);
    expect(plain.headers.get("location")).toBe("/cart?cart_error=INVALID_CART");
    const enhanced = await postAdd(apiContext(commerce, fakeCookies(), "/cart/add.js", form));
    expect(enhanced.status).toBe(400);
    expect(commerce.calls).toHaveLength(0);
  });

  it("sends a refused plain form to the cart page, which says why", async () => {
    const commerce = fakeCommerce();
    const form = new FormData();
    form.set("id", "item_gone");
    const response = await postAdd(apiContext(commerce, fakeCookies(), "/cart/add", form, { referer: "https://shop.test/products/gone?x=1" }));
    // The product page has no place for the reason; the cart page draws it (and the Referer is never trusted).
    expect(response.headers.get("location")).toBe("/cart?cart_error=PRODUCT_UNAVAILABLE");
    const crossSite = await postAdd(apiContext(commerce, fakeCookies(), "/cart/add", form, { "sec-fetch-site": "cross-site" }));
    expect(crossSite.headers.get("location")).toBe("/cart?cart_error=INVALID_CART");
  });

  it("changes a quantity and lets an agent replace the cart at a version", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    const change = new FormData();
    change.set("id", "item_hat");
    change.set("quantity", "3");
    const changed = await postChange(apiContext(commerce, jar, "/cart/change", change));
    expect(changed.headers.get("location")).toBe("/cart");
    const stale = await postUpdate(apiContext(commerce, jar, "/cart/update.js", JSON.stringify({ version: "v1", lines: [] }), { "content-type": "application/json" }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ ok: false, error: { code: "CONTENTION" }, cart: { version: "v2", itemCount: 3 } });
    const fresh = await postUpdate(apiContext(commerce, jar, "/cart/update.js", JSON.stringify({ version: "v2", lines: [{ id: "item_cap", quantity: 1 }] }), { "content-type": "application/json" }));
    expect(await fresh.json()).toMatchObject({ ok: true, cart: { version: "v3", lines: [{ catalogItemId: "item_cap", quantity: 1 }] } });
  });

  it("refuses a blank, missing or non-number quantity without touching the cart; only an explicit 0 removes", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 2 });
    const saved = structuredClone(commerce.carts.get("cap1")!);
    const callsBefore = commerce.calls.length;
    for (const quantity of ["", "   ", "abc", "1e1", "-1", "2.5", null]) {
      const change = new FormData();
      change.set("id", "item_hat");
      if (quantity !== null) change.set("quantity", quantity);
      const plain = await postChange(apiContext(commerce, jar, "/cart/change", change));
      expect(plain.headers.get("location")).toBe("/cart?cart_error=INVALID_CART");
      const scripted = await postChange(apiContext(commerce, jar, "/cart/change.js", change, { accept: "application/json" }));
      expect(scripted.ok).toBe(false);
    }
    expect(commerce.calls.length).toBe(callsBefore);
    expect(commerce.carts.get("cap1")).toEqual(saved);
    const remove = new FormData();
    remove.set("id", "item_hat");
    remove.set("quantity", "0");
    expect((await postChange(apiContext(commerce, jar, "/cart/change", remove))).headers.get("location")).toBe("/cart");
    expect(commerce.carts.get("cap1")!.lines).toEqual([]);
  });

  it("saves every typed quantity from the cart form in one write, then Check out opens checkout (template-cart-checkout-saves-quantities-20261123)", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_cap", quantity: 2 });
    const writes = () => commerce.calls.filter((call) => call.route === "cart" && "lines" in call.body).length;
    const before = writes();
    const form = new FormData();
    form.set("updates[item_hat]", "3");
    form.set("updates[item_cap]", "0");
    form.set("checkout", "1");
    const sent = await postUpdateForm(apiContext(commerce, jar, "/cart/update", form));
    expect(sent.status).toBe(303);
    expect(sent.headers.get("location")).toBe("/checkout");
    expect(writes()).toBe(before + 1);
    expect(commerce.carts.get("cap1")!.lines).toEqual([{ catalogItemId: "item_hat", quantity: 3 }]);
    expect(jar.jar.get(CART_COUNT_COOKIE)).toBe("3");

    // Unchanged quantities write nothing; Update (no checkout) stays on the cart.
    const same = new FormData();
    same.set("updates[item_hat]", "3");
    expect((await postUpdateForm(apiContext(commerce, jar, "/cart/update", same))).headers.get("location")).toBe("/cart");
    expect(writes()).toBe(before + 1);

    // A refused change stays on the cart with its reason, never opens checkout.
    commerce.carts.get("cap1")!.attempt = { attemptId: "att_open", state: "pending", redirectUrl: "https://checkout.stripe.com/c/pay/cs_test_2" };
    const frozen = new FormData();
    frozen.set("updates[item_hat]", "4");
    frozen.set("checkout", "1");
    expect((await postUpdateForm(apiContext(commerce, jar, "/cart/update", frozen))).headers.get("location")).toBe("/cart?cart_error=CHECKOUT_FROZEN");

    // Another store's post, and a cart with no key, change nothing.
    const crossSite = await postUpdateForm(apiContext(commerce, jar, "/cart/update", same, { "sec-fetch-site": "cross-site" }));
    expect(crossSite.headers.get("location")).toBe("/cart?cart_error=INVALID_CART");
    expect((await postUpdateForm(apiContext(commerce, fakeCookies(), "/cart/update", same))).headers.get("location")).toBe("/cart");
  });

  it("refuses the whole cart form when any quantity is blank, not a number or too large", () => {
    for (const bad of ["", " ", "abc", "-1", "2.5", "1e1", String(GUEST_CART_MAX_QUANTITY + 1)]) {
      const form = new FormData();
      form.set("updates[item_hat]", "2");
      form.set("updates[item_cap]", bad);
      expect(readUpdatesForm(form)).toBeNull();
    }
    const none = new FormData();
    none.set("checkout", "1");
    expect(readUpdatesForm(none)).toBeNull();
    const form = new FormData();
    form.set("updates[item_hat]", " 2 ");
    expect(readUpdatesForm(form)).toEqual({ updates: new Map([["item_hat", 2]]), checkout: false });
  });
});

describe("thank-you page", () => {
  it("shows the paid order and zeroes the count, keeping the key so a reload shows it again", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 2 });
    commerce.carts.get("cap1")!.attempt = { attemptId: "att_1", state: "paid", redirectUrl: null, order: { number: 1001 } };
    const paid = await loadCheckoutReturn(context(commerce, jar, { url: "https://shop.test/checkout/success?session_id=cs_forged" }));
    expect(paid).toMatchObject({ kind: "paid", order: { orderNumber: "1001", totals: [{ label: "Total", amount: "$30.00" }] } });
    expect(jar.jar.get(CART_COUNT_COOKIE)).toBe("0");
    expect(jar.jar.get(CART_COOKIE)).toBe("cap1.secret");
  });

  it.each([
    { label: "at 1 MiB", bytes: 1024 * 1024, malformed: false, kind: "paid" },
    { label: "a byte over 1 MiB", bytes: 1024 * 1024 + 1, malformed: false, kind: "unavailable" },
    { label: "at 1 MiB but invalid", bytes: 1024 * 1024, malformed: true, kind: "unavailable" },
  ])("checks a UTF-8 Commerce receipt $label", async ({ bytes, malformed, kind }) => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    const ctx = context(commerce, jar);
    await addToServerCart(ctx, { catalogItemId: "item_hat", quantity: 2 });
    const order = { number: 1001, fixturePadding: "", ...(malformed ? { orderId: "" } : {}) };
    commerce.carts.get("cap1")!.attempt = { attemptId: "att_1", state: "paid", redirectUrl: null, order };
    const wire = () => commerce.dispatch(COMMERCE_REGISTRY_RUNTIME_ID, "POST", "checkout/guest/cart", new Request(ctx.url, {
      method: "POST",
      headers: { "sec-fetch-site": "same-origin", [GUEST_CHECKOUT_CAPABILITY_HEADER]: "cap1.secret" },
      body: "{}",
    }));
    const spare = bytes - Buffer.byteLength(JSON.stringify(await wire()), "utf8");
    order.fixturePadding = "山".repeat(Math.floor(spare / 3)) + "x".repeat(spare % 3);
    const text = JSON.stringify(await wire());
    expect(Buffer.byteLength(text, "utf8")).toBe(bytes);
    expect(text.length).toBeLessThan(1024 * 1024);

    const result = await loadCheckoutReturn(ctx);
    expect(result.kind).toBe(kind);
    if (kind === "paid") expect(result).toMatchObject({ order: { orderNumber: "1001", totals: [{ label: "Total", amount: "$30.00" }] } });
    expect(jar.jar.get(CART_COOKIE)).toBe("cap1.secret");
    expect(jar.jar.get(CART_COUNT_COOKIE)).toBe(kind === "paid" ? "0" : "2");
  });

  it("keeps the paid receipt when Commerce has no lookup number", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 2 });
    const cart = commerce.carts.get("cap1")!;
    for (const number of [undefined, null, "1001", 0, -1, 1.5, 1e15]) {
      cart.attempt = { attemptId: "att_1", state: "paid", redirectUrl: null, order: { number } };
      expect(await loadCheckoutReturn(context(commerce, jar))).toMatchObject({
        kind: "paid", order: { orderNumber: null, totals: [{ label: "Total", amount: "$30.00" }] },
      });
    }
  });

  it("shows where Commerce has the order now: Processing, or Completed with carrier and tracking, never delivered", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 2 });
    const cart = commerce.carts.get("cap1")!;
    const read = async () => {
      const result = await loadCheckoutReturn(context(commerce, jar, { url: "https://shop.test/checkout/success" }));
      return result.kind === "paid" ? result.order.fulfillment : "not paid";
    };
    cart.attempt = { attemptId: "att_1", state: "paid", redirectUrl: null };
    expect(await read()).toBeNull();
    cart.attempt.order = { status: "processing", completed: null };
    expect(await read()).toEqual({ status: "Processing", carrier: null, tracking: null });
    cart.attempt.order = { status: "completed", completed: { at: "2026-11-15T12:00:00.000Z", carrier: "USPS", tracking: "9400 1000" } };
    expect(await read()).toEqual({ status: "Completed", carrier: "USPS", tracking: "9400 1000" });
    cart.attempt.order = { status: "completed", completed: { at: "2026-11-15T12:00:00.000Z" } };
    expect(await read()).toEqual({ status: "Completed", carrier: null, tracking: null });
    // Anything else Commerce might say is no status at all.
    cart.attempt.order = { status: "delivered", completed: { at: "x", tracking: "1" } };
    expect(await read()).toBeNull();
  });

  it("reloads while the payment is confirming, then stops after the last check", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    commerce.carts.get("cap1")!.attempt = { attemptId: "att_1", state: "pending", redirectUrl: "https://checkout.stripe.com/c/pay/x" };
    expect(await loadCheckoutReturn(playgroundContext(commerce, jar, { url: "https://shop.test/checkout/success" })))
      .toEqual({ kind: "confirming", refreshUrl: "/checkout/success?check=1", refreshSeconds: 3 });
    expect(await loadCheckoutReturn(playgroundContext(commerce, jar, { url: "https://shop.test/checkout/success?check=10" }))).toEqual({ kind: "slow" });
    expect(await loadCheckoutReturn(playgroundContext(commerce, jar, { url: "https://shop.test/checkout/success?check=abc" }))).toEqual({ kind: "slow" });
  });

  it("keeps a recoverable payment on a manual status check until Commerce releases it", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    const cart = commerce.carts.get("cap1")!;
    const url = "https://shop.test/checkout/success?session_id=cs_ignored";
    cart.attempt = { attemptId: "att_1", state: "recoverable-failure", redirectUrl: null };
    expect(await loadCheckoutReturn(playgroundContext(commerce, jar, { url }))).toEqual({ kind: "held" });
    expect(jar.jar.get(CART_COUNT_COOKIE)).toBe("1");
    cart.attempt.state = "released-retry";
    expect(await loadCheckoutReturn(playgroundContext(commerce, jar, { url })))
      .toEqual({ kind: "not-paid", redirect: "/cart?cart_error=NOT_PAID" });
    expect(jar.jar.get(CART_COOKIE)).toBe("cap1.secret");
    expect(cart.lines).toHaveLength(1);
    expect(commerce.calls.some(({ route }) => route === "start")).toBe(false);
  });

  it("sends an unpaid return back to the cart with the items kept, and has no order without the cookie", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    expect(await loadCheckoutReturn(playgroundContext(commerce, jar, { url: "https://shop.test/checkout/success" })))
      .toEqual({ kind: "not-paid", redirect: "/cart?cart_error=NOT_PAID" });
    expect(await loadCheckoutReturn(context(commerce, fakeCookies(), { url: "https://shop.test/checkout/success" }))).toEqual({ kind: "no-cart" });
  });
});

describe("abandoned cart email links (commerce-abandoned-cart-email-20261122)", () => {
  function getContext(commerce: ReturnType<typeof fakeCommerce>, jar: ReturnType<typeof fakeCookies>, path: string, id: string) {
    const ctx = context(commerce, jar, { url: `https://shop.test${path}` });
    return { ...ctx, params: { id } } as never;
  }

  it("opens the email's items in a cart of this browser's own", async () => {
    const commerce = fakeCommerce();
    await addToServerCart(context(commerce, fakeCookies()), { catalogItemId: "item_hat", quantity: 2 });
    const jar = fakeCookies({ [CART_COOKIE]: "other.secret" });
    const picked = await getPickUp(getContext(commerce, jar, "/cart/c/cap1?key=secret", "cap1"));
    expect(picked.status).toBe(303);
    expect(picked.headers.get("location")).toBe("/cart");
    // The email keeps its key; this browser gets one of its own.
    expect(jar.jar.get(CART_COOKIE)).toBe("cap2.secret");
    expect(jar.set.filter((cookie) => cookie.value.includes("cap1"))).toEqual([]);
    expect(jar.set.find((cookie) => cookie.name === CART_COOKIE)?.options).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });
    expect(jar.jar.get(CART_COUNT_COOKIE)).toBe("2");
    expect(commerce.carts.get("cap2")!.lines).toEqual([{ catalogItemId: "item_hat", quantity: 2 }]);
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_cap", quantity: 1 });
    expect(commerce.carts.get("cap1")!.lines).toEqual([{ catalogItemId: "item_hat", quantity: 2 }]);
  });

  it("keeps what this browser has when the link is opened again, until the linked cart changes", async () => {
    const commerce = fakeCommerce();
    const other = fakeCookies(), jar = fakeCookies();
    await addToServerCart(context(commerce, other), { catalogItemId: "item_hat", quantity: 1 });
    const open = async () => {
      expect((await getPickUp(getContext(commerce, jar, "/cart/c/cap1?key=secret", "cap1"))).headers.get("location")).toBe("/cart");
      return jar.jar.get(CART_COOKIE);
    };
    expect(await open()).toBe("cap2.secret");
    expect(jar.set.find((cookie) => cookie.name === CART_LINK_COOKIE)).toEqual({ name: CART_LINK_COOKIE, value: expect.stringMatching(/^[0-9a-f]{64}$/u), options: { path: "/cart/c", sameSite: "lax", secure: true, httpOnly: true, maxAge: 30 * 86_400 } });
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_cap", quantity: 1 });
    expect(await open()).toBe("cap2.secret");
    expect(commerce.carts.get("cap2")!.lines.map((line) => line.catalogItemId)).toEqual(["item_cap", "item_hat"]);
    // The linked cart's own checkout moves its version, not its items.
    commerce.carts.get("cap1")!.version = "moved";
    expect(await open()).toBe("cap2.secret");
    // Paid: the order stays behind this browser's key, and so does the cart it starts next.
    commerce.carts.get("cap2")!.attempt = { attemptId: "att_1", state: "paid", redirectUrl: null };
    expect(await open()).toBe("cap2.secret");
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_cap", quantity: 1 });
    expect(await open()).toBe("cap3.secret");
    // An agent changes its cart and hands it over again.
    await setServerCartQuantity(context(commerce, other), "item_hat", 3);
    expect(await open()).toBe("cap4.secret");
    expect(commerce.carts.get("cap4")!.lines).toEqual([{ catalogItemId: "item_hat", quantity: 3 }]);
  });

  it("opens the items still for sale and says that others were left out", async () => {
    const commerce = fakeCommerce({ catalog: true });
    commerce.carts.set("mail", { lines: [{ catalogItemId: "item_gone", quantity: 1 }, { catalogItemId: "item_hat", quantity: 2 }], version: "m1", writes: 1 });
    const jar = fakeCookies();
    const answer = await getPickUp(getContext(commerce, jar, "/cart/c/mail?key=secret", "mail"));
    expect(answer.headers.get("location")).toBe("/cart?cart_error=LEFT_OUT");
    expect(jar.jar.get(CART_COOKIE)).toBe("cap1.secret");
    expect(jar.jar.get(CART_COUNT_COOKIE)).toBe("2");
    expect(commerce.carts.get("cap1")!.lines).toEqual([{ catalogItemId: "item_hat", quantity: 2 }]);
    const page = await loadServerCartPage(context(commerce, jar, { url: "https://shop.test/cart?cart_error=LEFT_OUT" }), true);
    expect(page.error).toBe("Items that are sold out or no longer for sale were left out of your cart.");
  });

  it("gives the shopper a fresh checkout when the linked cart is held by a payment", async () => {
    const commerce = fakeCommerce();
    await addToServerCart(context(commerce, fakeCookies()), { catalogItemId: "item_hat", quantity: 1 });
    commerce.carts.get("cap1")!.attempt = { attemptId: "att_1", state: "pending", redirectUrl: "https://checkout.stripe.com/c/pay/cs_test_1" };
    const jar = fakeCookies();
    await getPickUp(getContext(commerce, jar, "/cart/c/cap1?key=secret", "cap1"));
    expect(jar.jar.get(CART_COOKIE)).toBe("cap2.secret");
    expect(commerce.carts.get("cap2")!.lines).toEqual([{ catalogItemId: "item_hat", quantity: 1 }]);
    expect(commerce.carts.get("cap2")!.attempt).toBeUndefined();
  });

  it("leaves a browser alone that already has the linked cart", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    // The email's key is another key of the same cart.
    commerce.carts.set("mail", commerce.carts.get("cap1")!);
    await getPickUp(getContext(commerce, jar, "/cart/c/mail?key=secret", "mail"));
    expect(jar.jar.get(CART_COOKIE)).toBe("cap1.secret");
    expect(commerce.calls.filter((call) => call.route === "prepare")).toHaveLength(1);
  });

  it("keeps the browser's own cart when the link has nothing left to buy or its items can't be saved", async () => {
    for (const [id, catalog, note] of [
      ["empty", true, ""], ["paid", true, ""], ["gone", true, "?cart_error=LEFT_OUT"],
      // Nobody can say what is still for sale.
      ["gone", false, "?cart_error=UNAVAILABLE"],
    ] as const) {
      const commerce = fakeCommerce({ catalog });
      const mine = fakeCookies();
      await addToServerCart(context(commerce, mine), { catalogItemId: "item_cap", quantity: 1 });
      commerce.carts.set("empty", { lines: [], version: "e1", writes: 1 });
      commerce.carts.set("paid", { lines: [{ catalogItemId: "item_hat", quantity: 1 }], version: "p1", writes: 1, attempt: { attemptId: "att_1", state: "paid", redirectUrl: null } });
      commerce.carts.set("gone", { lines: [{ catalogItemId: "item_gone", quantity: 1 }], version: "g1", writes: 1 });
      const answer = await getPickUp(getContext(commerce, mine, `/cart/c/${id}?key=secret`, id));
      expect(answer.headers.get("location"), id).toBe(`/cart${note}`);
      expect(mine.jar.get(CART_COOKIE), id).toBe("cap1.secret");
      expect(mine.jar.get(CART_COUNT_COOKIE), id).toBe("1");
      expect(mine.jar.has(CART_LINK_COOKIE), id).toBe(false);
    }
  });

  it("never replaces a cart whose payment is open, so the shopper comes back to its order", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_cap", quantity: 1 });
    commerce.carts.set("mail", { lines: [{ catalogItemId: "item_hat", quantity: 1 }], version: "m1", writes: 1 });
    const open = async () => (await getPickUp(getContext(commerce, jar, "/cart/c/mail?key=secret", "mail"))).headers.get("location");
    const attempt = commerce.carts.get("cap1")!.attempt = { attemptId: "att_1", state: "pending", redirectUrl: "https://checkout.stripe.com/c/pay/cs_test_1" } as Attempt;
    expect(await open()).toBe("/cart?cart_error=CHECKOUT_FROZEN");
    expect(jar.jar.get(CART_COOKIE)).toBe("cap1.secret");
    // Over without a charge, it holds nothing any more.
    attempt.state = "released-retry";
    expect(await open()).toBe("/cart");
    expect(jar.jar.get(CART_COOKIE)).toBe("cap2.secret");
  });

  it("does not replace a cart of this browser's that Commerce can't read just now", async () => {
    const commerce = fakeCommerce();
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_cap", quantity: 1 });
    commerce.carts.set("mail", { lines: [{ catalogItemId: "item_hat", quantity: 1 }], version: "m1", writes: 1 });
    const { dispatch } = commerce;
    commerce.dispatch = async (...call) => call[3].headers.get(GUEST_CHECKOUT_CAPABILITY_HEADER) === "cap1.secret"
      ? { success: false, error: { code: "UNAVAILABLE", message: "down" } } : dispatch(...call);
    const answer = await getPickUp(getContext(commerce, jar, "/cart/c/mail?key=secret", "mail"));
    expect(answer.headers.get("location")).toBe("/cart?cart_error=UNAVAILABLE");
    expect(jar.jar.get(CART_COOKIE)).toBe("cap1.secret");
  });

  it("opens the cart page and keeps the browser's own cart when Commerce refuses the link", async () => {
    const commerce = fakeCommerce();
    for (const [path, id] of [["/cart/c/cap9?key=secret", "cap9"], ["/cart/c/cap1?key=bad%20key", "cap1"], ["/cart/c/cap1", "cap1"]]) {
      const jar = fakeCookies({ [CART_COOKIE]: "mine.secret" });
      const answer = await getPickUp(getContext(commerce, jar, path, id));
      expect(answer.headers.get("location")).toBe("/cart");
      expect(jar.jar.get(CART_COOKIE)).toBe("mine.secret");
    }
  });

  it("stops cart reminder emails only when the shopper confirms from this store, for the link they opened", async () => {
    const commerce = fakeCommerce();
    await addToServerCart(context(commerce, fakeCookies()), { catalogItemId: "item_hat", quantity: 1 });
    commerce.carts.set("cap2", { lines: [{ catalogItemId: "item_hat", quantity: 1 }], version: "b1", writes: 1 });
    const jar = fakeCookies({ [CART_COOKIE]: "mine.secret" });
    const open = (id: string) => getPickUp(getContext(commerce, jar, `/cart/c/${id}?key=secret&stop=1`, id));
    const confirm = (cart: string | null) => { const form = new FormData(); if (cart !== null) form.set("cart", cart); return form; };
    const stops = () => commerce.calls.filter((call) => "stop" in call.body).length;
    expect((await open("cap1")).headers.get("location")).toBe("/cart?stop=cap1");
    // The link's key waits in a cookie of its own, and this browser's cart stays as it is.
    expect(jar.set).toEqual([{ name: CART_STOP_COOKIE, value: "cap1.secret", options: { path: "/cart", sameSite: "lax", secure: true, httpOnly: true, maxAge: 3600 } }]);
    const cross = await postStop(apiContext(commerce, jar, "/cart/stop", confirm("cap1"), { origin: "https://evil.test" }));
    expect(cross.headers.get("location")).toBe("/cart?cart_error=INVALID_CART");
    for (const cart of ["cap2", null, "cap1.secret"]) {
      const changed = await postStop(apiContext(commerce, jar, "/cart/stop", confirm(cart)));
      expect(changed.headers.get("location")).toBe("/cart?cart_error=STOP_LINK");
    }
    // Another email's stop link was opened after this one asked: the first question stops nothing.
    await open("cap2");
    expect((await postStop(apiContext(commerce, jar, "/cart/stop", confirm("cap1")))).headers.get("location")).toBe("/cart?cart_error=STOP_LINK");
    expect(stops()).toBe(0);
    await open("cap1");
    // Pressed twice, it says the same twice.
    for (let press = 0; press < 2; press += 1) {
      const stopped = await postStop(apiContext(commerce, jar, "/cart/stop", confirm("cap1")));
      expect(stopped.headers.get("location")).toBe("/cart?stopped=1");
      expect(commerce.calls.at(-1)).toEqual({ route: "cart", body: { stop: true }, key: "cap1.secret" });
    }
    expect(jar.jar.get(CART_COOKIE)).toBe("mine.secret");
    // A key Commerce refuses (unknown or revoked) asks nothing and stops nothing.
    expect((await open("cap9")).headers.get("location")).toBe("/cart");
    const refused = await postStop(apiContext(commerce, fakeCookies({ [CART_STOP_COOKIE]: "cap9.secret" }), "/cart/stop", confirm("cap9")));
    expect(refused.headers.get("location")).toBe("/cart?cart_error=STOP_EXPIRED");
  });
});

describe("playground receipt lifetime and cart rotation", () => {
  const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const ulidAt = (ms: number, suffix = "0000000000000000"): string => {
    let value = ms;
    let time = "";
    for (let i = 0; i < 10; i += 1) {
      time = ULID_ALPHABET[value % 32] + time;
      value = Math.floor(value / 32);
    }
    return `${time}${suffix}`;
  };

  function createMemoryBindingStore(): PlaygroundCheckoutBindingStore {
    let seq = 0;
    const entries = new Map<string, { value: PlaygroundCheckoutBindingRecord; revision: string }>();
    const locks = new Map<string, { sessionId: string; leaseId: string; committed: boolean }>();
    const nextRev = () => `rev-${++seq}`;
    return {
      get: async (id) => entries.get(id)?.value ?? null,
      put: async (id, value) => { entries.set(id, { value, revision: nextRev() }); },
      reserve: async (id, sessionId) => {
        const existing = locks.get(id);
        if (existing) {
          if (existing.sessionId !== sessionId || !existing.committed) return null;
          return {
            release: async () => {},
            verify: async () => locks.get(id)?.sessionId === sessionId,
            commitOwnership: async () => { existing.committed = true; },
          };
        }
        const leaseId = crypto.randomUUID();
        const record = { sessionId, leaseId, committed: false };
        locks.set(id, record);
        return {
          release: async () => {
            const current = locks.get(id);
            if (current && !current.committed && current.leaseId === leaseId) locks.delete(id);
          },
          verify: async () => {
            const current = locks.get(id);
            return Boolean(current && current.sessionId === sessionId && (current.committed || current.leaseId === leaseId));
          },
          commitOwnership: async () => { record.committed = true; },
        };
      },
      getVersioned: async (id) => {
        const entry = entries.get(id);
        return entry ? { value: entry.value, revision: entry.revision } : null;
      },
      compareAndSet: async (id, expectedRevision, value) => {
        const current = entries.get(id);
        if (expectedRevision === null) {
          if (current) return { applied: false };
        } else if (!current || current.revision !== expectedRevision) {
          return { applied: false };
        }
        const revision = nextRev();
        entries.set(id, { value, revision });
        return { applied: true, revision };
      },
      compareAndDelete: async (id, expectedRevision) => {
        const current = entries.get(id);
        if (!current || current.revision !== expectedRevision) return false;
        entries.delete(id);
        return true;
      },
    };
  }

  function playgroundContext(
    commerce: ReturnType<typeof fakeCommerce>,
    jar: ReturnType<typeof fakeCookies>,
    bindings: PlaygroundCheckoutBindingStore,
    env: Record<string, unknown> = {},
    init: RequestInit & { url?: string } = {},
  ): ServerCartContext & { jar: ReturnType<typeof fakeCookies> } {
    const base = context(commerce, jar, {
      ...init,
      url: init.url ?? "https://playground.dinkuskit.com/cart",
    });
    const locals = base.locals as unknown as Record<string, unknown>;
    locals.__playgroundDb = {};
    locals.__playgroundEnv = env;
    providePlaygroundStore(locals);
    publishPlaygroundCheckoutBindings(locals, bindings);
    return base;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps paid receipts readable at minute 35, rotates paid carts at minutes 6 and 35, and recovers from expired bindings at minute 61", async () => {
    const sessionStart = 1_800_000_000_000;
    const visitorA = ulidAt(sessionStart, "AAAAAAAAAAAAAAAA");
    const visitorB = ulidAt(sessionStart, "BBBBBBBBBBBBBBBB");
    let now = sessionStart + 2 * 60_000; // minute 2
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const bindings = createMemoryBindingStore();
    const paymentsEnv = {
      DINKUS_CHECKOUT_ENABLED: "1",
      PAYMENTS_URL: "https://payments.dinkuskit.com",
      PAYMENTS_STORE_KEY: `dk_store_${"k".repeat(43)}`,
      PAYMENTS_STRIPE_ACCOUNT_ID: "acct_TEST1",
      EMDASH_SITE_URL: "https://playground.dinkuskit.com",
    };
    const scopedPayments = playgroundPaymentsFetch(paymentsEnv, {
      fetchImpl: (async (_url: string, init: RequestInit) => Response.json({
        outcome: "open",
        attemptId: (JSON.parse(init.body as string) as { attemptId?: string }).attemptId,
        session: { sessionId: "cs_test_pg", expiresAt: Math.floor((now + 31 * 60_000) / 1000) },
      })) as never,
    });
    const bindAttempt = async (attemptId: string, sessionId: string) => {
      const response = await withCheckoutVisitor("203.0.113.7", sessionId, () =>
        scopedPayments("https://payments.dinkuskit.com/v1/checkout/session", {
          method: "POST",
          body: JSON.stringify({ attemptId }),
        }), bindings);
      expect(response.status).toBe(200);
    };

    const commerce = fakeCommerce();
    const jarA = fakeCookies({ [PLAYGROUND_COOKIE_NAME]: visitorA });

    // Order #1 at minute 2: paid, receipt visible, then next Add to cart at minute 6 rotates cleanly.
    expect((await addToServerCart(playgroundContext(commerce, jarA, bindings, paymentsEnv), { catalogItemId: "item_hat", quantity: 1 })).ok).toBe(true);
    await bindAttempt("att_cap1", visitorA);
    commerce.carts.get("cap1")!.attempt = { attemptId: "att_cap1", state: "paid", redirectUrl: null, order: { number: 1001 } };
    expect(await loadCheckoutReturn(playgroundContext(commerce, jarA, bindings, paymentsEnv, { url: "https://playground.dinkuskit.com/checkout/success" })))
      .toMatchObject({ kind: "paid", order: { orderNumber: "1001" } });

    now = sessionStart + 6 * 60_000; // minute 6
    expect((await addToServerCart(playgroundContext(commerce, jarA, bindings, paymentsEnv), { catalogItemId: "item_cap", quantity: 1 })).ok).toBe(true);
    expect(jarA.jar.get(CART_COOKIE)).toBe("cap2.secret");

    // Order #2 paid at minute 6; at minute 35 (past Stripe's 31-min expiry, inside 60-min session),
    // Visitor A still views the paid receipt cleanly, Visitor B is denied, and next Add to cart rotates cleanly.
    await bindAttempt("att_cap2", visitorA);
    commerce.carts.get("cap2")!.attempt = { attemptId: "att_cap2", state: "paid", redirectUrl: null, order: { number: 1002 } };

    now = sessionStart + 35 * 60_000; // minute 35
    expect(await loadCheckoutReturn(playgroundContext(commerce, jarA, bindings, paymentsEnv, { url: "https://playground.dinkuskit.com/checkout/success" })))
      .toMatchObject({ kind: "paid", order: { orderNumber: "1002" } });
    const jarB = fakeCookies({ [PLAYGROUND_COOKIE_NAME]: visitorB, [CART_COOKIE]: "cap2.secret" });
    expect(await loadCheckoutReturn(playgroundContext(commerce, jarB, bindings, paymentsEnv, { url: "https://playground.dinkuskit.com/checkout/success" })))
      .toEqual({ kind: "unavailable" });

    expect((await addToServerCart(playgroundContext(commerce, jarA, bindings, paymentsEnv), { catalogItemId: "item_hat", quantity: 2 })).ok).toBe(true);
    expect(jarA.jar.get(CART_COOKIE)).toBe("cap3.secret");
    expect(jarA.jar.get(CART_COUNT_COOKIE)).toBe("2");

    // Minute 61 (past 60-min Playground TTL): Order #2's binding has expired fail-closed,
    // and Add to cart with that stale cart cookie rotates cleanly to a fresh cart instead of locking out.
    now = sessionStart + 61 * 60_000;
    const staleJar = fakeCookies({ [PLAYGROUND_COOKIE_NAME]: visitorA, [CART_COOKIE]: "cap2.secret" });
    expect(await loadCheckoutReturn(playgroundContext(commerce, staleJar, bindings, paymentsEnv, { url: "https://playground.dinkuskit.com/checkout/success" })))
      .toEqual({ kind: "unavailable" });
    const recovered = await addToServerCart(playgroundContext(commerce, staleJar, bindings, paymentsEnv), { catalogItemId: "item_cap", quantity: 1 });
    expect(recovered).toMatchObject({ ok: true, cart: { lines: [{ catalogItemId: "item_cap", quantity: 1 }], itemCount: 1 } });
    expect(staleJar.jar.get(CART_COOKIE)).toBe("cap4.secret");
    expect(staleJar.jar.get(CART_COUNT_COOKIE)).toBe("1");
  });

  it("rotates a stale expired-binding cart in Playground without masking active unpaid checkouts or Commerce outages", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const bindings = createMemoryBindingStore();
    await bindings.put("att_expired", {
      recordKind: "playground-checkout-binding",
      attemptId: "att_expired",
      sessionId: "visitor-a",
      expiresAt: now - 1_000,
    });

    // 1. Expired binding on a paid Playground cart rotates cleanly on addToServerCart.
    const commerce = fakeCommerce();
    const jar = fakeCookies({ [PLAYGROUND_COOKIE_NAME]: "visitor-a" });
    await addToServerCart(playgroundContext(commerce, jar, bindings), { catalogItemId: "item_hat", quantity: 1 });
    commerce.carts.get("cap1")!.attempt = { attemptId: "att_expired", state: "paid", redirectUrl: null };
    expect(await readServerCart(playgroundContext(commerce, jar, bindings)))
      .toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    const added = await addToServerCart(playgroundContext(commerce, jar, bindings), { catalogItemId: "item_cap", quantity: 1 });
    expect(added).toMatchObject({ ok: true, cart: { lines: [{ catalogItemId: "item_cap", quantity: 1 }], itemCount: 1 } });
    expect(jar.jar.get(CART_COOKIE)).toBe("cap2.secret");

    // 2. Active unpaid checkout in Playground stays held (CHECKOUT_FROZEN) and does not rotate.
    commerce.carts.get("cap2")!.attempt = {
      attemptId: "att_open",
      state: "pending",
      redirectUrl: "https://checkout.stripe.com/c/pay/cs_open",
    };
    const held = await addToServerCart(playgroundContext(commerce, jar, bindings), { catalogItemId: "item_hat", quantity: 1 });
    expect(held).toMatchObject({ ok: false, error: { code: "CHECKOUT_FROZEN" } });
    expect(jar.jar.get(CART_COOKIE)).toBe("cap2.secret");

    // 3. Genuine Commerce outage in Playground fails closed without rotating the cart cookie or calling prepare.
    const outageCommerce = fakeCommerce();
    const outageDispatch = outageCommerce.dispatch;
    let failReads = false;
    outageCommerce.dispatch = async (pluginId, method, path, req) => {
      if (failReads && path === "checkout/guest/cart") {
        return { success: true, data: { ok: false, error: { code: "UNAVAILABLE", message: "Commerce down" } } };
      }
      return outageDispatch(pluginId, method, path, req);
    };
    const outageJar = fakeCookies({ [PLAYGROUND_COOKIE_NAME]: "visitor-a" });
    await addToServerCart(playgroundContext(outageCommerce, outageJar, bindings), { catalogItemId: "item_hat", quantity: 1 });
    expect(outageJar.jar.get(CART_COOKIE)).toBe("cap1.secret");
    const prepareBefore = outageCommerce.calls.filter((call) => call.route === "prepare").length;
    failReads = true;
    const outageResult = await addToServerCart(playgroundContext(outageCommerce, outageJar, bindings), { catalogItemId: "item_cap", quantity: 1 });
    expect(outageResult).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(outageJar.jar.get(CART_COOKIE)).toBe("cap1.secret");
    expect(outageCommerce.calls.filter((call) => call.route === "prepare").length).toBe(prepareBefore);

    // 4. Non-playground outage also fails closed without rotating the cart cookie.
    const prodJar = fakeCookies({ [CART_COOKIE]: "cap1.secret" });
    const prodOutage = await addToServerCart(context(outageCommerce, prodJar), { catalogItemId: "item_cap", quantity: 1 });
    expect(prodOutage).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(prodJar.jar.get(CART_COOKIE)).toBe("cap1.secret");
  });
});
