import { afterEach, describe, expect, it, vi } from "vitest";

import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  DEFAULT_CONTACT_REQUIREMENTS,
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
  SUPPORTED_GUEST_CHECKOUT_ROUTES,
  parseContactRequirements,
  parseGuestCheckoutWireResult,
  type GuestCheckoutPhoneMode,
} from "../../starter/src/features/guest-cart/index.js";
import {
  CHECKOUT_READINESS_SCHEMA,
  GUEST_CHECKOUT_READINESS_ROUTE,
  acquireGuestCheckoutAdmission,
} from "../../starter/src/features/guest-cart/checkout-admission.js";
import {
  CONTACT_REQ_TTL_MS,
  addToServerCart,
  checkoutStartError,
  readContactForm,
  readContactRequirements,
  resetContactRequirementsCacheForTest,
  resolveCheckoutPhoneField,
  startDemoCheckout,
  type ServerCartContext,
} from "../../starter/src/features/guest-cart/server-cart.js";
import { providePlaygroundStore } from "../../apps/playground/src/features/playground/store-services.js";

type Line = { catalogItemId: string; quantity: number };
type Attempt = { attemptId: string; redirectUrl: string | null };

interface FakeCommerceOptions {
  prepareContactRequirements?: Record<string, unknown> | null;
  readinessContactRequirements?: Record<string, unknown> | null;
  readinessExposed?: boolean;
  readinessStatus?: "supported" | "unavailable";
  failPrepare?: boolean;
  enforcePhoneAtStart?: boolean;
}

function fakeCommerce(initial: FakeCommerceOptions = {}) {
  const state: FakeCommerceOptions = {
    prepareContactRequirements: null,
    readinessContactRequirements: null,
    readinessExposed: true,
    readinessStatus: "supported",
    failPrepare: false,
    enforcePhoneAtStart: false,
    ...initial,
  };
  const carts = new Map<string, { lines: Line[]; version: string | null; writes: number; attempt?: Attempt }>();
  const calls: { method: string; route: string; body: Record<string, unknown> | null; key: string | null }[] = [];
  let next = 0;

  const projection = (attempt?: Attempt) => ({
    schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
    state: "pending" as const,
    attemptId: attempt?.attemptId ?? null,
    redirectUrl: attempt?.redirectUrl ?? null,
    retryAfter: null,
    lines: [],
    order: null,
  });

  const ok = (id: string, extra: Record<string, unknown> = {}) => {
    const cart = carts.get(id)!;
    return {
      success: true,
      data: {
        ok: true,
        capabilityId: id,
        checkout: projection(cart.attempt),
        cart: { lines: cart.lines, version: cart.version, expiresAt: 1_900_000_000 },
        ...extra,
      },
    };
  };

  const refuse = (code: string, message?: string) => ({
    success: true,
    data: { ok: false, error: { code, message: message ?? code } },
  });

  const dispatch = async (pluginId: string, method: string, path: string, request: Request) => {
    expect(pluginId).toBe(COMMERCE_REGISTRY_RUNTIME_ID);
    if (path === GUEST_CHECKOUT_READINESS_ROUTE) {
      calls.push({ method, route: "readiness", body: null, key: null });
      if (!state.readinessExposed || method !== "GET") {
        return { success: false, error: { code: "NOT_FOUND", message: "not found" } };
      }
      const data: Record<string, unknown> =
        state.readinessStatus === "supported"
          ? { schema: CHECKOUT_READINESS_SCHEMA, status: "supported", mode: "test" }
          : { schema: CHECKOUT_READINESS_SCHEMA, status: "unavailable" };
      if (state.readinessContactRequirements) {
        data.contactRequirements = state.readinessContactRequirements;
      }
      return { success: true, data };
    }
    if (!path.startsWith("checkout/guest/")) {
      return { success: false, error: { code: "NOT_FOUND", message: "not found" } };
    }
    expect(method).toBe("POST");
    expect(request.headers.get("sec-fetch-site")).toBe("same-origin");
    const route = path.replace("checkout/guest/", "");
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    const presented = request.headers.get(GUEST_CHECKOUT_CAPABILITY_HEADER);
    calls.push({ method, route, body, key: presented });

    if (route === "prepare") {
      if (state.failPrepare) return refuse("UNAVAILABLE", "Temporary failure");
      const id = `cap${++next}`;
      carts.set(id, { lines: [], version: null, writes: 0 });
      const extra: Record<string, unknown> = {
        capability: {
          capabilityId: id,
          capability: `${id}.secret`,
          retention: "json-body",
          header: GUEST_CHECKOUT_CAPABILITY_HEADER,
        },
      };
      if (state.prepareContactRequirements) {
        extra.contactRequirements = state.prepareContactRequirements;
      }
      return ok(id, extra);
    }

    const id = presented?.split(".")[0] ?? "";
    const cart = carts.get(id);
    if (!cart || presented !== `${id}.secret`) return refuse("CAPABILITY_DENIED");

    if (route === "cart") {
      if (!("lines" in body)) return ok(id);
      if (cart.attempt) return refuse("CHECKOUT_FROZEN");
      if (body.version !== cart.version) return refuse("CONTENTION");
      const lines = body.lines as Line[];
      cart.lines = lines.map((line) => ({ catalogItemId: line.catalogItemId, quantity: line.quantity }));
      cart.version = `v${++cart.writes}`;
      return ok(id);
    }

    if (route === "start") {
      if (!cart.lines.length) return refuse("INVALID_CART");
      const contact = body.contact as Record<string, unknown> | undefined;
      if (state.enforcePhoneAtStart && !(contact && typeof contact.phone === "string" && contact.phone.length > 0)) {
        return refuse("INVALID_CART", "A phone number is required for checkout.");
      }
      cart.attempt = { attemptId: `att_${id}`, redirectUrl: "https://checkout.stripe.com/c/pay/cs_test_1" };
      return ok(id);
    }

    return refuse("UNAVAILABLE");
  };

  return { state, carts, calls, dispatch };
}

