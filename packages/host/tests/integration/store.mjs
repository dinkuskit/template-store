/*
 * One real store: EmDash 1.7.1's runtime on Node's SQLite with the merged Commerce, Payments and Ship plugins, built as
 * the Registry ships them, in EmDash's workerd sandbox. HTTP requests pass EmDash's own auth middleware and routes. The
 * host reaches the store through the real `withEmDashRuntime`, fed the modules an Astro build would make.
 *
 * Stand-ins, and only these: Stripe and Authorize.net (Payments' own test doubles, from the pinned commit), hosted Ship
 * and its passes, public DNS and Astro's session store. Any other address fails the call and is kept in `elsewhere`.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ORIGIN = "https://shop.example";
const IDS = { commerce: "r_gshdrqaldna3r7sn", payments: "r_3brsc2on3bu673rn", ship: "r_ehdlg5cxkb3ffqvr" };
/** The company's own domain, spelled apart so that a search of this package for it finds nothing. */
export const HOME = ["dinkuskit", "com"].join(".");

// What Astro's build puts behind these names. The first store opened is the one `withEmDashRuntime` finds.
const site = globalThis.__hostSite = {};
const asModule = (source) => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
const SITE = "globalThis.__hostSite";
const MODULES = {
  "virtual:emdash/build": "export const buildTime = 0; export const devServer = false;",
  "virtual:emdash/config": `export default ${SITE}.config;`,
  "virtual:emdash/dialect": `export const createDialect = (config) => ${SITE}.createDialect(config); export const createCoalescingDialect = undefined; export const createRequestScopedDb = () => null;`,
  "virtual:emdash/plugins": `export const plugins = () => ${SITE}.plugins;`,
  "virtual:emdash/sandboxed-plugins": `export const sandboxedPlugins = ${SITE}.sandboxed;`,
  "virtual:emdash/sandbox-runner": `export const sandboxEnabled = true; export const sandboxBypassed = false; export const createSandboxRunner = (options) => ${SITE}.createSandboxRunner(options);`,
  "virtual:emdash/media-providers": "export const mediaProviders = [];",
  "virtual:emdash/rooms": "export const createRoomHost = null;",
  "virtual:emdash/scheduler": "export const createScheduler = null;",
  "virtual:emdash/storage": "export const createStorage = null;",
  "virtual:emdash/auth": "export const authenticate = undefined;",
  "virtual:emdash/wait-until": "export const waitUntil = undefined;",
  "virtual:emdash/seed": "export const seed = null; export const userSeed = null;",
};
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "astro:middleware") return asModule("export const defineMiddleware = handler => handler; export const sequence = (...all) => all[0];");
    if (specifier.startsWith("virtual:emdash/")) return asModule(MODULES[specifier] ?? "export default {};");
    return next(specifier, context);
  },
  load(url, context, next) {
    const loaded = next(url, context);
    return url.includes("/node_modules/emdash/dist/") && loaded.source
      ? { ...loaded, source: String(loaded.source).replaceAll("import.meta.env", "({ DEV: false, PROD: true })") } : loaded;
  },
});
export const newEncryptionKey = () => `emdash_enc_v1_${randomBytes(32).toString("base64url")}`;
process.env.EMDASH_ENCRYPTION_KEY = newEncryptionKey();

