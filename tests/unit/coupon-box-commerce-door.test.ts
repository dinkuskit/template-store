import { beforeEach, describe, expect, it, vi } from "vitest";
import { registryId } from "./helpers/registry-id.js";

// The store's runtime as EmDash hands it to server code: which plugins are loaded and which private POST routes they declare.
let routes: Record<string, string[]> = {};
// Plugins the store's config mounts in the sandbox, listed even when they did not load, and Registry installs loaded here.
let mounts: string[] = [];
let loaded: string[] = [];
// Each plugin's _plugin_state row, or null when the table cannot be read.
type Row = { plugin_id: string; source: string; status: string; registry_slug: string | null };
let rows: Row[] | null = [];
const asked: string[] = [];
vi.mock("emdash/middleware", () => ({
  withEmDashRuntime: async (run: (runtime: unknown) => Promise<unknown>) => run({
    configuredPlugins: Object.keys(routes).filter((id) => !mounts.includes(id) && !loaded.includes(id)).map((id) => ({ id })),
    sandboxedPluginEntries: mounts.map((id) => ({ id })),
    sandboxedPlugins: new Map(loaded.map((id) => [`${id}:0.1.0`, {}])),
    db: { selectFrom: () => ({ select: () => ({ execute: async () => { if (!rows) throw new Error("D1 down"); return rows; } }) }) },
    getPluginRouteMeta: (id: string, path: string) => routes[id]?.includes(path) ? { public: false, methods: ["POST"] } : null,
    handlePluginApiRoute: async (id: string, _method: string, path: string) => {
      asked.push(`${id} ${path}`);
      return { success: true, data: { codes: [], answer: null } };
    },
  }),
}));

const { askCoupons, COUPONS_RUNTIME_ID, couponsInstalled, releaseCoupons } = await import("../../starter/src/features/coupons/index.js");
const { couponBoxOn, COUPONS_OFF } = await import("../../starter/src/features/coupons/checkout.js");
const { COMMERCE_REGISTRY_RUNTIME_ID } = await import("../../starter/src/features/guest-cart/checkout-protocol.js");
const COMMERCE = "commerce-under-test";

describe("the coupon box takes codes only when checkout can carry them", () => {
  beforeEach(() => { routes = {}; mounts = []; loaded = []; rows = []; asked.length = 0; });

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

  it("stays off in a demo store, even with Coupons installed", async () => {
    routes = { [COMMERCE_REGISTRY_RUNTIME_ID]: ["checkout/guest/start", "checkout/addons/start"], "dinkus-coupons": ["checkout/answer"] };
    expect(await couponBoxOn(false)).toMatchObject({ on: true });
    expect(await couponBoxOn(true)).toEqual(COUPONS_OFF);
  });

  describe("with Coupons mounted by the store's config under its Registry id", () => {
    const COUPONS = "r_7cua2iofljiwi4na";
    beforeEach(() => {
      mounts = [COUPONS];
      routes = { [COMMERCE]: ["checkout/addons/start"], [COUPONS]: ["checkout/answer"] };
      rows = [{ plugin_id: COUPONS, source: "config", status: "active", registry_slug: null }];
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

    it("takes codes before EmDash has written the mount's row", async () => {
      rows = [];
      expect(await couponsInstalled(COMMERCE)).toBe(true);
    });

    it("sends nothing when its row is off, belongs to a Registry install the owner turned off, or cannot be read", async () => {
      for (rows of [
        [{ plugin_id: COUPONS, source: "config", status: "inactive", registry_slug: null }],
        [{ plugin_id: COUPONS, source: "registry", status: "inactive", registry_slug: "dinkus-coupons" }],
        [{ plugin_id: COUPONS, source: "marketplace", status: "active", registry_slug: null }],
        null,
      ]) {
        expect(await couponsInstalled(COMMERCE)).toBe(false);
        expect(await askCoupons("https://store.example.test", { cart: "c", codes: ["SAVE10"], lines: [], hold: true })).toBeNull();
        await releaseCoupons("https://store.example.test", "c");
      }
      expect(asked).toEqual([]);
    });

    it("leaves a Registry install to its row: on is asked, off is not, even while still loaded", async () => {
      mounts = [];
      loaded = [COUPONS];
      rows = [{ plugin_id: COUPONS, source: "registry", status: "active", registry_slug: "dinkus-coupons" }];
      expect(await couponsInstalled(COMMERCE)).toBe(true);
      for (rows of [[{ ...rows[0]!, status: "inactive" }], []]) expect(await couponsInstalled(COMMERCE)).toBe(false);
    });
  });
});
