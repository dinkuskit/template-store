// A store running Commerce, Tax and Coupons for the checkout authority proof (addons-*-runtime.test.mjs). Real: EmDash's
// own `withEmDashRuntime`, runtime, migrations and `_plugin_state` on SQLite, its workerd sandbox, the npm Commerce the
// store runs, and the store's checkout code. Tax and Coupons are the built checkouts DINKUS_PAIRED_TAX_DIR and
// DINKUS_PAIRED_COUPONS_DIR name, or else the small plugins below, which answer in the same shape and keep their
// answers and holds in the same plugin storage. The npm Payments takes the store's own key and opens a payment page
// for each checkout through @dinkuskit/host. Stood in: Stripe, by Payments' own test double, which keeps what each page
// was asked to charge. Any other address fails.
//
// EmDash keeps loaded sandboxes for the life of the process, so each test file opens one store.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

import { pinnedPlugin } from "../../../scripts/lib/pinned-plugin.mjs";
import { pairedHostPlugins } from "../../../starter/scripts/lib/paired-host-plugins.mjs";
import { pairedCommerceDescriptor, resolvePairedCommerceDir } from "../../../starter/scripts/lib/paired-commerce.mjs";
import { pairedCouponsDescriptor, resolvePairedCouponsDir } from "../../../starter/scripts/lib/paired-coupons.mjs";
import { pairedTaxDescriptor, resolvePairedTaxDir } from "../../../starter/scripts/lib/paired-tax.mjs";

const commerceDir = resolvePairedCommerceDir();
assert.ok(commerceDir, "DINKUS_PAIRED_COMMERCE_DIR is empty; this proof needs Commerce");
const taxDir = resolvePairedTaxDir();
const couponsDir = resolvePairedCouponsDir();
/** Whether Tax and Coupons are the plugins' own builds rather than the small ones below. */
export const REAL_ADDONS = Boolean(taxDir && couponsDir);

/** What the store's build would generate: EmDash's `virtual:emdash/*` modules read this store. */
const store = globalThis.__addonsStore = { config: {}, entries: [] };
const VIRTUAL = {
  build: "export const devServer = false;",
  "build-time": "export const buildTime = 0;",
  config: "export default globalThis.__addonsStore.config;",
  dialect: "export const createDialect = (config) => globalThis.__addonsStore.createDialect(config); export const createRequestScopedDb = () => null; export const createCoalescingDialect = undefined; export const dialectType = 'sqlite';",
  "media-providers": "export const mediaProviders = [];",
  plugins: "export const plugins = [];",
  rooms: "export const createRoomHost = null;",
  "sandbox-runner": "export const sandboxEnabled = true; export const sandboxBypassed = false; export const createSandboxRunner = (options) => globalThis.__addonsStore.createSandboxRunner(options);",
  "sandboxed-plugins": "export const sandboxedPlugins = globalThis.__addonsStore.entries;",
  scheduler: "export const createScheduler = null;",
  storage: "export const createStorage = (config) => globalThis.__addonsStore.createStorage(config);",
};
const js = (source) => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("virtual:emdash/")) return js(VIRTUAL[specifier.slice("virtual:emdash/".length)] ?? "export default undefined;");
    if (specifier === "astro:middleware") return js("export const defineMiddleware = (handler) => handler;");
    if (specifier === "astro:content") return js("export const getLiveCollection = (_name, filter) => globalThis.__addonsStore.loader.loadCollection({ filter });");
    if (specifier === "cloudflare:workers") return js("export const env = {};");
    if (specifier === "@dinkuskit/commerce") return next(pathToFileURL(join(commerceDir, "dist/index.js")).href, context);
    if (specifier.startsWith("@dinkuskit/commerce/features/")) {
      return next(pathToFileURL(join(commerceDir, `dist/features/${specifier.slice("@dinkuskit/commerce/features/".length)}/index.js`)).href, context);
    }
    if (/^\.\.?\//u.test(specifier) && specifier.endsWith(".js")) {
      try {
        return next(specifier, context);
      } catch {
        return next(`${specifier.slice(0, -3)}.ts`, context);
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith("file://") && url.endsWith(".ts") && !url.includes("/node_modules/")) {
      const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2024 },
      });
      return { format: "module", source: outputText, shortCircuit: true };
    }
    const loaded = next(url, context);
    if (!url.includes("/node_modules/emdash/dist/") || !loaded.source) return loaded;
    return { ...loaded, source: String(loaded.source).replaceAll("import.meta.env", "({ DEV: false, PROD: true })") };
  },
});