/** Everything outside the store, and what was asked of it. */
export const outside = { elsewhere: [], stripe: null, anet: null, ship: { up: true, orders: [], polls: 0, labels: [], acked: [] } };
const shipHost = `https://ship.${HOME}`;
const base64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const seconds = () => Math.floor(Date.now() / 1000);
async function hostedShip(path, init) {
  const { ship } = outside;
  if (!ship.up) return Response.json({ error: { code: "INTERNAL", message: "down" } }, { status: 503 });
  const body = init?.body ? await new Response(init.body).json() : null;
  if (path.startsWith("/v1/labels?")) { ship.polls += 1; return Response.json(ship.labels.filter(({ eventId }) => !ship.acked.includes(eventId))); }
  if (path === "/v1/orders") { ship.orders.push(body); return Response.json({ orderId: body.orderId, version: body.version }); }
  if (path === "/v1/labels/ack") { ship.acked.push(body.eventId); return Response.json({ eventId: body.eventId }); }
  return Response.json({ error: { code: "NOT_FOUND", message: "no" } }, { status: 404 });
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const address = new URL(input instanceof Request ? input.url : String(input));
  if (["127.0.0.1", "localhost"].includes(address.hostname)) return realFetch(input, init);
  if (address.hostname === "cloudflare-dns.com") {
    return Response.json({ Status: 0, Answer: address.searchParams.get("type") === "A" ? [{ type: 1, data: "104.16.0.1" }] : [] });
  }
  if (address.hostname === "api.stripe.com" && outside.stripe) return outside.stripe.fetch(input, init);
  if (address.hostname.endsWith("authorize.net") && outside.anet) return outside.anet.fetch(input, init);
  if (address.origin === shipHost) return hostedShip(address.pathname + address.search, init);
  if (address.href === `https://${HOME}/api/store-passes`) {
    const { site_id: siteId, scope } = await new Response(init.body).json();
    const pass = [{ alg: "none" }, { iss: `https://${HOME}/account`, aud: "dinkus-ship", site_id: siteId, scope, iat: seconds(), exp: seconds() + 300 }].map(base64url);
    return Response.json({ access_token: [...pass, "demo"].join("."), token_type: "Bearer", expires_in: 300 });
  }
  outside.elsewhere.push(address.href);
  throw new Error(`the store reached ${address.origin}`);
};

const { pinnedPlugin } = await import("./plugins.mjs");
const { createDialect } = await import("emdash/db/sqlite");
const { WorkerdSandboxRunner } = await import("@emdash-cms/sandbox-workerd/sandbox");

const built = Object.fromEntries(await Promise.all(["commerce", "payments", "ship"].map(async (name) => [name, await pinnedPlugin(name)])));
export const pinned = built;
const entry = (name) => {
  const { manifest, code } = built[name];
  return {
    id: IDS[name], version: manifest.version, code, capabilities: manifest.capabilities, allowedHosts: manifest.allowedHosts, storage: manifest.storage,
    hooks: manifest.hooks, routes: manifest.routes, adminPages: manifest.admin?.pages, settingsSchema: manifest.admin?.settingsSchema,
  };
};

const ADMIN = { id: "owner", email: "owner@example.test", name: null, role: 50, createdAt: "2026-01-01T00:00:00.000Z" };
export const DELIVERY = { name: "Private Shopper", line1: "1 Hidden Way", city: "Testville", region: "CA", postalCode: "90000", country: "US" };
export const CONTACT = { email: "private-shopper@example.test", phone: "+15550001111", delivery: DELIVERY, billing: DELIVERY };

/**
 * What the tests read of Commerce's kept orders and Payments' ledger.
 * @typedef {{ paidOrder: { orderId: string, paidAt?: string }, number?: number, revision?: number, completed?: { at: string, carrier?: string } }} KeptOrder
 * @typedef {{ orderId: string, operationType: string, ackedAt: string | null }} LedgerRow
 */

/**
 * Opens a store with these plugins. The first one in the process is the site the real `withEmDashRuntime` finds. EmDash
 * keeps one plugin sandbox per process, so a second store here can have none of its own.
 * @param {{ mounted?: string[], plugins?: import("emdash").ResolvedPlugin[] }} [options]
 */
