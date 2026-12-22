import { beforeEach, describe, expect, it, vi } from "vitest";
import { registryId } from "./helpers/registry-id.js";

// The store's runtime as EmDash hands it to server code: which plugins are loaded and which private POST routes they declare.
let routes: Record<string, string[]> = {};
// Plugins the store's config mounts in the sandbox, listed even when they did not load, and Registry installs loaded here.
let mounts: string[] = [];
let loaded: string[] = [];
const asked: string[] = [];
vi.mock("emdash/middleware", () => ({
  withEmDashRuntime: async (run: (runtime: unknown) => Promise<unknown>) => run({
    configuredPlugins: Object.keys(routes).filter((id) => !mounts.includes(id) && !loaded.includes(id)).map((id) => ({ id })),
    sandboxedPluginEntries: mounts.map((id) => ({ id })),
    sandboxedPlugins: new Map(loaded.map((id) => [`${id}:0.1.0`, {}])),
    // No active Registry install: a config mount's row has source='config', and one turned off is not active.
    db: { selectFrom: () => ({ select: () => ({ where: () => ({ where: () => ({ execute: async () => [] }) }) }) }) },
    getPluginRouteMeta: (id: string, path: string) => routes[id]?.includes(path) ? { public: false, methods: ["POST"] } : null,
    handlePluginApiRoute: async (id: string, _method: string, path: string) => {
      asked.push(`${id} ${path}`);
      return { success: true, data: { codes: [], answer: null } };
    },
  }),
}));

const { askCoupons, COUPONS_RUNTIME_ID, couponsInstalled, releaseCoupons } = await import("../../src/features/coupons/index.js");
const COMMERCE = "commerce-under-test";

describe("the coupon box takes codes only when checkout can carry them", () => {
  beforeEach(() => { routes = {}; mounts = []; loaded = []; asked.length = 0; });

  it("stays off when Commerce has no add-ons door, even with Coupons installed", async () => {
    routes = { [COMMERCE]: ["checkout/guest/start"], "dinkus-coupons": ["checkout/answer"] };
    expect(await couponsInstalled(COMMERCE)).toBe(false);
  });

  it("stays off without Coupons", async () => {
    routes = { [COMMERCE]: ["checkout/guest/start", "checkout/addons/start"] };
    expect(await couponsInstalled(COMMERCE)).toBe(false);
  });

  it("takes codes when Commerce has the door and Coupons is installed", async () => {
    routes = { [COMMERCE]: ["checkout/guest/start", "checkout/addons/start"], "dinkus-coupons": ["checkout/answer"] };
    expect(await couponsInstalled(COMMERCE)).toBe(true);
  });

  describe("with Coupons mounted by the store's config under its Registry id", () => {
    const COUPONS = "r_7cua2iofljiwi4na";
    beforeEach(() => {
      mounts = [COUPONS];
      routes = { [COMMERCE]: ["checkout/addons/start"], [COUPONS]: ["checkout/answer"] };
    });

    it("knows Coupons by the id EmDash gives the published plugin", () => {
      expect(COUPONS_RUNTIME_ID).toBe(registryId("dinkus-coupons"));
      expect(COUPONS_RUNTIME_ID).toBe(COUPONS);
    });

    it("takes codes, asks it, and gives held uses back to it", async () => {
      expect(await couponsInstalled(COMMERCE)).toBe(true);
      expect(await askCoupons("https://store.example.test", { cart: "c", codes: ["SAVE10"], lines: [], hold: false })).toEqual({ codes: [], answer: null });
      await releaseCoupons("https://store.example.test", "c");
      expect(asked).toEqual([`${COUPONS} checkout/answer`, `${COUPONS} checkout/release`]);
    });

    it("stays off when it did not load", async () => {
      routes = { [COMMERCE]: ["checkout/addons/start"] };
      expect(await couponsInstalled(COMMERCE)).toBe(false);
    });

    it("stays off for a Registry install the owner turned off, even while still loaded", async () => {
      mounts = [];
      loaded = [COUPONS];
      expect(await couponsInstalled(COMMERCE)).toBe(false);
    });
  });
});
