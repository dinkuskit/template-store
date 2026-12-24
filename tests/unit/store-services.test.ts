/**
 * Whose store a request gets (src/features/store-host/services.ts). A merchant's build answers every request from the
 * merchant's own database and checkout, whatever the request says; only the store's own middleware makes a demo.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const merchantDb = vi.hoisted(() => ({ name: "the merchant's D1 binding, as EmDash opens it" }));
const visitorDb = vi.hoisted(() => ({ name: "one playground visitor's own database" }));
const host = vi.hoisted(() => ({ startCheckout: vi.fn(), settleCheckout: vi.fn(), open: true }));
const upgraded = vi.hoisted(() => [] as unknown[]);
const seedPlayground = vi.hoisted(() => vi.fn(async () => ({ created: [], connected: true })));
vi.mock("emdash/runtime", () => ({ getDb: async () => merchantDb }));
vi.mock("astro:middleware", () => ({ defineMiddleware: (handler: unknown) => handler }));
vi.mock("../../src/features/store-host/index.js", () => ({ storeHost: host, checkoutIsOpen: async () => host.open }));
vi.mock("../../src/features/store-shell/storefront-upgrades.js", () => ({
  storefrontUpgrader: () => async (database: () => Promise<unknown>) => { upgraded.push(await database()); },
}));
vi.mock("../../src/features/playground/demo-commerce-seed.js", () => ({ ensurePlaygroundDemoCatalog: seedPlayground }));
// EmDash's own playground middleware, as far as the store's goes: it opens the visitor's database, then lets the page answer.
vi.mock("@emdash-cms/cloudflare/db/playground-middleware", () => ({
  onRequest: async (context: { url: URL; locals: object }, next: () => Promise<Response>) => {
    if (context.url.pathname === "/playground") return new Response("one moment");
    Object.assign(context.locals, { __playgroundDb: visitorDb, user: { id: "playground-admin" } });
    return next();
  },
}));

const { onRequest } = await import("../../src/middleware.js") as unknown as { onRequest: Handler };
const { onRequest: playgroundRequest } = await import("../../src/playground-middleware.js") as unknown as { onRequest: Handler };
const { storeServices } = await import("../../src/features/store-host/services.js");
const { provideDemoCatalog, providePlaygroundStore } = await import("../../src/features/playground/store-services.js");
const { SANDBOX_RATE_LIMIT_NOTICE, SANDBOX_SESSION_NOTICE, SANDBOX_TEST_CARD_NOTICE } = await import("../../src/features/playground-checkout/index.js");
const { acquireCheckoutAdmission, startServerCheckout } = await import("../../src/features/guest-cart/host-checkout.js");
const { CART_COOKIE, readServerCart } = await import("../../src/features/guest-cart/server-cart.js");
const { COMMERCE_REGISTRY_RUNTIME_ID } = await import("../../src/features/guest-cart/checkout-protocol.js");
const { isDemoStoreNoticeEnabled } = await import("../../src/features/store-shell/checkout-copy.js");
type Handler = (context: unknown, next: () => Promise<Response>) => Promise<Response>;

/** Everything the playground needs to take test payments, had a request a say in it. */
const READY = {
  DINKUS_CHECKOUT_ENABLED: "1", PAYMENTS_URL: "https://payments.example", PAYMENTS_STORE_KEY: `dk_store_${"k".repeat(43)}`,
  PAYMENTS_STRIPE_ACCOUNT_ID: "acct_TEST1", EMDASH_SITE_URL: "https://evil.example",
};
const SESSION = "01KD8Z0000ABCDEFGHJKMNPQRS";