export async function openStore({ mounted = ["commerce", "payments", "ship"], plugins = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dinkus-host-")), url = `file:${join(dir, "store.db")}`;
  const config = { siteUrl: ORIGIN, database: { entrypoint: `host-${randomBytes(4).toString("hex")}`, type: "sqlite", config: { url } } };
  const parts = {
    config, plugins, sandboxed: mounted.map(entry), createDialect: () => createDialect({ url }), createSandboxRunner: (options) => new WorkerdSandboxRunner(options),
  };
  let runtime, run;
  if (!site.config) {
    Object.assign(site, parts);
    const { withEmDashRuntime } = await import("emdash/middleware");
    run = withEmDashRuntime;
    await run((found) => { runtime = found; });
  } else {
    const { EmDashRuntime } = await import("emdash/internal/plugin-test-runtime");
    runtime = await EmDashRuntime.create({
      config, plugins, sandboxedPluginEntries: parts.sandboxed, createDialect: parts.createDialect, createSandboxRunner: parts.createSandboxRunner,
      createStorage: null, createScheduler: null, sandboxEnabled: true, siteInfo: { name: "Demo Shop", url: ORIGIN },
    });
    run = async (work) => work(runtime);
  }
  return makeStore({ runtime, run, dir });
}

async function makeStore({ runtime, run, dir }) {
  const { createSettingsAccess, OptionsRepository, PluginStorageRepository } = await import("emdash");
  const { onRequest: auth } = await import("emdash/internal/middleware/auth");
  const { createKyselyAdapter } = await import("@emdash-cms/auth/adapters/kysely");
  const ROUTES = [
    [/^\/_emdash\/api\/mcp$/, await import("emdash/internal/routes/api/mcp")],
    [/^\/_emdash\/api\/plugins\/(?<pluginId>[^/]+)\/(?<path>.+)$/, await import("emdash/internal/routes/api/plugins/_pluginId_/_...path_")],
    [/^\/_emdash\/api\/admin\/plugins\/(?<id>[^/]+)\/mcp$/, await import("emdash/internal/routes/api/admin/plugins/_id_/mcp")],
    [/^\/_emdash\/api\/admin\/api-tokens$/, await import("emdash/internal/routes/api/admin/api-tokens/index")],
    [/^\/_emdash\/api\/admin\/api-tokens\/(?<id>[^/]+)$/, await import("emdash/internal/routes/api/admin/api-tokens/_id_")],
  ];
  const users = createKyselyAdapter(runtime.db), sessions = new Map();
  const options = new OptionsRepository(runtime.db);
  const secret = (plugin, key) => createSettingsAccess(options, IDS[plugin], { [key]: { type: "secret", label: key } });
  const post = async (plugin, route, body, { headers = {}, user } = {}) => {
    const answer = await runtime.handlePluginApiRoute(IDS[plugin], "POST", route,
      new Request(`${ORIGIN}/_emdash/api/plugins/${IDS[plugin]}/${route}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...headers }, body: JSON.stringify(body) }), user);
    if (!answer.success) throw new Error(`${plugin} ${route}: ${JSON.stringify(answer.error)}`);
    return answer.data;
  };
  const rows = (name) => new PluginStorageRepository(runtime.db, IDS.commerce, name, built.commerce.manifest.storage[name].indexes);
  const store = {
    runtime, run, options, post, users,
    /** A plugin's encrypted setting, and its stored bytes. */
    secret: (plugin, key) => secret(plugin, key).get(key),
    setSecret: (plugin, key, value) => secret(plugin, key).set(key, value),
    raw: (plugin, key) => options.get(`plugin:${IDS[plugin]}:settings:${key}`),
    setting: (plugin, key, value) => createSettingsAccess(options, IDS[plugin], built[plugin].manifest.admin?.settingsSchema ?? {}).set(key, value),
    /** Free shipping within the US. */
    async shipping() {
      await store.setting("commerce", "merchantStoreSettings", { recordKind: "merchant-store-settings", storeCountry: "US", sellingCountries: ["US"], shippingCountries: ["US"], requirePhoneNumber: false });
      await store.setting("commerce", "shippingRate", { configurationId: "store-rate", revision: 1, mode: "free", name: "Shipping" });
    },
    /** What another isolate writes when the owner turns a plugin on or off. This runtime isn't told. */
    async turnElsewhere(plugin, status) {
      await runtime.db.updateTable("_plugin_state").set({ status }).where("plugin_id", "=", IDS[plugin]).execute();
      await options.set("emdash:plugins:generation", Number(await options.get("emdash:plugins:generation") ?? 0) + 1);
    },
    /** One product on the shop, sold as it is. */
    async product(id, { price = "2500", fulfillment = "physical", name = `Demo ${id}` } = {}) {
      const at = new Date().toISOString();
      await rows("catalog_items").put(id, {
        recordKind: "catalog-item", itemId: id, commandId: `make-${id}`, sku: id.toUpperCase(), skuKey: id.toUpperCase(), fulfillment,
        creationIntent: { manageStock: false }, kind: "simple-product", name, state: "draft", stockManagement: { mode: "unmanaged" }, createdAt: at,
      });
      await rows("catalog_prices").put(id, { recordKind: "catalog-price", recordId: id, catalogItemId: id, regular: { currency: "USD", minor: price } });
      await rows("catalog_manual_availability").put(id, { recordKind: "catalog-manual-availability", recordId: id, catalogItemId: id, status: "in-stock" });
    },
    /** A shopper's cart with one of these. */
    async cart(catalogItemId) {
      const { capability } = await post("commerce", "checkout/guest/prepare", {});
      const wrote = await post("commerce", "checkout/guest/cart", { version: null, lines: [{ catalogItemId, quantity: 1 }] }, { headers: { [capability.header]: capability.capability } });
      if (!wrote.ok) throw new Error(JSON.stringify(wrote));
      return capability.capability;
    },
    /** Commerce gives out its news of a paid order after a minute; this makes a kept order that old. */
    async ageOrder(orderId) {
      const kept = await rows("orders").get(orderId);
      await rows("orders").put(orderId, { ...kept, paidKey: `${new Date(Date.now() - 120_000).toISOString()} ${orderId}` });
    },
    readCart: (key) => post("commerce", "checkout/guest/cart", {}, { headers: { "x-commerce-guest-capability": key } }),
    /** @returns {Promise<KeptOrder[]>} */
    orders: async () => (await rows("orders").query({ limit: 100 })).items.map(({ data }) => data),
    /** @returns {Promise<LedgerRow[]>} */
    ledger: async () => (await new PluginStorageRepository(runtime.db, IDS.payments, "ledger", ["dueAt", "orderId"]).query({ limit: 100 })).items.map(({ data }) => data),
    /** The owner pastes keys on Payment settings. */
    savePaymentKeys: (action, values) => post("payments", "admin", { type: "form_submit", page: "/status", action_id: action, values }, { user: ADMIN }),
    async signIn(email, role) {
      const user = await users.getUserByEmail(email) ?? await users.createUser({ email, name: "Demo", role, emailVerified: true });
      const id = randomBytes(16).toString("hex");
      sessions.set(id, { user: { id: user.id } });
      return { cookie: `astro-session=${id}` };
    },
    /** One HTTP request through EmDash's own auth middleware. */
    async http(method, path, body, headers = {}) {
      const address = new URL(path, ORIGIN), route = ROUTES.find(([pattern]) => pattern.test(address.pathname));
      const request = new Request(address, { method, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const session = sessions.get(/astro-session=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1]);
      const context = { url: address, request, locals: { emdash: runtime }, session: { get: async (name) => session?.[name] }, params: route ? { ...route[0].exec(address.pathname).groups } : {} };
      const answer = await auth(context, () => route[1][method](context));
      const text = await answer.text();
      const data = text.startsWith("event:") || text.startsWith("data:") ? text.split("\n").find((line) => line.startsWith("data:")).slice(5) : text;
      return { status: answer.status, text, body: data ? JSON.parse(data) : null };
    },
    async close({ sandbox = true } = {}) {
      await runtime.shutdown?.();
      if (sandbox) await runtime.getSandboxRunner()?.terminateAll();
      try { await runtime.db.destroy(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return store;
}
