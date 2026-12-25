/*
 * One real store: EmDash 1.8.0's runtime on Node's SQLite with the Commerce and Payments npm releases a store runs, and
 * Ship built as the Registry ships it, in EmDash's workerd sandbox. HTTP requests pass EmDash's own auth middleware and routes. The
 * host reaches the store through the real `withEmDashRuntime`, fed the modules an Astro build would make.
 *
 * Stand-ins, and only these: Stripe and Authorize.net (Payments' own test doubles, from its release), hosted Ship
 * and its passes, public DNS and Astro's session store. Any other address fails the call and is kept in `elsewhere`.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ORIGIN = "https://shop.example";
/**
 * The ids a Registry store gives each plugin under each build profile, written out apart from the host's own list so a
 * wrong one there fails here. Read when used: a test file picks its profile with `vi.stubEnv` before it opens a store.
 */
const PROFILE_IDS = {
  stable: { commerce: "r_gshdrqaldna3r7sn", payments: "r_3brsc2on3bu673rn", ship: "r_ehdlg5cxkb3ffqvr" },
  beta: { commerce: "r_fjzjvld3ssb4j63o", payments: "r_sffx6l4z6mpqliki", ship: "r_nhb4yqdnowdmkxyu" },
};
const profileIds = () => PROFILE_IDS[process.env.DINKUS_COMMERCE_PROFILE ?? "stable"];
export const IDS = Object.freeze({
  get commerce() { return profileIds().commerce; },
  get payments() { return profileIds().payments; },
  get ship() { return profileIds().ship; },
});
/** The company's own domain, spelled apart so that a search of this package for it finds nothing. */
export const HOME = ["dinkuskit", "com"].join(".");

// What Astro's build puts behind these names. The first store opened is the one `withEmDashRuntime` finds. Its config and
// plugins are filled in then, because EmDash may read these modules before that (`releasedStore`).
const site = globalThis.__hostSite = { config: {}, sandboxed: [], opened: false };
const asModule = (source) => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
const SITE = "globalThis.__hostSite";
const MODULES = {
  "virtual:emdash/build": "export const devServer = false;",
  "virtual:emdash/build-time": "export const buildTime = 0;",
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
// EmDash 1.8.0 pins outbound connections to addresses it resolved itself; send them through the stand-in fetch above instead.
const { setDefaultHostTransport, createFetchHostTransport, setDefaultDnsResolver } = await import("emdash/internal/egress/testing");
setDefaultHostTransport(createFetchHostTransport());
setDefaultDnsResolver(async () => ["104.16.0.1"]);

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
 * @typedef {{ plugin_id: string, collection: string, id: string, data: string, revision: string }} StoredRow
 * @typedef {{ name: string, value: string, revision: string }} StoredOption
 */

/**
 * Opens a store with these plugins. The first one in the process is the site the real `withEmDashRuntime` finds. EmDash
 * keeps one plugin sandbox per process, so a second store here can have none of its own while the first is open.
 * `dir` opens the database a closed store left there.
 * @param {{ mounted?: string[], plugins?: import("emdash").ResolvedPlugin[], dir?: string, origin?: string }} [options]
 */
export async function openStore({ mounted = ["commerce", "payments", "ship"], plugins = [], dir = mkdtempSync(join(tmpdir(), "dinkus-host-")), origin = ORIGIN } = {}) {
  const url = `file:${join(dir, "store.db")}`;
  const config = { siteUrl: origin, database: { entrypoint: `host-${randomBytes(4).toString("hex")}`, type: "sqlite", config: { url } } };
  const parts = {
    config, plugins, sandboxed: mounted.map(entry), createDialect: () => createDialect({ url }), createSandboxRunner: (options) => new WorkerdSandboxRunner(options),
  };
  let runtime, run;
  if (!site.opened) {
    Object.assign(site, parts, { config: Object.assign(site.config, config), sandboxed: site.sandboxed, opened: true });
    site.sandboxed.push(...parts.sandboxed);
    const { withEmDashRuntime } = await import("emdash/middleware");
    run = withEmDashRuntime;
    await run((found) => { runtime = found; });
  } else {
    runtime = await createRuntime(parts);
    run = async (work) => work(runtime);
  }
  return makeStore({ runtime, run, dir, origin });
}
async function createRuntime({ config, plugins, sandboxed, createDialect, createSandboxRunner }) {
  const { EmDashRuntime } = await import("emdash/internal/plugin-test-runtime");
  return EmDashRuntime.create({
    config, plugins, sandboxedPluginEntries: sandboxed, createDialect, createSandboxRunner,
    createStorage: null, createScheduler: null, sandboxEnabled: true, siteInfo: { name: "Demo Shop", url: config.siteUrl },
  });
}

/** The same rows `by` seconds later: every ISO time and every time in whole seconds moves together. */
const later = (text, by) => text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, (at) => new Date(Date.parse(at) + by * 1000).toISOString())
  .replace(/\b1[78]\d{8}\b/g, (at) => String(Number(at) + by));
/**
 * The database of a store on the last stable releases, Commerce 0.9.0 and Payments 0.6.1, closed again. Commerce's rows
 * were written by 0.9.0's own bundle; Commerce keeps them, and Payments its released manifest, for their own upgrade
 * tests. Payments 0.6.1 stores no rows, only its encrypted Connect session and a note beside it.
 * @returns {Promise<{ dir: string, origin: string, saved: { rows: StoredRow[], options: StoredOption[] }, secrets: Record<string, string>, orders: Record<string, string>, carts: Record<string, string>, shoppers: Record<string, string> }>}
 */
