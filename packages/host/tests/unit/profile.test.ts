import { afterEach, describe, expect, test, vi } from "vitest";
import { callPlugin, hasDoors, isMounted, readCatalog, readOrders, type HostRuntime } from "../../src/call.ts";
import { PLUGIN_ID_PROFILES, PLUGIN_IDS, selectedCommerceProfile } from "../../src/contract.ts";
import { createStoreHost } from "../../src/index.ts";
import { createMinute } from "../../src/reconcile.ts";
import { courierSenders } from "../../src/senders.ts";
import { fakeStore } from "./fake.ts";

/*
 * The operator's build profile (DINKUS_COMMERCE_PROFILE, baked in by Vite as __DINKUS_COMMERCE_PROFILE__) picks the ids
 * the host calls Commerce, Payments and Ship by. The ids are written out here apart from contract.ts, so a wrong one
 * there fails here.
 */
const STABLE = {
  commerce: "r_gshdrqaldna3r7sn", payments: "r_3brsc2on3bu673rn", email: "r_u4r5iuhb2q7onxac",
  ship: "r_ehdlg5cxkb3ffqvr", tax: "r_mzfpqg3qrtx5yhul", coupons: "r_7cua2iofljiwi4na",
};
const BETA = { ...STABLE, commerce: "r_fjzjvld3ssb4j63o", payments: "r_sffx6l4z6mpqliki", ship: "r_nhb4yqdnowdmkxyu" };
const STABLE_ONLY = [STABLE.commerce, STABLE.payments, STABLE.ship];
const BETA_ONLY = [BETA.commerce, BETA.payments, BETA.ship];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** A store with plugins mounted under exactly these ids, whatever the host believes; it records every id it is asked about. */
function storeUnder(ids: string[]) {
  const named: string[] = [];
  const runtime = {
    config: { siteUrl: "https://shop.example" },
    getPluginRouteMeta: (id: string) => { named.push(id); return ids.includes(id) ? { public: false, methods: ["POST"] } : null; },
    handlePluginApiRoute: async (id: string) => { named.push(id); return { success: false, error: { code: "NOT_FOUND", message: "no" } }; },
  } as unknown as HostRuntime;
  return { runtime, named, run: async <T>(work: (runtime: HostRuntime) => T | Promise<T>) => work(runtime) };
}

describe("the stable profile", () => {
  test("unset is stable, and the ids are exactly the stable ones, frozen", () => {
    vi.stubEnv("DINKUS_COMMERCE_PROFILE", undefined);
    expect(selectedCommerceProfile()).toBe("stable");
    expect({ ...PLUGIN_IDS }).toEqual(STABLE);
    expect(PLUGIN_ID_PROFILES.stable).toEqual(STABLE);
    expect(Object.isFrozen(PLUGIN_IDS)).toBe(true);
    expect(Object.isFrozen(PLUGIN_ID_PROFILES)).toBe(true);
    expect(Object.isFrozen(PLUGIN_ID_PROFILES.stable)).toBe(true);
    expect(Object.isFrozen(PLUGIN_ID_PROFILES.beta)).toBe(true);
    expect(courierSenders()).toEqual({ "dinkus-commerce": STABLE.commerce });
  });

  test("named stable, nothing changes", async () => {
    vi.stubEnv("DINKUS_COMMERCE_PROFILE", "stable");
    expect({ ...PLUGIN_IDS }).toEqual(STABLE);
    const { runtime, named } = fakeStore({});
    await callPlugin(runtime, "commerce", "checkout/host");
    await callPlugin(runtime, "payments", "settlement/verify");
    await callPlugin(runtime, "ship", "sync");
    expect([...named]).toEqual(STABLE_ONLY);
  });

  test("can't be written to", () => {
    expect(() => { (PLUGIN_IDS as Record<string, string>).commerce = "r_aaaaaaaaaaaaaaaa"; }).toThrow(TypeError);
    expect(() => { (PLUGIN_ID_PROFILES.beta as Record<string, string>).payments = "r_aaaaaaaaaaaaaaaa"; }).toThrow(TypeError);
    expect(PLUGIN_IDS.commerce).toBe(STABLE.commerce);
  });
});

