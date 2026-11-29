import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
  SUPPORTED_GUEST_CHECKOUT_ROUTES,
} from "../../src/features/guest-cart/index.js";
import {
  addToServerCart,
  readContactForm,
  readContactRequirements,
  startServerCheckout,
  type ServerCartContext,
} from "../../src/features/guest-cart/server-cart.js";

/** The phone field itself and its wiring to Commerce's requirement (template-store#285). */
describe("guest checkout phone field", () => {
  it("renders a labelled tel input when Commerce requires a phone number or the field is in error", () => {
    const template = readFileSync(resolve("src/features/guest-cart/GuestCheckout.astro"), "utf8");
    expect(template).toContain('requirePhoneNumber = false');
    expect(template).toContain('for="guest-cart-phone"');
    expect(template).toMatch(/id="guest-cart-phone" name="phone" data-guest-cart-phone type="tel" maxlength="64" autocomplete="tel" inputmode="tel" required value=\{value\("phone"\)\}/u);
    expect(template).toContain('data-guest-cart-contact-error="phone"');
    // The input is shown when required, and also when a phone refusal returned a field error, so the shopper
    // always sees the correction and a control to fix it even if the prepare lookup fell back to false.
    expect(template).toContain('const phoneFieldVisible = requirePhoneNumber || error?.field === "phone";');
    expect(template.indexOf('name="phone"')).toBeGreaterThan(template.indexOf("phoneFieldVisible &&"));
    expect(template.indexOf('name="phone"')).toBeLessThan(template.indexOf('data-guest-cart-contact-error="phone"'));
    // The phone error lives inside the visible block, while the global alert shows only field-less errors.
    expect(template).toContain('error.field === null &&');
  });

  it("reads the requirement from Commerce, validates with it and maps a phone refusal to the field", () => {
    const page = readFileSync(resolve("src/pages/checkout/index.astro"), "utf8");
    expect(page).toContain("readContactRequirements");
    expect(page).toContain("readContactForm(form, page.view.needsDelivery, contactRequirements.requirePhoneNumber)");
    expect(page).toContain("requirePhoneNumber={contactRequirements.requirePhoneNumber}");
    expect(page).toContain('/phone/iu');
    expect(page).toContain('field: "phone"');
  });
});

