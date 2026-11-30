import type { APIContext } from "astro";
import { describe, expect, it, vi } from "vitest";
import type { CatalogIntegrityProbeRecord } from "@dinkuskit/commerce";

import { readInstalledCommerceCatalog } from "../../src/features/commerce-catalog/installed.js";
import { resolveCommerceImage, type PublicCommerceImage } from "../../src/features/commerce-catalog/media.js";
import { postUpdate } from "../../src/features/guest-cart/cart-routes.js";
import { SUPPORTED_GUEST_CHECKOUT_ROUTES } from "../../src/features/guest-cart/checkout-admission.js";
import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
  type GuestCheckoutProjection,
} from "../../src/features/guest-cart/checkout-protocol.js";
import { confirmedOrderView, formatCheckoutMoneyValue } from "../../src/features/guest-cart/order-view.js";
import { createStorefrontActions } from "../../src/features/guest-cart/webmcp.js";
import { createMemoryCatalogStorage } from "../../src/features/managed-product-availability/memory-catalog-storage.js";
import { playgroundDinkusKitFetch, standInStoreKey } from "../../src/features/playground-plugins/dinkuskit-stand-in.js";

const IMAGE: PublicCommerceImage = {
  id: "img_hat",
  alt: "Hat",
  width: 300,
  height: 300,
  placeholder: false,
};

