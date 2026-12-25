import { afterEach, describe, expect, it, vi } from "vitest";
import type { APIContext, MiddlewareHandler } from "astro";

vi.mock("astro:middleware", () => ({ defineMiddleware: (handler: MiddlewareHandler) => handler }));
vi.mock("../../starter/src/features/demo-catalog/demo-products.js", () => ({ isDemoCatalogProfile: () => false }));
vi.mock("../../apps/playground/src/features/playground/demo-commerce-seed.js", () => ({
  ensurePlaygroundDemoCatalog: () => { throw new Error("Unexpected catalog seed"); },
}));

import { onRequest } from "../../starter/src/middleware.js";
import { CHECKOUT_READINESS_SCHEMA, canDispatchInstalledGuestCheckout } from "../../starter/src/features/guest-cart/checkout-admission.js";

const endpoint = "https://store.example.test/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest/start";
afterEach(() => vi.unstubAllEnvs());

async function invoke(hosting: string, supported: boolean, catalogProfile = "shipping", route = "start") {
  vi.stubEnv("DINKUS_HOSTING_PROFILE", hosting);
  vi.stubEnv("DINKUS_STOREFRONT_PROFILE", "shipping");
  vi.stubEnv("DINKUS_PROOF_MODE", "0");
  vi.stubEnv("DINKUS_EMDASH_ADMIN_ENABLED", "0");
  vi.stubEnv("DINKUS_CATALOG_PROFILE", catalogProfile);
  const dispatch = vi.fn(async () => ({ success: true, data: supported
    ? { schema: CHECKOUT_READINESS_SCHEMA, status: "supported", mode: "test" }
    : { schema: CHECKOUT_READINESS_SCHEMA, status: "unavailable" } }));
  const request = new Request(endpoint.replace(/start$/, route), { method: "POST", body: "{}" });
  const context = {
    request, url: new URL(request.url), locals: { emdash: { handlePublicPluginApiRoute: dispatch } },
    cookies: { get: () => undefined },
  } as unknown as APIContext;
  const next = vi.fn(async () => Response.json({ dispatched: true }));
  const response = await onRequest(context, next);
  return { response, next, dispatch };
}

describe("installed checkout middleware", () => {
  for (const hosting of ["node", "cloudflare"]) {
    it(`${hosting}: allows the original handler only after anonymous installed readiness`, async () => {
      const { response, next, dispatch } = await invoke(hosting, true, "shipping", "prepare");
      expect(response?.status).toBe(200);
      expect(next).toHaveBeenCalledOnce();
      expect(dispatch).toHaveBeenCalledOnce();
    });
    it(`${hosting}: cart reaches Commerce without an advisory readiness check`, async () => {
      const { response, next, dispatch } = await invoke(hosting, false, "shipping", "cart");
      expect(response?.status).toBe(200);
      expect(next).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
    });
    it(`${hosting}: Commerce's public start is never reached`, async () => {
      for (const route of ["start", "%73tart"]) {
        const { response, next, dispatch } = await invoke(hosting, true, "shipping", route);
        expect(response?.status).toBe(405);
        expect(next).not.toHaveBeenCalled();
        expect(dispatch).not.toHaveBeenCalled();
      }
    });
    it(`${hosting}: keeps unconfigured checkout closed`, async () => {
      const { response, next } = await invoke(hosting, false, "shipping", "prepare");
      expect(response?.status).toBe(503);
      expect(next).not.toHaveBeenCalled();
      expect(response?.headers.get("cache-control")).toBe("no-store");
    });
  }
});


describe("installed checkout dispatch boundary", () => {
  it("requires the installed public dispatcher and respects available metadata", () => {
    expect(canDispatchInstalledGuestCheckout({ runtime: null })).toBe(false);
    expect(canDispatchInstalledGuestCheckout({ runtime: {} })).toBe(false);
    const handlePublicPluginApiRoute = async () => ({ success: true });
    expect(canDispatchInstalledGuestCheckout({ runtime: { handlePublicPluginApiRoute } })).toBe(true);
    expect(canDispatchInstalledGuestCheckout({ runtime: {
      handlePublicPluginApiRoute, getRuntimePluginSettingsSchema: () => null,
    } })).toBe(false);
    // A Commerce the store's config or the playground mounts has no Registry manifest; its routes decide.
    expect(canDispatchInstalledGuestCheckout({ runtime: {
      handlePublicPluginApiRoute, getRuntimePluginSettingsSchema: () => null,
      getPluginRouteMeta: () => ({ public: true, methods: ["POST"] }),
    } })).toBe(true);
    expect(canDispatchInstalledGuestCheckout({ runtime: {
      handlePublicPluginApiRoute, getPluginRouteMeta: () => { throw new Error("unreadable"); },
    } })).toBe(false);
    for (const meta of [null, { public: false, methods: ["POST"] }, { public: true, methods: ["GET"] }, { public: true }]) {
      // Nor does a Registry manifest make up for a route that is missing, private or not a POST.
      for (const schema of [null, {}]) {
        expect(canDispatchInstalledGuestCheckout({ runtime: {
          handlePublicPluginApiRoute, getRuntimePluginSettingsSchema: () => schema, getPluginRouteMeta: () => meta,
        } })).toBe(false);
      }
    }
    expect(canDispatchInstalledGuestCheckout({ runtime: {
      handlePublicPluginApiRoute,
      getPluginRouteMeta: () => ({ public: false, methods: ["POST"] }),
    } })).toBe(false);
    expect(canDispatchInstalledGuestCheckout({ runtime: {
      handlePublicPluginApiRoute,
      getPluginRouteMeta: () => ({ public: true, methods: ["GET"] }),
    } })).toBe(false);
  });
});