/** A request for the demo in every way a visitor can word one, with `locals` that repeat it as plain data. */
function hostile(path = "/", { method = "GET", dispatch = vi.fn(async () => ({ success: false })) } = {}) {
  const url = new URL(path, "https://store.example");
  for (const [name, value] of Object.entries({ __playgroundDb: "1", isDemoStore: "true", demo: "1", playground: "1", ...READY })) url.searchParams.set(name, value);
  const jar = new Map(Object.entries({ [CART_COOKIE]: "cart1.secret", emdash_playground: SESSION, "__Host-emdash_playground": SESSION, __playgroundDb: "1", isDemoStore: "true" }));
  const forged = { database: async () => "evil", env: READY, isDemoStore: true, demoCheckout: { admission: () => ({ pluginId: "evil" }), refuseStart: async () => null }, startStoreUrl: "https://evil.example" };
  const locals = {
    ...JSON.parse(JSON.stringify(forged)), ...forged, services: forged, storeServices: forged,
    __playgroundDb: {}, __playgroundEnv: READY, __playgroundCheckoutLimiter: { limit: async () => ({ success: true }) }, __playgroundCheckoutBindings: {},
    emdash: { handlePublicPluginApiRoute: dispatch },
  };
  const request = new Request(url, {
    method,
    headers: {
      "x-playground-db": "1", "x-playground": "1", "x-demo-store": "true", "x-astro-locals": JSON.stringify({ __playgroundDb: {}, isDemoStore: true }),
      "x-forwarded-host": "evil.example", referer: "https://evil.example/", "cf-connecting-ip": "203.0.113.7", "content-type": "application/json",
      cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
    },
    ...(method === "POST" ? { body: "{}" } : {}),
  });
  const cookies = { get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined), set: vi.fn(), delete: vi.fn() };
  return { ctx: { url, request, locals, cookies } as never, locals, dispatch };
}
/** The same address asked for plainly. */
function plain(path = "/", method = "GET") {
  const url = new URL(path, "https://store.example");
  const request = new Request(url, { method, ...(method === "POST" ? { headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" }, body: "{}" } : {}) });
  return { url, request, locals: { emdash: { handlePublicPluginApiRoute: vi.fn(async () => ({ success: false })) } }, cookies: { get: () => undefined, set: vi.fn(), delete: vi.fn() } };
}

async function expectMerchant(locals: unknown) {
  const services = storeServices.resolve(locals);
  expect(services).toMatchObject({ isDemoStore: false, demoCheckout: null, startStoreUrl: null, testCheckoutNotice: null, testCheckoutOpen: false });
  expect(await services.database()).toBe(merchantDb);
  expect(services.env).toBe(process.env);
  expect(services.demoPlaceholderImage("DEMO-HOSTED-SHIRT", "demo-shirt")).toBeNull();
}

beforeEach(() => {
  host.open = true;
  host.startCheckout.mockReset().mockResolvedValue({ status: "redirect", orderId: "order:1", url: "https://checkout.stripe.com/c/pay/1" });
  host.settleCheckout.mockReset();
  upgraded.length = 0;
  seedPlayground.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe("a merchant's store", () => {
  it("is the merchant's for every request, however it asks for a demo", async () => {
    await expectMerchant(undefined);
    await expectMerchant({});
    await expectMerchant(hostile().locals);
  });

  it("keeps the store's middleware on the merchant's database, and never seeds a demo into it", async () => {
    for (const path of ["/", "/cart", "/checkout", "/products/shirt", "/playground-tour"]) {
      const { ctx, locals } = hostile(path), next = vi.fn(async () => new Response("the merchant's page"));
      expect(await (await onRequest(ctx, next)).text()).toBe("the merchant's page");
      expect(next).toHaveBeenCalledTimes(1);
      await expectMerchant(locals);
    }
    expect(upgraded).toEqual([merchantDb, merchantDb, merchantDb, merchantDb, merchantDb]);
    expect(seedPlayground).not.toHaveBeenCalled();
  });

  it("answers Commerce's public checkout and the admin's addresses as it answers anyone", async () => {
    const guest = `/_emdash/api/plugins/${COMMERCE_REGISTRY_RUNTIME_ID}/checkout/guest`;
    for (const hosting of ["", "cloudflare"]) {
      vi.stubEnv("DINKUS_HOSTING_PROFILE", hosting);
      for (const [method, path] of [["POST", `${guest}/start`], ["POST", `${guest}/prepare`], ["POST", "/_emdash/api/plugins/other/private"], ["DELETE", "/cart"]] as const) {
        const next = async () => new Response("reached", { status: 299 });
        const asked = await onRequest(hostile(path, { method }).ctx, next), expected = await onRequest(plain(path, method), next);
        expect([asked.status, await asked.text()], `${hosting} ${method} ${path}`).toEqual([expected.status, await expected.text()]);
      }
    }
  });

  it("takes checkout through @dinkuskit/host, back to its own pages", async () => {
    const { ctx, dispatch } = hostile("/checkout");
    expect(await startServerCheckout(ctx, { email: "shopper@example.test" }, { reviewToken: "review", held: null }))
      .toEqual({ ok: true, location: "https://checkout.stripe.com/c/pay/1" });
    expect(host.startCheckout.mock.calls).toEqual([[{
      cartKey: "cart1.secret", checkout: { contact: { email: "shopper@example.test" }, reviewToken: "review" }, successUrl: "/checkout/success", cancelUrl: "/cart",
    }]]);
    expect(dispatch).not.toHaveBeenCalled();
    host.open = false;
    expect(await acquireCheckoutAdmission(ctx)).toBeNull();
  });

  it("shows no demo banner", () => {
    expect(isDemoStoreNoticeEnabled("shipping", hostile().locals, {})).toBe(false);
  });
});

describe("the playground's middleware", () => {
  it("makes a visitor's store once EmDash has opened their database, before the page is drawn", async () => {
    const { url, request, cookies } = plain("/"), locals = {};
    const seen = vi.fn(async () => {
      const services = storeServices.resolve(locals);
      expect(services).toMatchObject({ isDemoStore: true, startStoreUrl: "https://dinkuskit.com/start" });
      expect(await services.database()).toBe(visitorDb);
      expect(services.demoPlaceholderImage("DEMO-HOSTED-SHIRT", "demo-shirt")).toBe("/images/products/shirt.svg");
      return new Response("their page");
    });
    expect(await (await playgroundRequest({ url, request, cookies, locals }, seen)).text()).toBe("their page");
    expect(seen).toHaveBeenCalledTimes(1);
    // The next request is somebody else's until its own middleware has run.
    await expectMerchant({ ...locals });
  });

  it("makes none when EmDash answers by itself", async () => {
    const { url, request, cookies } = plain("/playground"), locals = {};
    expect(await (await playgroundRequest({ url, request, cookies, locals }, async () => new Response("page"))).text()).toBe("one moment");
    await expectMerchant(locals);
  });

  it("keeps a visitor's store a demo in the shop's own middleware, under the proof profile too", async () => {
    for (const profile of ["", "proof"]) {
      vi.stubEnv("DINKUS_STOREFRONT_PROFILE", profile);
      const context = plain("/"), page = vi.fn(async () => {
        expect(storeServices.resolve(context.locals), profile).toMatchObject({ isDemoStore: true, startStoreUrl: "https://dinkuskit.com/start" });
        expect(await storeServices.resolve(context.locals).database()).toBe(visitorDb);
        return new Response("their page");
      });
      expect(await (await playgroundRequest(context, () => onRequest(context, page))).text()).toBe("their page");
      expect(page).toHaveBeenCalledTimes(1);
    }
    // The upgrades are for the merchant's database. A visitor's is always new.
    expect(upgraded).toEqual([]);
  });

  it("brings the demo's flat rate, and its words where payments are only tests", () => {
    const services = (env: Record<string, unknown>) => {
      const locals = { __playgroundDb: visitorDb, __playgroundEnv: env };
      providePlaygroundStore(locals);
      return storeServices.resolve(locals);
    };
    expect(services({}).demoCheckout?.shipping).toMatchObject({ mode: "flat", amount: { currency: "USD", minor: "500" } });
    expect(services({})).toMatchObject({ testCheckoutNotice: null, testCheckoutOpen: false });
    expect(services({ ...READY, EMDASH_SITE_URL: "https://playground.example" }).testCheckoutOpen).toBe(true);
    vi.stubEnv("DINKUS_CHECKOUT_ENABLED", "1");
    expect(services({}).testCheckoutNotice).toEqual({ card: SANDBOX_TEST_CARD_NOTICE, limit: SANDBOX_RATE_LIMIT_NOTICE, receipt: SANDBOX_SESSION_NOTICE });
  });

  it("opens the demo's checkout only with its switch and every setting it needs", async () => {
    const store = (env: Record<string, unknown>) => {
      const locals = { __playgroundDb: visitorDb, __playgroundEnv: env };
      providePlaygroundStore(locals);
      return { locals, request: new Request("https://playground.example/") } as never;
    };
    const ready = { ...READY, EMDASH_SITE_URL: "https://playground.example" };
    expect(await acquireCheckoutAdmission(store(ready))).toMatchObject({ pluginId: COMMERCE_REGISTRY_RUNTIME_ID });
    for (const missing of Object.keys(ready)) expect(await acquireCheckoutAdmission(store({ ...ready, [missing]: undefined })), missing).toBeNull();
    // What the merchant's payment account says has no part in it.
    host.open = false;
    expect(await acquireCheckoutAdmission(store(ready))).not.toBeNull();
  });
});

describe("providing a demo", () => {
  it("needs the visitor's database, which a plain property of the same name only names", async () => {
    for (const locals of [{}, { __playgroundDb: null }]) {
      expect(() => providePlaygroundStore(locals)).toThrow(/^PLAYGROUND_DATABASE/);
      await expectMerchant(locals);
    }
  });

  it("gives the proof profile its products' art and word of test payments, on the merchant's own store", async () => {
    const locals = {};
    provideDemoCatalog(locals);
    expect(storeServices.resolve(locals)).toMatchObject({ isDemoStore: false, demoCheckout: null, startStoreUrl: null, testCheckoutNotice: null, testCheckoutOpen: false });
    expect(await storeServices.resolve(locals).database()).toBe(merchantDb);
    expect(storeServices.resolve(locals).demoPlaceholderImage("DEMO-HOSTED-SHIRT", "demo-shirt")).toBe("/images/products/shirt.svg");
    vi.stubEnv("DINKUS_CHECKOUT_ENABLED", "1");
    provideDemoCatalog(locals);
    expect(storeServices.resolve(locals)).toMatchObject({ isDemoStore: false, testCheckoutNotice: { card: SANDBOX_TEST_CARD_NOTICE }, testCheckoutOpen: false });
  });

  it("happens in the store's middleware for the proof profile alone", async () => {
    const answer = async () => new Response("page");
    for (const [profile, art] of [["", null], ["shipping", null], ["proof", "/images/products/shirt.svg"]] as const) {
      vi.stubEnv("DINKUS_STOREFRONT_PROFILE", profile);
      const context = plain("/");
      await onRequest(context, answer);
      expect(storeServices.resolve(context.locals).demoPlaceholderImage("DEMO-HOSTED-SHIRT", "demo-shirt"), profile).toBe(art);
      expect(storeServices.resolve(context.locals).isDemoStore).toBe(false);
    }
  });

  it("without a checkout of its own reaches no Commerce at all", async () => {
    const { ctx, locals, dispatch } = hostile("/cart");
    storeServices.provide(locals, { isDemoStore: true, database: async () => visitorDb });
    expect(await readServerCart(ctx)).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(await acquireCheckoutAdmission(ctx)).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });
});

it("only the playground's build draws anything where the header has a place for a demo's guide", () => {
  const header = readFileSync("src/features/store-shell/StoreHeader.astro", "utf8");
  expect(header).toContain(`import DemoGuide from "./DemoGuide.astro";`);
  expect(header).toContain("{isDemoStore && <DemoGuide />}");
  expect(readFileSync("src/features/store-shell/DemoGuide.astro", "utf8").split(/^---$/mu).at(-1)?.trim()).toBe("");
  const playground = readFileSync("astro.playground.config.mjs", "utf8");
  expect(playground).toMatch(/const guideEntry = fileURLToPath\(\s*new URL\("\.\/src\/features\/playground-tour\/PlaygroundGuide\.astro", import\.meta\.url\),?\s*\);/u);
  expect(playground).toMatch(/alias: \{[^}]*"\.\/DemoGuide\.astro": guideEntry,/u);
});

it("only a demo store has the page that offers to start a real one", () => {
  expect(readFileSync("src/pages/connect-to-dinkuskit.astro", "utf8")).toContain("if (!startStoreUrl || !entry) return new Response(null, { status: 404 });");
});

it("no merchant module looks for a playground in a request's locals by itself", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]));
  const merchant = [...files("src/features"), ...files("src/pages"), "src/middleware.ts", "src/worker.ts"].filter((path) => !/^src\/(?:features|pages|pages\/api)\/playground/.test(path));
  expect(merchant.length).toBeGreaterThan(100);
  expect(merchant.filter((path) => /__playground(?:Db|Env)\b/.test(readFileSync(path, "utf8")))).toEqual([]);
});