const { createSettingsAccess, OptionsRepository, PluginStorageRepository } = await import("emdash");
const { createDialect } = await import("emdash/db/sqlite");
const { createStorage } = await import("emdash/storage/local");
const { emdashLoader } = await import("emdash/runtime");
const { withEmDashRuntime } = await import("emdash/middleware");
const { createSandboxRunner } = await import("@emdash-cms/sandbox-workerd/sandbox");
const { saveMerchantStoreSettings } = await import("@dinkuskit/commerce");
const { COMMERCE_REGISTRY_RUNTIME_ID: COMMERCE } = await import("../../../starter/src/features/guest-cart/checkout-protocol.ts");
const { addToServerCart, CART_COOKIE, HOLD_COOKIE, readServerCart, releaseUnpaidCoupons, rememberHold, setServerCartQuantity } = await import("../../../starter/src/features/guest-cart/server-cart.ts");
const { continueServerCheckout, startServerCheckout } = await import("../../../starter/src/features/guest-cart/host-checkout.ts");
const { loadServerCartPage } = await import("../../../starter/src/features/guest-cart/server-view.ts");
const { loadCheckoutReturn } = await import("../../../starter/src/features/guest-cart/server-return.ts");
const { createStoreHost } = await import("@dinkuskit/host");
const { checkCoupons, couponBoxOn } = await import("../../../starter/src/features/coupons/checkout.ts");
const { askCoupons, COUPONS_RUNTIME_ID: COUPONS, COUPONS_SLUG, releaseCoupons } = await import("../../../starter/src/features/coupons/index.ts");
const { couponLines } = await import("../../../starter/src/features/coupons/lines.ts");
const { checkTax, TAX_RUNTIME_ID: TAX, TAX_SLUG } = await import("../../../starter/src/features/tax/index.ts");
const { callCommerceRoute } = await import("../../../starter/src/features/demo-catalog/demo-registry-seed.ts");
const { ensureCommerceStorageIndexes } = await import("../../../apps/playground/src/features/playground/demo-commerce-seed.ts");

export { CART_COOKIE, COMMERCE, COUPONS, COUPONS_SLUG, HOLD_COOKIE, TAX, TAX_SLUG };
export const ORIGIN = "https://store.example.test";
const EMAIL = "ana@example.test";
const ADDRESS = { name: "Ana Buyer", line1: "1 Public Square", city: "Albany", region: "NY", postalCode: "12207", country: "US" };
const CONTACT = { email: EMAIL, delivery: ADDRESS, billing: ADDRESS };
/** The store ships to the US alone. */
export const ABROAD = { ...CONTACT, delivery: { ...ADDRESS, city: "Ottawa", region: "ON", postalCode: "K1A 0B1", country: "CA" } };
/** Tax's rate for the address, in millionths (7.25%), a 10% code, and one that takes 10% off a single order. */
const RATE = "72500";
export const CODE = "SAVE10";
export const ONE_USE = "LASTONE";

const post = (name) => ({ name, public: false, methods: ["POST"] });
const TAX_CODE = `export default { routes: { "checkout/answer": { handler: async ({ input }, ctx) => {
  const ref = crypto.randomUUID(), a = input.address;
  await ctx.storage.answers.put(ref, { at: new Date().toISOString(), state: a.region });
  return { answer: { from: "dinkus-tax", ref, to: [a.line1, a.line2 ?? "", a.city, a.region ?? "", a.postalCode, a.country].join("\\n"), shipRate: "0",
    codes: ["rate-typed-by-owner"], lines: input.lines.map(({ item, price, qty }) => ({ item, price, qty, off: "0", rate: "${RATE}" })) } };
} } } };`;
const COUPONS_CODE = `export default { routes: {
  "checkout/answer": { handler: async ({ input }, ctx) => {
    const off = (line) => String(Number(line.price) * line.quantity / 10), now = new Date().toISOString();
    const items = (await ctx.storage.holds.query({})).items.filter(({ data }) => data.until > now);
    const taken = (code) => code === "${ONE_USE}" && items.some(({ data }) => data.codes.includes(code) && data.cart !== input.cart);
    if (input.codes.some(taken)) return { codes: input.codes.map((code) => ({ code, ok: false, reason: "used_up", message: "This code has been used up." })), answer: null };
    // The same codes again keep the cart's hold.
    const mine = items.find(({ data }) => data.cart === input.cart && String(data.codes) === String(input.codes));
    const ref = mine?.data.ref ?? "h_" + crypto.randomUUID().replaceAll("-", "");
    if (input.hold && !mine) await ctx.storage.holds.put(input.cart + ":" + input.codes, { cart: input.cart, codes: input.codes, ref, until: new Date(Date.now() + 3600000).toISOString() });
    return { codes: input.codes.map((code) => ({ code, ok: true, off: String(input.lines.reduce((sum, line) => sum + Number(off(line)), 0)), freeShipping: false })),
      answer: { from: "dinkus-coupons", ...(input.hold ? { ref } : {}), codes: input.codes, lines: input.lines.map((line) => ({ item: line.item, price: line.price, qty: line.quantity, off: off(line) })) } };
  } },
  "checkout/release": { handler: async ({ input }, ctx) => {
    const { items } = await ctx.storage.holds.query({ where: { cart: input.cart } });
    await ctx.storage.holds.deleteMany(items.map((item) => item.id));
    return { released: items.length };
  } },
} };`;