function fakeCookies(initial: Record<string, string> = {}) {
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

function createContext(
  commerce: ReturnType<typeof fakeCommerce>,
  jar = fakeCookies(),
  options: { url?: string; playground?: boolean } = {},
): ServerCartContext {
  const url = new URL(options.url ?? "https://shop.test/checkout");
  const ctx: ServerCartContext = {
    locals: {
      ...(options.playground ? { __playgroundDb: {} } : {}),
      emdash: {
        handlePublicPluginApiRoute: commerce.dispatch,
        getRuntimePluginSettingsSchema: () => ({}),
        getPluginRouteMeta: (_id: string, path: string) => {
          if (path === GUEST_CHECKOUT_READINESS_ROUTE) {
            return commerce.state.readinessExposed ? { public: true, methods: ["GET"] } : null;
          }
          return SUPPORTED_GUEST_CHECKOUT_ROUTES.includes(path as never)
            ? { public: true, methods: ["POST"] }
            : null;
        },
      },
    } as unknown as App.Locals,
    request: new Request(url),
    url,
    cookies: jar.cookies as never,
  };
  if (options.playground) providePlaygroundStore(ctx.locals);
  return ctx;
}

function billingForm(overrides: Record<string, string | null> = {}): FormData {
  const form = new FormData();
  const base: Record<string, string> = {
    email: "a@example.test",
    "billing[name]": "Bill",
    "billing[line1]": "9 Way",
    "billing[city]": "Billtown",
    "billing[postalCode]": "00009",
    "billing[country]": "US",
  };
  for (const [key, value] of Object.entries({ ...base, ...overrides })) {
    if (value !== null) form.set(key, value);
  }
  return form;
}

function wireBody(contactRequirements?: unknown) {
  return {
    success: true,
    data: {
      ok: true,
      capabilityId: "cap1",
      ...(contactRequirements !== undefined ? { contactRequirements } : {}),
      checkout: {
        schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
        state: "pending",
        attemptId: null,
        redirectUrl: null,
        retryAfter: null,
        order: null,
      },
    },
  };
}

afterEach(() => {
  resetContactRequirementsCacheForTest();
  vi.useRealTimers();
});

describe("parseContactRequirements and parseGuestCheckoutWireResult phone modes", () => {
  it.each([
    { raw: { phone: "hidden" }, expected: { phoneMode: "hidden", requirePhoneNumber: false } },
    { raw: { phone: "optional" }, expected: { phoneMode: "optional", requirePhoneNumber: false } },
    { raw: { phone: "required" }, expected: { phoneMode: "required", requirePhoneNumber: true } },
    { raw: { phone: "optional", requirePhoneNumber: false }, expected: { phoneMode: "optional", requirePhoneNumber: false } },
    { raw: { phone: "optional", requirePhoneNumber: true }, expected: { phoneMode: "optional", requirePhoneNumber: false } },
    { raw: { phone: "required", requirePhoneNumber: false }, expected: { phoneMode: "required", requirePhoneNumber: true } },
    { raw: { phone: "hidden", requirePhoneNumber: true }, expected: { phoneMode: "hidden", requirePhoneNumber: false } },
    { raw: { requirePhoneNumber: true }, expected: { phoneMode: "required", requirePhoneNumber: true } },
    { raw: { requirePhoneNumber: false }, expected: { phoneMode: "hidden", requirePhoneNumber: false } },
  ])("normalizes $raw to $expected", ({ raw, expected }) => {
    expect(parseContactRequirements(raw)).toEqual(expected);
    const parsed = parseGuestCheckoutWireResult(wireBody(raw));
    expect(parsed?.ok && parsed.contactRequirements).toEqual(expected);
  });

  it("ignores malformed or unknown contactRequirements shapes without failing checkout parsing", () => {
    for (const bad of [{}, { phone: "mandatory" }, { requirePhoneNumber: "yes" }, { phone: "optional", extra: true }, null]) {
      expect(parseContactRequirements(bad)).toBeUndefined();
      const parsed = parseGuestCheckoutWireResult(wireBody(bad));
      expect(parsed?.ok).toBe(true);
      expect(parsed?.ok && parsed.contactRequirements).toBeUndefined();
    }
  });
});

describe("readContactRequirements readiness-first lookup and 60s caching", () => {
  it("uses preloaded readiness contactRequirements with zero extra requests and zero orphan capabilities", async () => {
    const commerce = fakeCommerce({
      readinessContactRequirements: { phone: "optional", requirePhoneNumber: false },
    });
    const ctx = createContext(commerce);

    const admission = await acquireGuestCheckoutAdmission({
      runtime: ctx.locals.emdash as never,
      request: ctx.request,
    });
    expect(admission?.contactRequirements).toEqual({
      phoneMode: "optional",
      requirePhoneNumber: false,
    });

    const requirements = await readContactRequirements(ctx, {
      fromReadiness: admission?.contactRequirements,
      readinessChecked: Boolean(admission),
    });
    expect(requirements).toEqual({ phoneMode: "optional", requirePhoneNumber: false });
    expect(commerce.calls.map((call) => call.route)).toEqual(["readiness"]);
    expect(commerce.carts.size).toBe(0);
  });

  it("queries checkout/guest/readiness before prepare when called standalone, minting zero capabilities", async () => {
    const commerce = fakeCommerce({
      readinessContactRequirements: { phone: "required" },
      prepareContactRequirements: { requirePhoneNumber: false },
    });
    const ctx = createContext(commerce);

    expect(await readContactRequirements(ctx)).toEqual({
      phoneMode: "required",
      requirePhoneNumber: true,
    });
    expect(commerce.calls.map((call) => call.route)).toEqual(["readiness"]);
    expect(commerce.carts.size).toBe(0);
  });

  it("caches prepare fallback for 60s across checkout reads and refreshes after TTL expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));

    const commerce = fakeCommerce({
      readinessContactRequirements: null,
      prepareContactRequirements: { requirePhoneNumber: true },
    });
    const ctx = createContext(commerce);

    expect(await readContactRequirements(ctx, { readinessChecked: true })).toEqual({
      phoneMode: "required",
      requirePhoneNumber: true,
    });
    // Subsequent checkout GET/POST views within 60s reuse cache and mint no extra capabilities.
    expect(await readContactRequirements(ctx, { readinessChecked: true })).toEqual({
      phoneMode: "required",
      requirePhoneNumber: true,
    });
    expect(await readContactRequirements(ctx, { readinessChecked: true })).toEqual({
      phoneMode: "required",
      requirePhoneNumber: true,
    });
    expect(commerce.calls.filter((call) => call.route === "prepare")).toHaveLength(1);
    expect(commerce.calls.filter((call) => call.route === "readiness")).toHaveLength(0);
    expect(commerce.carts.size).toBe(1);

    // After 60 seconds, the cached value expires and re-queries Commerce.
    commerce.state.prepareContactRequirements = { phone: "optional", requirePhoneNumber: false };
    vi.advanceTimersByTime(CONTACT_REQ_TTL_MS);
    expect(await readContactRequirements(ctx, { readinessChecked: true })).toEqual({
      phoneMode: "optional",
      requirePhoneNumber: false,
    });
    expect(commerce.calls.filter((call) => call.route === "prepare")).toHaveLength(2);
  });

  it("populates the cache during newCartKey so checkout needs zero extra prepare calls", async () => {
    const commerce = fakeCommerce({
      readinessContactRequirements: null,
      prepareContactRequirements: { phone: "optional", requirePhoneNumber: false },
    });
    const jar = fakeCookies();

    const added = await addToServerCart(createContext(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    expect(added.ok).toBe(true);
    expect(commerce.calls.filter((call) => call.route === "prepare")).toHaveLength(1);

    const requirements = await readContactRequirements(createContext(commerce, jar), { readinessChecked: true });
    expect(requirements).toEqual({ phoneMode: "optional", requirePhoneNumber: false });
    expect(commerce.calls.filter((call) => call.route === "prepare")).toHaveLength(1);
    expect(commerce.carts.size).toBe(1);
  });

  it("does not cache transient prepare failures and defaults to hidden", async () => {
    const commerce = fakeCommerce({
      readinessContactRequirements: null,
      failPrepare: true,
    });
    const ctx = createContext(commerce);

    expect(await readContactRequirements(ctx, { readinessChecked: true })).toEqual(DEFAULT_CONTACT_REQUIREMENTS);

    commerce.state.failPrepare = false;
    commerce.state.prepareContactRequirements = { phone: "required" };
    expect(await readContactRequirements(ctx, { readinessChecked: true })).toEqual({
      phoneMode: "required",
      requirePhoneNumber: true,
    });
    expect(commerce.calls.filter((call) => call.route === "prepare")).toHaveLength(2);
  });

  it("isolates cached contactRequirements per playground session", async () => {
    const commerceA = fakeCommerce({ prepareContactRequirements: { phone: "required" } });
    const commerceB = fakeCommerce({ prepareContactRequirements: { phone: "optional" } });
    const ctxA = createContext(commerceA, fakeCookies({ emdash_playground: "sess_a" }), { playground: true });
    const ctxB = createContext(commerceB, fakeCookies({ emdash_playground: "sess_b" }), { playground: true });

    expect(await readContactRequirements(ctxA, { readinessChecked: true })).toEqual({
      phoneMode: "required",
      requirePhoneNumber: true,
    });
    expect(await readContactRequirements(ctxB, { readinessChecked: true })).toEqual({
      phoneMode: "optional",
      requirePhoneNumber: false,
    });
  });
});

describe("readContactForm across hidden, optional, and required phone modes", () => {
  it("allows blank phone and forwards a typed phone in optional mode", () => {
    const blank = readContactForm(billingForm(), false, "optional");
    expect(blank.error).toBeNull();
    expect(blank.contact).toEqual({
      email: "a@example.test",
      billing: { name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" },
    });

    const typed = readContactForm(billingForm({ phone: " 555-0142 " }), false, "optional");
    expect(typed.error).toBeNull();
    expect(typed.contact).toMatchObject({ email: "a@example.test", phone: "555-0142" });
    expect(typed.values.phone).toBe("555-0142");
  });

  it("rejects blank phone in required mode and preserves typed phone when another field fails", () => {
    const blank = readContactForm(billingForm(), false, "required");
    expect(blank).toMatchObject({ contact: null, error: { field: "phone" }, values: { phone: "" } });

    const invalidEmail = readContactForm(billingForm({ email: "bad", phone: "555-0199" }), false, "optional");
    expect(invalidEmail).toMatchObject({ contact: null, error: { field: "email" }, values: { phone: "555-0199" } });

    const controlChar = readContactForm(billingForm({ phone: "555\u00000199" }), false, "optional");
    expect(controlChar).toMatchObject({ contact: null, error: { field: "phone" } });
  });
});

describe("resolveCheckoutPhoneField and checkoutStartError view state", () => {
  it.each<{
    label: string;
    input: Parameters<typeof resolveCheckoutPhoneField>[0];
    expected: { mode: GuestCheckoutPhoneMode; visible: boolean; required: boolean };
  }>([
    {
      label: "hidden mode hides input when no error and no value",
      input: { phoneMode: "hidden" },
      expected: { mode: "hidden", visible: false, required: false },
    },
    {
      label: "hidden mode reveals required input on phone refusal fallback",
      input: { phoneMode: "hidden", errorField: "phone" },
      expected: { mode: "hidden", visible: true, required: true },
    },
    {
      label: "hidden mode preserves typed phone value across validation reload",
      input: { phoneMode: "hidden", errorField: "email", phoneValue: "555-0100" },
      expected: { mode: "hidden", visible: true, required: false },
    },
    {
      label: "optional mode shows non-required input",
      input: { phoneMode: "optional" },
      expected: { mode: "optional", visible: true, required: false },
    },
    {
      label: "optional mode stays non-required even when phone has a format error",
      input: { phoneMode: "optional", errorField: "phone", phoneValue: "bad" },
      expected: { mode: "optional", visible: true, required: false },
    },
    {
      label: "required mode shows required input",
      input: { phoneMode: "required" },
      expected: { mode: "required", visible: true, required: true },
    },
    {
      label: "legacy requirePhoneNumber=true maps to required mode",
      input: { requirePhoneNumber: true },
      expected: { mode: "required", visible: true, required: true },
    },
    {
      label: "legacy requirePhoneNumber=false maps to hidden mode",
      input: { requirePhoneNumber: false },
      expected: { mode: "hidden", visible: false, required: false },
    },
  ])("$label", ({ input, expected }) => {
    expect(resolveCheckoutPhoneField(input)).toEqual(expected);
  });

  it("maps Commerce phone refusal to phone field error and retries with typed phone", async () => {
    const commerce = fakeCommerce({
      readinessContactRequirements: null,
      prepareContactRequirements: null,
      enforcePhoneAtStart: true,
    });
    const jar = fakeCookies();
    await addToServerCart(createContext(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });

    const reqs = await readContactRequirements(createContext(commerce, jar));
    expect(reqs).toEqual({ phoneMode: "hidden", requirePhoneNumber: false });

    const firstPost = readContactForm(billingForm(), false, reqs.phoneMode);
    expect(firstPost.error).toBeNull();
    const refused = await startDemoCheckout(createContext(commerce, jar), firstPost.contact!, false, []);
    const mappedError = checkoutStartError((refused as Extract<typeof refused, { ok: false }>).error);
    expect(mappedError).toEqual({ field: "phone", message: "A phone number is required for checkout." });
    expect(resolveCheckoutPhoneField({ phoneMode: reqs.phoneMode, errorField: mappedError.field })).toEqual({
      mode: "hidden",
      visible: true,
      required: true,
    });

    const retryPost = readContactForm(billingForm({ phone: "555-0100" }), false, reqs.phoneMode);
    expect(retryPost.error).toBeNull();
    const started = await startDemoCheckout(createContext(commerce, jar), retryPost.contact!, false, []);
    expect(started.ok).toBe(true);
    expect(commerce.calls.filter((call) => call.route === "start").at(-1)?.body).toEqual({
      contact: {
        email: "a@example.test",
        phone: "555-0100",
        billing: { name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" },
      },
    });
  });

  it("maps non-phone start failures to page-level errors", () => {
    expect(checkoutStartError({ code: "INVALID_CART", message: "The store does not ship to this country." })).toEqual({
      field: null,
      message: "The store does not ship to this country.",
    });
    expect(checkoutStartError({ code: "UNAVAILABLE", message: "Try again later." })).toEqual({
      field: null,
      message: "Try again later.",
    });
  });
});