describe("the beta profile", () => {
  test("picks the beta Commerce, Payments and Ship and keeps Email, Tax and Coupons", () => {
    vi.stubEnv("DINKUS_COMMERCE_PROFILE", "beta");
    expect(selectedCommerceProfile()).toBe("beta");
    expect({ ...PLUGIN_IDS }).toEqual(BETA);
    expect(PLUGIN_ID_PROFILES.beta).toEqual(BETA);
    expect(Object.keys(PLUGIN_IDS)).toEqual(Object.keys(STABLE));
  });

  test("every call goes to the beta ids and none to the stable ones", async () => {
    vi.stubEnv("DINKUS_COMMERCE_PROFILE", "beta");
    const { runtime, named, sent } = fakeStore({ "commerce checkout/host": () => ({}), "payments settlement/verify": () => ({}), "ship sync": () => ({}) });
    expect(isMounted(runtime, "commerce") && isMounted(runtime, "payments") && isMounted(runtime, "ship")).toBe(true);
    expect(hasDoors(runtime, "payments", ["settlement/reconcile", "settlement/ack"])).toBe(true);
    expect((await callPlugin(runtime, "commerce", "checkout/host")).ok).toBe(true);
    expect((await callPlugin(runtime, "payments", "settlement/verify")).ok).toBe(true);
    expect((await callPlugin(runtime, "ship", "sync")).ok).toBe(true);
    await readCatalog(runtime, {});
    await readOrders(runtime, { id: "u1", role: 40 }, {});
    expect([...named].sort()).toEqual([...BETA_ONLY].sort());
    expect(sent.map(({ plugin, route }) => `${plugin} ${route}`)).toEqual([
      "commerce checkout/host", "payments settlement/verify", "ship sync", "commerce catalog/public", "commerce orders",
    ]);
  });

  test("the courier is told the beta Commerce sends Commerce's news, every minute", async () => {
    vi.stubEnv("DINKUS_COMMERCE_PROFILE", "beta");
    expect(courierSenders()).toEqual({ "dinkus-commerce": BETA.commerce });
    const told: unknown[] = [];
    const { run } = storeUnder(BETA_ONLY);
    const scheduled = createMinute({ run, emdashScheduled: () => {}, courierScheduled: ({ senders }) => async () => { told.push(senders); } });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await scheduled({ scheduledTime: 60_000 }, {}, { waitUntil: () => {} });
    expect(told).toEqual([{ "dinkus-commerce": BETA.commerce }]);
  });

  test("health finds a store with only the beta listings installed, and no longer reports Commerce missing", async () => {
    vi.stubEnv("DINKUS_COMMERCE_PROFILE", "beta");
    const beta = storeUnder(BETA_ONLY);
    const health = await createStoreHost({ emdashScheduled: () => {}, withEmDashRuntime: beta.run }).health();
    expect(health.code).not.toBe("COMMERCE_MISSING");
    expect(health.code).not.toBe("PAYMENTS_MISSING");
    expect(beta.named).toEqual(expect.arrayContaining([BETA.commerce, BETA.payments]));
    expect(beta.named.filter((id) => STABLE_ONLY.includes(id))).toEqual([]);

    // The same store under the stable profile is the bug this fixes: the host looks for the stable ids and closes.
    vi.stubEnv("DINKUS_COMMERCE_PROFILE", "stable");
    const stable = await createStoreHost({ emdashScheduled: () => {}, withEmDashRuntime: storeUnder(BETA_ONLY).run }).health();
    expect(stable).toMatchObject({ checkoutOpen: false, code: "COMMERCE_MISSING" });
  });

  test("a store with the stable listings is closed to a beta build: there is no fallback across profiles", async () => {
    vi.stubEnv("DINKUS_COMMERCE_PROFILE", "beta");
    const stable = storeUnder(STABLE_ONLY);
    expect(await createStoreHost({ emdashScheduled: () => {}, withEmDashRuntime: stable.run }).health())
      .toMatchObject({ checkoutOpen: false, code: "COMMERCE_MISSING" });
    expect(stable.named.filter((id) => STABLE_ONLY.includes(id))).toEqual([]);
  });

  test("the profile Vite builds in wins over the process's", () => {
    vi.stubEnv("DINKUS_COMMERCE_PROFILE", "stable");
    vi.stubGlobal("__DINKUS_COMMERCE_PROFILE__", "beta");
    expect(selectedCommerceProfile()).toBe("beta");
    expect(PLUGIN_IDS.commerce).toBe(BETA.commerce);
    vi.stubEnv("DINKUS_COMMERCE_PROFILE", "beta");
    vi.stubGlobal("__DINKUS_COMMERCE_PROFILE__", "stable");
    expect({ ...PLUGIN_IDS }).toEqual(STABLE);
  });
});

describe("any other profile", () => {
  const invalid = ["", "Beta", " beta", "beta ", "production", "canary", "r_fjzjvld3ssb4j63o", "__proto__", "constructor"];

  test.each(invalid)("%j fails closed: no id, no call, checkout closed", async (name) => {
    vi.stubEnv("DINKUS_COMMERCE_PROFILE", name);
    expect(() => selectedCommerceProfile()).toThrow("Invalid DINKUS_COMMERCE_PROFILE; expected stable or beta");
    expect(() => PLUGIN_IDS.commerce).toThrow("Invalid DINKUS_COMMERCE_PROFILE");
    expect(() => courierSenders()).toThrow("Invalid DINKUS_COMMERCE_PROFILE");
    const { runtime, named } = fakeStore({ "commerce checkout/host": () => ({}) });
    await expect(callPlugin(runtime, "commerce", "checkout/host")).rejects.toThrow("Invalid DINKUS_COMMERCE_PROFILE");
    expect([...named]).toEqual([]);
    const both = storeUnder([...STABLE_ONLY, ...BETA_ONLY]);
    expect(await createStoreHost({ emdashScheduled: () => {}, withEmDashRuntime: both.run }).health())
      .toMatchObject({ checkoutOpen: false, code: "HOST_CHECK_FAILED" });
    expect(both.named).toEqual([]);
  });

  test("a bad built-in profile fails closed too", () => {
    vi.stubGlobal("__DINKUS_COMMERCE_PROFILE__", "nightly");
    expect(() => PLUGIN_IDS.payments).toThrow("Invalid DINKUS_COMMERCE_PROFILE");
  });
});