const built = (descriptor, id) => ({ ...descriptor, id, options: {}, code: readFileSync(descriptor.entrypoint, "utf8") });
/** Tax and Coupons under their Registry ids, as `sandboxed: [...]` takes them. */
export const taxPlugin = taxDir ? built(await pairedTaxDescriptor(taxDir), TAX) : {
  id: TAX, version: "0.0.1", options: {}, capabilities: [], allowedHosts: [], hooks: [], code: TAX_CODE,
  storage: { answers: { indexes: ["at"] } }, routes: [post("checkout/answer")],
};
export const couponsPlugin = couponsDir ? built(await pairedCouponsDescriptor(couponsDir), COUPONS) : {
  id: COUPONS, version: "0.0.1", options: {}, capabilities: [], allowedHosts: [], hooks: [], code: COUPONS_CODE,
  storage: { holds: { indexes: ["cart", "until"] } }, routes: [post("checkout/answer"), post("checkout/release")],
};
const commercePlugin = built(await pairedCommerceDescriptor(commerceDir, COMMERCE), COMMERCE);
const payments = await pinnedPlugin("payments");
const [paymentsDescriptor] = await pairedHostPlugins({});
const PAYMENTS = paymentsDescriptor.id;
const paymentsPlugin = built(paymentsDescriptor, PAYMENTS);
const { fakeStripe, TEST_KEY } = await import(pathToFileURL(join(payments.dir, "tests/helpers/fake-stripe.ts")).href);

/** A plugin's Registry bundle where an install leaves it, and its active `_plugin_state` row. */
async function installFromRegistry(db, storage, plugin, slug) {
  const { id, version, capabilities, allowedHosts, storage: collections, routes, hooks, code, adminPages: pages = [], settingsSchema } = plugin;
  const files = { "manifest.json": JSON.stringify({ id, version, capabilities, allowedHosts, storage: collections, routes, hooks, admin: { pages, ...(settingsSchema ? { settingsSchema } : {}) } }), "backend.js": code };
  for (const [name, text] of Object.entries(files)) {
    await storage.upload({ key: `registry/${id}/${version}/${name}`, body: Buffer.from(text), contentType: "application/octet-stream" });
  }
  const now = new Date().toISOString();
  await db.insertInto("_plugin_state").values({
    plugin_id: id, version, status: "active", source: "registry", installed_at: now, activated_at: now,
    registry_publisher_did: "did:plc:ekk4pjmkh3k3ql2kfoex3qt4", registry_slug: slug,
  }).execute();
}

/**
 * Opens the store with `mounts` in its config, Commerce and `installs` ([plugin, slug]) installed from the Registry, one
 * $80 and one $15 product for sale, $5 flat shipping, and the owner's Stripe key saved in Payments.
 */
