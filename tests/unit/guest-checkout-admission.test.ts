import { describe, expect, it, vi } from "vitest";

import { acquireGuestCheckoutAdmission, CHECKOUT_READINESS_SCHEMA } from "../../starter/src/features/guest-cart/checkout-admission.js";
import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  resolveGuestCheckoutAdmission,
  SUPPORTED_GUEST_CHECKOUT_ROUTES,
} from "../../starter/src/features/guest-cart/index.js";

function runtime() {
  return {
    getRuntimePluginSettingsSchema: (id: string) =>
      id === COMMERCE_REGISTRY_RUNTIME_ID ? {} : null,
    getPluginRouteMeta: (id: string, path: string) =>
      id === COMMERCE_REGISTRY_RUNTIME_ID && SUPPORTED_GUEST_CHECKOUT_ROUTES.includes(
        path as (typeof SUPPORTED_GUEST_CHECKOUT_ROUTES)[number],
      )
        ? { public: true, methods: ["POST"] }
        : null,
  };
}

describe("guest checkout installed admission", () => {
  it("stays closed without Core same-catalog/config authority", () => {
    expect(resolveGuestCheckoutAdmission({ runtime: runtime(), catalog: null })).toBeNull();
  });

  it("requires genuine runtime metadata and the exact authority identity", () => {
    expect(resolveGuestCheckoutAdmission({
      runtime: null,
      catalog: {
        pluginId: COMMERCE_REGISTRY_RUNTIME_ID,
        sameCatalogNamespace: true,
        checkoutConfiguration: "supported",
      },
    })).toBeNull();
    expect(resolveGuestCheckoutAdmission({
      runtime: runtime(),
      catalog: {
        pluginId: COMMERCE_REGISTRY_RUNTIME_ID,
        sameCatalogNamespace: true,
        checkoutConfiguration: "supported",
      },
    })).not.toBeNull();
  });
});

describe("a store that mounts Commerce in its config", () => {
  const request = new Request("https://store.example.test/checkout");
  const handlePublicPluginApiRoute = vi.fn(async () => ({ success: true, data: { schema: CHECKOUT_READINESS_SCHEMA, status: "supported", mode: "test" } }));
  const routes: readonly string[] = SUPPORTED_GUEST_CHECKOUT_ROUTES;
  /** What EmDash 1.8.0 puts on a signed-in person's request: a settings schema only for a Registry install, so null here. */
  const signedIn = (start: { public: boolean; methods: string[] } | null = { public: true, methods: ["POST"] }) => ({
    handlePublicPluginApiRoute,
    getRuntimePluginSettingsSchema: () => null,
    getPluginRouteMeta: (id: string, path: string) => {
      if (id !== COMMERCE_REGISTRY_RUNTIME_ID) return null;
      if (path === "checkout/guest/start") return start;
      return path === "checkout/guest/readiness" ? { public: true, methods: ["GET"] } : routes.includes(path) ? { public: true, methods: ["POST"] } : null;
    },
  });

  it("opens checkout for an anonymous shopper and a signed-in one alike", async () => {
    const anonymous = await acquireGuestCheckoutAdmission({ runtime: { handlePublicPluginApiRoute }, request });
    expect(anonymous).toMatchObject({ pluginId: COMMERCE_REGISTRY_RUNTIME_ID, mode: "test" });
    expect(await acquireGuestCheckoutAdmission({ runtime: signedIn(), request })).toEqual(anonymous);
  });

  it("keeps it closed for a signed-in shopper when a checkout route is missing, private or not a POST", async () => {
    for (const start of [null, { public: false, methods: ["POST"] }, { public: true, methods: ["GET"] }]) {
      expect(await acquireGuestCheckoutAdmission({ runtime: signedIn(start), request })).toBeNull();
    }
  });
});