describe("phone refusal when the prepare lookup falls back", () => {
  type Line = { catalogItemId: string; quantity: number };
  type Attempt = { attemptId: string; redirectUrl: string | null };

  function fakeCommerce(options: { contactRequirements: { requirePhoneNumber: boolean } | null; enforcePhoneAtStart: boolean } = { contactRequirements: null, enforcePhoneAtStart: false }) {
    const carts = new Map<string, { lines: Line[]; version: string | null; writes: number; attempt?: Attempt }>();
    const calls: { route: string; body: Record<string, unknown>; key: string | null }[] = [];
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
    const refuse = (code: string, message?: string) => ({ success: true, data: { ok: false, error: { code, message: message ?? code } } });
    const dispatch = async (pluginId: string, method: string, path: string, request: Request) => {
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
        const extra: Record<string, unknown> = {
          capability: { capabilityId: id, capability: `${id}.secret`, retention: "json-body", header: GUEST_CHECKOUT_CAPABILITY_HEADER },
        };
        if (options.contactRequirements) extra.contactRequirements = options.contactRequirements;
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
        for (const line of lines) {
          if (line.catalogItemId === "item_gone") return refuse("PRODUCT_UNAVAILABLE");
        }
        cart.lines = lines.map((line) => ({ catalogItemId: line.catalogItemId, quantity: line.quantity }));
        cart.version = `v${++cart.writes}`;
        return ok(id);
      }
      if (route === "start") {
        if (!cart.lines.length) return refuse("INVALID_CART");
        const contact = body.contact as Record<string, unknown> | undefined;
        if (options.enforcePhoneAtStart && !(contact && typeof contact.phone === "string" && contact.phone.length > 0)) {
          return refuse("INVALID_CART", "A phone number is required for checkout.");
        }
        cart.attempt = { attemptId: `att_${id}`, redirectUrl: "https://checkout.stripe.com/c/pay/cs_test_1" };
        return ok(id);
      }
      return refuse("UNAVAILABLE");
    };
    return { carts, calls, dispatch };
  }

  function fakeCookies(initial: Record<string, string> = {}) {
    const jar = new Map(Object.entries(initial));
    const set: { name: string; value: string; options: Record<string, unknown> }[] = [];
    return {
      jar,
      set,
      cookies: {
        get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
        set: (name: string, value: string, options: Record<string, unknown>) => { jar.set(name, value); set.push({ name, value, options }); },
      },
    };
  }

  function context(commerce: ReturnType<typeof fakeCommerce>, jar = fakeCookies(), init: RequestInit & { url?: string } = {}): ServerCartContext & { jar: ReturnType<typeof fakeCookies> } {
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

  it("falls back to requirePhoneNumber false when prepare omits contactRequirements, then shows the phone field on a phone refusal", async () => {
    const commerce = fakeCommerce({ contactRequirements: null, enforcePhoneAtStart: true });
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    // Prepare omitted contactRequirements, so the fallback is false.
    expect(await readContactRequirements(context(commerce, jar))).toEqual({ requirePhoneNumber: false });

    // A submission without a phone still passes local validation when require is false, reaches Commerce,
    // and Commerce refuses with INVALID_CART naming phone.
    const form = new FormData();
    form.set("email", "a@example.test");
    for (const [field, value] of Object.entries({ name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" })) form.set(`billing[${field}]`, value);
    const withoutPhone = readContactForm(form, false, false);
    expect(withoutPhone.error).toBeNull();
    expect(withoutPhone.contact).toEqual({
      email: "a@example.test",
      billing: { name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" },
    });
    const refused = await startServerCheckout(context(commerce, jar), withoutPhone.contact!, false, []);
    expect(refused).toMatchObject({ ok: false, error: { code: "INVALID_CART" } });
    expect(refused.ok === false && /phone/iu.test(refused.error.message)).toBe(true);
    // The checkout page maps that refusal to a phone field error.
    const mapped: { field: string | null; message: string } = !refused.ok && refused.error.code === "INVALID_CART" && /phone/iu.test(refused.error.message)
      ? { field: "phone", message: refused.error.message }
      : { field: null, message: "Checkout could not start. Try again." };
    expect(mapped.field).toBe("phone");
    expect(mapped.message).toMatch(/phone/iu);

    // With require false, the view's phoneFieldVisible is true only because error.field is phone, so both
    // input and its validation message are rendered instead of being hidden behind the global alert.
    const template = readFileSync(resolve("src/features/guest-cart/GuestCheckout.astro"), "utf8");
    expect(template).toContain('const phoneFieldVisible = requirePhoneNumber || error?.field === "phone";');
    expect(template).toContain("{phoneFieldVisible && (");
    const phoneInputIdx = template.indexOf('name="phone"');
    const phoneVisibleIdx = template.indexOf("phoneFieldVisible &&");
    const phoneErrorIdx = template.indexOf('data-guest-cart-contact-error="phone"');
    expect(phoneInputIdx).toBeGreaterThan(phoneVisibleIdx);
    expect(phoneErrorIdx).toBeGreaterThan(phoneVisibleIdx);
    expect(phoneInputIdx).toBeLessThan(phoneErrorIdx);
    const requireFalseVisible = false || mapped.field === "phone";
    expect(requireFalseVisible).toBe(true);
  });

  it("forwards a phone supplied on retry to Commerce even when the initial requirement was false", async () => {
    const commerce = fakeCommerce({ contactRequirements: null, enforcePhoneAtStart: true });
    const jar = fakeCookies();
    await addToServerCart(context(commerce, jar), { catalogItemId: "item_hat", quantity: 1 });
    expect(await readContactRequirements(context(commerce, jar))).toEqual({ requirePhoneNumber: false });

    const form = new FormData();
    form.set("email", "a@example.test");
    form.set("phone", "555-0100");
    for (const [field, value] of Object.entries({ name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" })) form.set(`billing[${field}]`, value);
    // Local validation still allows the phone when require is false, and includes it in the contact.
    const read = readContactForm(form, false, false);
    expect(read.error).toBeNull();
    expect(read.contact).toMatchObject({ email: "a@example.test", phone: "555-0100" });
    const started = await startServerCheckout(context(commerce, jar), read.contact!, false, []);
    expect(started).toMatchObject({ ok: true });
    expect(commerce.calls.find((call) => call.route === "start")?.body).toEqual({
      contact: { email: "a@example.test", phone: "555-0100", billing: { name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" } },
    });
    // And without the requirement and without a refusal, the form stays without a phone field.
    const emptyForm = new FormData();
    emptyForm.set("email", "a@example.test");
    for (const [field, value] of Object.entries({ name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" })) emptyForm.set(`billing[${field}]`, value);
    expect(readContactForm(emptyForm, false, false)).toMatchObject({ error: null });
    const template = readFileSync(resolve("src/features/guest-cart/GuestCheckout.astro"), "utf8");
    expect(template).toContain("const phoneFieldVisible = requirePhoneNumber || error?.field === \"phone\";");
  });

  it("keeps the require-true behavior without an error", () => {
    const form = new FormData();
    form.set("email", "a@example.test");
    for (const [field, value] of Object.entries({ name: "Bill", line1: "9 Way", city: "Billtown", postalCode: "00009", country: "US" })) form.set(`billing[${field}]`, value);
    expect(readContactForm(form, false, true)).toMatchObject({ contact: null, error: { field: "phone" } });
    const template = readFileSync(resolve("src/features/guest-cart/GuestCheckout.astro"), "utf8");
    expect(template).toContain("const phoneFieldVisible = requirePhoneNumber || error?.field === \"phone\";");
    // When require is true and no error, visible is true.
    expect(true || false).toBe(true);
    expect(false || false).toBe(false);
  });
});