export async function openStore({ mounts = [], installs = [] }) {
  const dir = mkdtempSync(join(tmpdir(), "addons-store-"));
  const media = join(dir, "media");
  mkdirSync(media);
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  const charged = [];
  /** Every private route the sandbox ran, in order: the final effect, past every check the store and EmDash make. */
  const ran = [];
  /** Lets a test step in just before the sandbox runs a private call, by its name in `ran`, and what it returns, just after. */
  const before = new Map();
  let runner;
  let db;

  const url = `file:${join(dir, "store.db")}`;
  store.entries.push(...mounts);
  store.loader = emdashLoader();
  store.createDialect = () => createDialect({ url });
  store.createStorage = () => createStorage({ directory: media, baseUrl: "/media" });
  store.createSandboxRunner = (options) => {
    runner = createSandboxRunner(options);
    assert.equal(runner.isAvailable(), true, "workerd runs here");
    const load = runner.load.bind(runner);
    runner.load = async (manifest, code) => {
      const plugin = await load(manifest, code);
      const invokeRoute = plugin.invokeRoute.bind(plugin);
      plugin.invokeRoute = async (route, input, ...rest) => {
        const call = route === "checkout/answer" && input?.hold ? "hold" : route.replace(/^checkout\//u, "");
        const step = before.get(call);
        before.delete(call);
        const then = await step?.();
        ran.push({ id: manifest.id, call });
        const answer = await invokeRoute(route, input, ...rest);
        await then?.();
        return answer;
      };
      return plugin;
    };
    return runner;
  };
  Object.assign(store.config, {
    database: { entrypoint: "addons-store", type: "sqlite", config: { url } },
    storage: { entrypoint: "addons-store", config: {} },
    siteUrl: ORIGIN,
    registry: "https://registry.example.test",
  });

  process.env.EMDASH_SITE_URL = ORIGIN;
  process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${randomBytes(32).toString("base64url")}`;
  const stripe = fakeStripe();
  const egress = await import("emdash/internal/egress/testing");
  const priorTransport = egress.setDefaultHostTransport(egress.createFetchHostTransport());
  const priorResolver = egress.setDefaultDnsResolver(async () => ["104.16.0.1"]);
  globalThis.fetch = async (input, init) => {
    const target = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (target.hostname === "127.0.0.1") return realFetch(input, init);
    // EmDash looks a plugin's host up before each call, to refuse private addresses.
    if (target.hostname === "cloudflare-dns.com") return Response.json({ Status: 0, Answer: target.searchParams.get("type") === "A" ? [{ type: 1, data: "104.16.0.1" }] : [] });
    if (target.hostname !== "api.stripe.com") throw new Error(`the store reached ${target.origin}`);
    const pages = stripe.sessions.size, answer = await stripe.fetch(input, init);
    if (stripe.sessions.size > pages) charged.push({ currency: "USD", minor: String([...stripe.sessions.values()].at(-1).amount_total) });
    return answer;
  };

  const close = async () => {
    await runner?.terminateAll();
    await db?.destroy().catch(() => {});
    globalThis.fetch = realFetch;
    egress.setDefaultHostTransport(priorTransport);
    egress.setDefaultDnsResolver(priorResolver);
    for (const name of ["EMDASH_SITE_URL", "EMDASH_ENCRYPTION_KEY"]) {
      if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name];
    }
    rmSync(dir, { recursive: true, force: true });
  };

  try {
    const runtime = await withEmDashRuntime((live) => live);
    db = runtime.db;
    for (const [plugin, slug] of [[commercePlugin, "dinkus-commerce"], [paymentsPlugin, "dinkus-payments"], ...installs]) await installFromRegistry(db, store.createStorage(), plugin, slug);
    // Every install, enable and disable moves this on, so a server that checks reads the rows again.
    let generation = 1000;
    const moveOn = () => {
      const value = String(++generation);
      return db.insertInto("options").values({ name: "emdash:plugins:generation", value, revision: crypto.randomUUID() })
        .onConflict((row) => row.column("name").doUpdateSet({ value })).execute();
    };
    await moveOn();
    await runtime.refreshPluginState();
    const inStore = (run) => withEmDashRuntime(run);
    const commerce = (path, body) => inStore((live) => callCommerceRoute(live, COMMERCE, ORIGIN, path, body));
    const collection = (id, name, indexes = []) => new PluginStorageRepository(db, id, name, indexes);

    await ensureCommerceStorageIndexes(db, COMMERCE, commercePlugin.storage);
    await saveMerchantStoreSettings(createSettingsAccess(new OptionsRepository(db), COMMERCE),
      { expectedRevision: null, storeCountry: "US", shippingCountries: ["US"], requirePhoneNumber: false });
    const items = {};
    for (const [name, regular] of [["boots", "80.00"], ["mug", "15.00"]]) {
      const { catalogItemId } = await commerce("catalog", { op: "create", commandId: `add-${name}`, name, sku: name.toUpperCase(), entryId: `entry-${name}` });
      await commerce("catalog", { op: "prices", catalogItemId, regular, sale: "", stockStatus: "in-stock" });
      await commerce("catalog-items/set-on-sale", { entryId: `entry-${name}`, onSale: true });
      items[name] = catalogItemId;
    }
    const settings = createSettingsAccess(new OptionsRepository(db), COMMERCE, commercePlugin.settingsSchema);
    await settings.set("shippingRate", { configurationId: "flat", revision: 1, mode: "flat", name: "Shipping", amount: { currency: "USD", minor: "500" } });
    await inStore((live) => callCommerceRoute(live, PAYMENTS, ORIGIN, "admin", { type: "form_submit", page: "/status", action_id: "save_stripe_key", values: { stripeKey: TEST_KEY } }));
    /** The payments' share of the store's one-minute timer. The first one binds the account, and Commerce prices shipping from then on. */
    const storeHost = createStoreHost({ emdashScheduled: async () => {}, withEmDashRuntime });
    const minute = () => storeHost.scheduled({}, {}, { waitUntil: () => {} });
    await minute();

    // The owner's own set-up in the real plugins: 7.25% typed for New York, and 10% off with either code.
    if (taxDir) await createSettingsAccess(new OptionsRepository(db), TAX).set("states", { NY: { official: false, rate: RATE, shipping: false } });
    if (couponsDir) {
      for (const terms of [{ code: CODE }, { code: ONE_USE, limit: "1" }]) {
        const saved = await inStore((live) => callCommerceRoute(live, COUPONS, ORIGIN, "tools/save", { discount: "percent", percent: "10", ...terms }));
        assert.equal(saved.saved, true, JSON.stringify(saved));
      }
    }
    ran.length = 0;

    const locals = { emdash: {
      getPluginRouteMeta: runtime.getPluginRouteMeta.bind(runtime),
      getRuntimePluginSettingsSchema: runtime.getRuntimePluginSettingsSchema.bind(runtime),
      handlePublicPluginApiRoute: (id, method, path, request) => inStore(async (live) => live.getPluginRouteMeta(id, path)?.public
        ? live.handlePluginApiRoute(id, method, path, request)
        : { success: false, error: { code: "NOT_FOUND", message: "not found" } }),
    } };
    /** One browser's cookies, optionally holding someone's cart key and the name of their hold. */
    const visitor = (key, hold) => {
      const jar = new Map([...(key ? [[CART_COOKIE, key]] : []), ...(hold ? [[HOLD_COOKIE, hold]] : [])]);
      const page = new URL("/checkout", ORIGIN);
      return { locals, url: page, request: new Request(page, { headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } }),
        cookies: { get: (name) => jar.has(name) ? { value: jar.get(name) } : undefined, set: (name, value) => { jar.set(name, value); } } };
    };
    /** A visitor with one pair of boots and two mugs: $110.00. */
    const shopper = async () => {
      const ctx = visitor();
      for (const [name, quantity] of [["boots", 1], ["mug", 2]]) {
        const added = await addToServerCart(ctx, { catalogItemId: items[name], quantity });
        assert.equal(added.ok, true, JSON.stringify(added));
      }
      return ctx;
    };
    /** The cart as the checkout page shows it. */
    const look = (ctx) => loadServerCartPage(ctx, true);
    /** What starter/src/pages/checkout/index.astro does with Pay, in its order. `reviewToken`: the cart the form was drawn from, when that was an earlier one. */
    const pay = async (ctx, codes = [CODE], { contact = CONTACT, reviewToken } = {}) => {
      const page = await look(ctx);
      await releaseUnpaidCoupons(ctx);
      const tax = await checkTax(ctx, page, contact);
      const coupons = tax.kind === "unavailable" ? null : await checkCoupons(ctx, page, codes, EMAIL, true);
      const started = tax.kind === "unavailable" || !coupons.ok ? null : await startServerCheckout(ctx, contact, {
        reviewToken: reviewToken ?? page.reviewToken ?? "", held: coupons.held,
        addons: [...(coupons.answer ? [coupons.answer] : []), ...(tax.kind === "answer" ? [tax.answer] : [])],
        binding: {
          expectedAttemptId: page.paymentHeld && page.result.ok ? page.result.checkout.attemptId : null,
          expectedCartVersion: page.result.ok ? page.result.cart.version : null,
          idempotencyKey: `pay-${page.cartId ?? "cart"}-${page.result.ok ? (page.result.cart.version ?? "v0") : "v0"}`,
        },
      });
      const read = started?.ok ? await readServerCart(ctx) : null;
      return { page, tax, coupons, started, pricing: read?.checkout.pricing };
    };
    const addonRan = () => ran.filter(({ id }) => id === TAX || id === COUPONS).map(({ id, call }) => `${id === TAX ? "tax" : "coupons"} ${call}`);
    /** Coupons' and Tax's whole storage, to show that nothing in it changed. */
    const addonRows = async () => (await db.selectFrom("_plugin_storage").select(["plugin_id", "collection", "id", "data"])
      .where("plugin_id", "in", [TAX, COUPONS]).orderBy("plugin_id").orderBy("collection").orderBy("id").execute()).map((row) => JSON.stringify(row));

    return {
      runtime, charged, stripe, before, visitor, shopper, look, pay, minute, addonRan, addonRows, close,
      continuePayment: continueServerCheckout,
      /** The page a shopper comes back to, which asks what became of the payment. */
      comeBack: (ctx) => loadCheckoutReturn({ ...ctx, url: new URL("/checkout/success", ORIGIN) }),
      setQuantity: (ctx, name, quantity) => setServerCartQuantity(ctx, items[name], quantity),
      orders: async () => (await collection(COMMERCE, "orders").query({ limit: 100 })).items.map(({ data }) => data.paidOrder),
      couponBoxOn: async () => (await couponBoxOn(false)).on,
      /** Pay in the store's version before template-store#282: it held uses for the cart itself, and no browser kept their name. */
      payAsBefore: async (ctx, codes) => {
        const page = await look(ctx), lines = await couponLines(page, { runtime: locals.emdash, request: ctx.request });
        const { answer } = await askCoupons(ORIGIN, { cart: page.cartId, email: EMAIL, codes, lines, hold: true });
        return startServerCheckout(ctx, CONTACT, { reviewToken: page.reviewToken, held: null, addons: [answer] });
      },
      /** Checks codes for the visitor's cart as Pay does, holding a use, which their browser remembers. */
      holdCodes: async (ctx, codes) => {
        const checked = await checkCoupons(ctx, await look(ctx), codes, EMAIL, true);
        if (checked.held) rememberHold(ctx, checked.held);
        return checked;
      },
      /** What the store does about the hold this browser remembers, once a checkout may be over. */
      giveBack: (ctx) => releaseUnpaidCoupons(ctx),
      giveBackAs: (held) => releaseCoupons(ORIGIN, held),
      /** Gives that hold back, whatever became of the checkout. */
      release: async (ctx) => { const hold = ctx.cookies.get(HOLD_COOKIE)?.value; if (hold) await releaseCoupons(ORIGIN, hold); },
      holds: () => collection(COUPONS, "holds", ["until"]).count({ until: { gt: new Date().toISOString() } }),
      /** An hour passes for every hold there is. */
      lapse: async () => {
        const holds = collection(COUPONS, "holds");
        for (const { id, data } of (await holds.query({ limit: 100 })).items) await holds.put(id, { ...data, until: new Date(0).toISOString() });
      },
      forget: () => { ran.length = 0; charged.length = 0; },
      row: async (id) => ({ ...await db.selectFrom("_plugin_state").select(["plugin_id", "source", "status"]).where("plugin_id", "=", id).executeTakeFirst() }),
      /** Changes a row as another server or isolate does: this one's runtime has not looked again yet. */
      setRow: async (id, change) => {
        await db.updateTable("_plugin_state").set(change).where("plugin_id", "=", id).execute();
        await moveOn();
      },
      /** Lets a cart's 30 days run out in Commerce's own record, which ends its key (commerce-cart-key-expiry-20261125). */
      expireCart: async (ctx) => {
        const keyId = ctx.cookies.get(CART_COOKIE).value.split(".")[0];
        const key = await collection(COMMERCE, "checkout_guest_capabilities").get(keyId);
        const carts = collection(COMMERCE, "checkout_carts", ["cartExpires"]);
        const cart = await carts.get(key.cartId);
        await carts.put(key.cartId, { ...cart, cartExpires: "1" });
      },
      /** The sandboxed plugins this runtime holds in memory, by id. */
      inMemory: () => [...runtime.sandboxedPlugins.keys()].map((key) => key.slice(0, key.lastIndexOf(":"))),
      /** Whether EmDash itself would still send `id` a private POST: the store's lookup is then all that stands between. */
      wouldRun: (id) => { const meta = runtime.getPluginRouteMeta(id, "checkout/answer"); return meta?.public === false && meta.methods.includes("POST"); },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