function encodePart(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

/** A bearer whose header names the playground key but was not signed by it. */
function forgedStandInToken(): string {
  const head = encodePart({ alg: "none", typ: "JWT", kid: "dinkuskit-playground-stand-in" });
  const body = encodePart({ sub: "forged" });
  return `${head}.${body}.e30`;
}

function standInHarness() {
  const network = vi.fn(async () => new Response("network", { status: 599 }));
  const standIn = playgroundDinkusKitFetch(network as unknown as typeof fetch, {
    env: () => ({}),
    origin: () => "https://playground.dinkuskit.com",
  });
  return { network, standIn };
}

function probe(id: string): CatalogIntegrityProbeRecord {
  return {
    recordKind: "integrity-probe",
    itemId: id,
    commandId: `cmd_${id}`,
    kind: "integrity-probe",
    name: id,
    sku: id,
    skuKey: `sku_${id}`,
    state: "internal",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

type StoredLine = { catalogItemId: string; quantity: number };

function mergingCommerce() {
  const carts = new Map<string, { lines: StoredLine[]; version: string | null; writes: number }>();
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
  const dispatch = async (pluginId: string, method: string, path: string, request: Request) => {
    expect(pluginId).toBe(COMMERCE_REGISTRY_RUNTIME_ID);
    expect(method).toBe("POST");
    const route = path.replace("checkout/guest/", "");
    const body = JSON.parse(await request.text()) as { lines?: StoredLine[]; version?: string | null };
    const presented = request.headers.get(GUEST_CHECKOUT_CAPABILITY_HEADER);
    if (route === "prepare") {
      const id = `cap${++next}`;
      carts.set(id, { lines: [], version: null, writes: 0 });
      return {
        success: true,
        data: {
          ok: true,
          capabilityId: id,
          checkout: projection(),
          capability: {
            capabilityId: id,
            capability: `${id}.secret`,
            retention: "json-body",
            header: GUEST_CHECKOUT_CAPABILITY_HEADER,
          },
        },
      };
    }
    const id = presented?.split(".")[0] ?? "";
    const cart = carts.get(id);
    if (!cart || presented !== `${id}.secret`) {
      return { success: true, data: { ok: false, error: { code: "CAPABILITY_DENIED", message: "no" } } };
    }
    if (route === "cart" && body.lines) {
      const merged = new Map<string, number>();
      for (const line of body.lines) merged.set(line.catalogItemId, (merged.get(line.catalogItemId) ?? 0) + line.quantity);
      cart.lines = [...merged].map(([catalogItemId, quantity]) => ({ catalogItemId, quantity }));
      cart.version = `v${++cart.writes}`;
    }
    return {
      success: true,
      data: {
        ok: true,
        capabilityId: id,
        checkout: projection(),
        cart: { lines: cart.lines, version: cart.version, expiresAt: 1_900_000_000 },
      },
    };
  };
  return { carts, dispatch };
}

function updateContext(commerce: ReturnType<typeof mergingCommerce>, body: string): APIContext {
  const url = new URL("https://shop.test/cart/update.js");
  return {
    locals: {
      emdash: {
        handlePublicPluginApiRoute: commerce.dispatch,
        getRuntimePluginSettingsSchema: () => ({}),
        getPluginRouteMeta: (_id: string, path: string) =>
          SUPPORTED_GUEST_CHECKOUT_ROUTES.includes(path as never) ? { public: true, methods: ["POST"] } : null,
      },
    },
    request: new Request(url, {
      method: "POST",
      headers: { origin: "https://shop.test", "content-type": "application/json" },
      body,
    }),
    url,
    cookies: { get: () => undefined, set: () => undefined, delete: () => undefined, has: () => false, merge: () => undefined },
  } as unknown as APIContext;
}

function paidCheckout(couponMinor: string, currency = "USD"): GuestCheckoutProjection {
  return {
    schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
    state: "paid",
    attemptId: "attempt_1",
    redirectUrl: null,
    retryAfter: null,
    order: {
      orderId: "order_1",
      receiptId: "rcpt_1",
      total: { currency: "USD", minor: "1800" },
      lines: [{ id: "mug", quantity: 1, name: "Mug", unitPrice: { currency: "USD", minor: "1800" } }],
    },
    pricing: {
      merchandiseSubtotal: { currency: "USD", minor: "1800" },
      couponDiscount: { currency, minor: couponMinor },
      shipping: { mode: "free", charge: { currency: "USD", minor: "0" } },
    },
  };
}

describe("slice B state-machine guards", () => {
  it("accepts a pass this playground signed and refuses a forged kid", async () => {
    const { network, standIn } = standInHarness();
    const started = await (await standIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocol_version: 2,
        client_id: "dinkus-payments-emdash",
        service: "payments",
      }),
    })).json() as { connection_id: string };
    const approved = await (await standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: "dinkus-payments-emdash",
        connection_id: started.connection_id,
        code_verifier: "verifier",
      }),
    })).json() as { access_token: string; store_key: string };
    expect(approved.store_key).toBe(await standInStoreKey("dinkus-payments-emdash"));
    const ready = await standIn("https://payments.dinkuskit.com/v1/status", {
      headers: { authorization: `Bearer ${approved.access_token}` },
    });
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ state: "ready" });

    network.mockClear();
    const forged = await standIn("https://payments.dinkuskit.com/v1/status", {
      headers: { authorization: `Bearer ${forgedStandInToken()}` },
    });
    expect(forged.status).toBe(503);
    expect(network).not.toHaveBeenCalled();
  });

  it("guards Payments calls that arrive as a Request or URL, and does not treat a forged kid as Ship", async () => {
    const { network, standIn } = standInHarness();
    const request = new Request("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass.token", "content-type": "application/json" },
      body: "{}",
    });
    expect((await standIn(request)).status).toBe(503);
    expect((await standIn(new URL("https://payments.dinkuskit.com/v1/checkout/session"), {
      method: "POST",
      headers: { authorization: "Bearer real.pass.token", "content-type": "application/json" },
      body: "{}",
    })).status).toBe(503);
    const ship = await standIn("https://ship.dinkuskit.com/v1/admin/orders", {
      headers: { authorization: `Bearer ${forgedStandInToken()}` },
    });
    expect(ship.status).toBe(599);
    expect(network).toHaveBeenCalledTimes(1);
  });

  it("drops media keys and URLs that leave the public file", async () => {
    const parent = await resolveCommerceImage(IMAGE, {
      origin: "https://shop.example",
      getMedia: async () => ({ mimeType: "image/png", storageKey: "..", status: "ready" }),
    });
    const dot = await resolveCommerceImage(IMAGE, {
      origin: "https://shop.example",
      getMedia: async () => ({ mimeType: "image/png", storageKey: ".", status: "ready" }),
    });
    const credentials = await resolveCommerceImage(IMAGE, {
      origin: "https://shop.example",
      getMedia: async () => ({ mimeType: "image/png", storageKey: "hat.png", status: "ready" }),
      getPublicMediaUrl: () => ["https://", "shopper", ":", "pw", "@cdn.example/hat.png"].join(""),
    });
    const kept = await resolveCommerceImage(IMAGE, {
      origin: "https://shop.example",
      getMedia: async () => ({ mimeType: "image/png", storageKey: "01HAT.png", status: "ready" }),
    });
    expect(parent).toBeNull();
    expect(dot).toBeNull();
    expect(credentials).toBeNull();
    expect(kept?.src).toBe("/_emdash/api/media/file/01HAT.png");
  });

  it("does not navigate a product link that climbs out of /products", async () => {
    const navigated: string[] = [];
    const actions = createStorefrontActions({
      fetch: async (path) => {
        if (path === "/variants/prod_ok") return Response.json({ ok: true, url: "/products/../admin" });
        if (path === "/variants/prod_tee") return Response.json({ ok: true, url: "/products/sized-tee?variant=var_m" });
        return Response.json({ ok: false, error: { code: "NOT_FOUND", message: "missing" } }, { status: 404 });
      },
      fetchSnapshot: async () => [],
      navigate: (path) => navigated.push(path),
    });
    expect(await actions.showVariant({ productId: "prod_ok" })).toMatchObject({ ok: false });
    expect(await actions.showVariant({ productId: "prod_tee" })).toEqual({
      ok: true,
      url: "/products/sized-tee?variant=var_m",
    });
    expect(navigated).toEqual(["/products/sized-tee?variant=var_m"]);
  });

  it("refuses two catalog lines whose quantities add past the per-item cap", async () => {
    const commerce = mergingCommerce();
    const response = await postUpdate(updateContext(commerce, JSON.stringify({
      version: null,
      lines: [
        { catalogItemId: "item_hat", quantity: 60 },
        { catalogItemId: "item_hat", quantity: 60 },
      ],
    })));
    const quantities = [...commerce.carts.values()].flatMap((cart) => cart.lines.map((line) => line.quantity));
    expect(response.status).toBe(400);
    expect(quantities.every((quantity) => quantity <= 99)).toBe(true);
  });

  it("refuses duplicate catalog lines before the browser agent writes the cart", async () => {
    const requests: string[] = [];
    const actions = createStorefrontActions({
      fetch: async (path) => {
        requests.push(path);
        return Response.json({ ok: true, cart: { lines: [], version: null, itemCount: 0 }, checkout: { open: false } });
      },
      fetchSnapshot: async () => [],
      navigate: () => undefined,
    });
    const result = await actions.updateCart({
      version: null,
      lines: [
        { id: "prod_cap", quantity: 60 },
        { id: "prod_cap", quantity: 60 },
      ],
    });
    expect(result).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(requests).toEqual([]);
  });

  it("omits a discount that cannot be formatted and does not echo a bad currency", () => {
    const view = confirmedOrderView(paidCheckout("9007199254740993"));
    expect(view?.totals.some((row) => row.label === "Discount")).toBe(false);
    expect(view?.totals.some((row) => row.amount.includes("null"))).toBe(false);
    expect(formatCheckoutMoneyValue({ currency: "USD", minor: "1800" })).toBe("$18.00");
    expect(formatCheckoutMoneyValue({ currency: "US$", minor: "100" })).toBeNull();
  });

  it("skips a catalog price whose minor is longer than the cart accepts", async () => {
    const products = await readInstalledCommerceCatalog({
      request: new Request("https://shop.example/catalog"),
      runtime: {
        getPluginRouteMeta: () => ({ public: true, methods: ["GET"] }),
        handlePublicPluginApiRoute: async () => ({
          success: true,
          data: {
            products: [
              {
                id: "hat",
                name: "Hat",
                sku: "HAT",
                availability: { status: "in-stock", listable: true, sellable: true },
                price: { currency: "USD", minor: "9".repeat(40) },
              },
              {
                id: "mug",
                name: "Mug",
                sku: "MUG",
                availability: { status: "in-stock", listable: true, sellable: true },
                price: { currency: "USD", minor: "1800" },
              },
            ],
          },
        }),
      },
    });
    expect(products.map((product) => product.id)).toEqual(["mug"]);
  });

  it("reports another catalog page when the query limit stops early", async () => {
    const storage = createMemoryCatalogStorage();
    await storage.put("b", probe("b"));
    await storage.put("a", probe("a"));
    const first = await storage.query({ limit: 1 });
    expect(first.items.map((item) => item.id)).toEqual(["a"]);
    expect(first.hasMore).toBe(true);
    expect(first.cursor).toBe("a");
    const second = await storage.query({ limit: 1, cursor: first.cursor });
    expect(second.items.map((item) => item.id)).toEqual(["b"]);
    expect(second.hasMore).toBe(false);
  });
});