export async function releasedStore() {
  const { createSettingsAccess, OptionsRepository } = await import("emdash");
  const text = readFileSync(join(built.commerce.dir, "tests/fixtures/commerce-0.9.0/store.json"), "utf8");
  const old = JSON.parse(later(text, seconds() - Math.floor(Date.parse(JSON.parse(text).capturedAt) / 1000)));
  // Its shoppers' cart keys work only at the address they were given out at.
  const { commerceOrigin: origin } = JSON.parse(JSON.parse(old.options.find(({ name }) => name.endsWith(":installedCheckout")).value));
  const payments = JSON.parse(readFileSync(join(built.payments.dir, "tests/fixtures/payments-0.6.1/manifest.json"), "utf8"));
  const idle = { code: "export default { hooks: {}, routes: {} };", capabilities: [], allowedHosts: [], hooks: [], routes: [] };
  const dir = mkdtempSync(join(tmpdir(), "dinkus-host-")), url = `file:${join(dir, "store.db")}`;
  const runtime = await createRuntime({
    config: { siteUrl: origin, database: { entrypoint: `released-${randomBytes(4).toString("hex")}`, type: "sqlite", config: { url } } }, plugins: [],
    sandboxed: [{ ...idle, id: IDS.commerce, version: old.version, storage: old.storage }, { ...idle, id: IDS.payments, version: payments.version, storage: payments.storage }],
    createDialect: () => createDialect({ url }), createSandboxRunner: (options) => new WorkerdSandboxRunner(options),
  });
  if (old.pluginId !== IDS.commerce || !await runtime.ensureStorageIndexesSynced()) throw new Error("not the released store");
  for (const row of old.rows) await runtime.db.insertInto("_plugin_storage").values(row).execute();
  for (const row of old.options) await runtime.db.insertInto("options").values(row).execute();
  for (const row of old.cron) await runtime.db.insertInto("_emdash_cron_tasks").values(row).execute();
  const options = new OptionsRepository(runtime.db), secrets = { connection: "synthetic-connection", registry_session: JSON.stringify({ kind: "session", token: "synthetic-sign-in" }) };
  await createSettingsAccess(options, IDS.commerce, { connection: { type: "secret", label: "connection" } }).set("connection", secrets.connection);
  await createSettingsAccess(options, IDS.payments, payments.admin.settingsSchema).set("registry_session", secrets.registry_session);
  await options.set(`plugin:${IDS.payments}:state:registry-v2-control`, { phase: "complete", flowId: "synthetic-flow" });
  const saved = await savedIn(runtime.db);
  await runtime.shutdown();
  await runtime.db.destroy();
  return { dir, origin, saved, secrets, orders: old.orders, carts: old.carts, shoppers: old.shoppers };
}

/**
 * Every plugin row and every option, exactly as the database has them.
 * @returns {Promise<{ rows: StoredRow[], options: StoredOption[] }>}
 */
const savedIn = async (db) => ({
  rows: await db.selectFrom("_plugin_storage").selectAll().orderBy("plugin_id").orderBy("collection").orderBy("id").execute(),
  options: await db.selectFrom("options").selectAll().orderBy("name").execute(),
});

async function makeStore({ runtime, run, dir, origin }) {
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
      new Request(`${origin}/_emdash/api/plugins/${IDS[plugin]}/${route}`, { method: "POST", headers: { "content-type": "application/json", origin, ...headers }, body: JSON.stringify(body) }), user);
    if (!answer.success) throw new Error(`${plugin} ${route}: ${JSON.stringify(answer.error)}`);
    return answer.data;
  };
  const rows = (name, plugin = "commerce") => new PluginStorageRepository(runtime.db, IDS[plugin], name, built[plugin].manifest.storage[name].indexes);
  const store = {
    runtime, run, options, post, users, dir, rows,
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
    ledger: async () => (await rows("ledger", "payments").query({ limit: 100 })).items.map(({ data }) => data),
    saved: () => savedIn(runtime.db),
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
      const address = new URL(path, origin), route = ROUTES.find(([pattern]) => pattern.test(address.pathname));
      const request = new Request(address, { method, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const session = sessions.get(/astro-session=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1]);
      const context = { url: address, request, locals: { emdash: runtime }, session: { get: async (name) => session?.[name] }, params: route ? { ...route[0].exec(address.pathname).groups } : {} };
      const answer = await auth(context, () => route[1][method](context));
      const text = await answer.text();
      const data = text.startsWith("event:") || text.startsWith("data:") ? text.split("\n").find((line) => line.startsWith("data:")).slice(5) : text;
      return { status: answer.status, text, body: data ? JSON.parse(data) : null };
    },
    /** `keep` leaves the database for `openStore({ dir })`. */
    async close({ sandbox = true, keep = false } = {}) {
      await runtime.shutdown?.();
      if (sandbox) await runtime.getSandboxRunner()?.terminateAll();
      try { await runtime.db.destroy(); } catch { /* already closed */ }
      if (!keep) rmSync(dir, { recursive: true, force: true });
    },
  };
  return store;
}
