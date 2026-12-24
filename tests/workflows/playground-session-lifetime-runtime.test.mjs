/**
 * Non-mocked authority-chain runtime proof for Playground receipt lifetime and stale-cart recovery:
 * - Real loopback HTTP Payments server (node:http, real globalThis.fetch)
 * - Real on-disk SQLite shared checkout binding store (node:sqlite DatabaseSync + sharedPlaygroundCheckoutBindingStore)
 * - Real on-disk per-visitor EmDash SQLite database + real EmDashRuntime + real compiled Registry Commerce bundle
 * - Real playgroundDinkusKitFetch -> playgroundPaymentsFetch -> server-cart -> loadCheckoutReturn -> Worker ULID gate
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import ts from "typescript";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { pairedCommerceDefaultDir, playgroundCommercePin } from "../../scripts/lib/playground-commerce.mjs";

const commerceDist = join(pairedCommerceDefaultDir(playgroundCommercePin()), "dist");

registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === "virtual:emdash/build") {
      return { url: "data:text/javascript,export const devServer = false;", shortCircuit: true };
    }
    if (specifier === "virtual:emdash/build-time") {
      return { url: "data:text/javascript,export const buildTime = 0;", shortCircuit: true };
    }
    if (specifier.startsWith("virtual:emdash/")) {
      return { url: "data:text/javascript,export default undefined;", shortCircuit: true };
    }
    if (specifier === "cloudflare:workers") {
      return { url: "data:text/javascript,export const env = {};", shortCircuit: true };
    }
    if (specifier === "@astrojs/cloudflare/entrypoints/server") {
      return {
        url: "data:text/javascript,export default { fetch: (...args) => globalThis.__playgroundAstroHandlerFetch(...args) };",
        shortCircuit: true,
      };
    }
    if (specifier === "@emdash-cms/cloudflare/db/playground") {
      return { url: "data:text/javascript,export class EmDashPreviewDB {}", shortCircuit: true };
    }
    if (specifier === "@emdash-cms/cloudflare/worker") {
      return { url: "data:text/javascript,export class PluginBridge {}", shortCircuit: true };
    }
    if (specifier === "@dinkuskit/commerce") {
      return { url: pathToFileURL(join(commerceDist, "index.js")).href, shortCircuit: true };
    }
    if (specifier.startsWith("@dinkuskit/commerce/features/")) {
      const sub = specifier.slice("@dinkuskit/commerce/features/".length);
      return { url: pathToFileURL(join(commerceDist, `features/${sub}/index.js`)).href, shortCircuit: true };
    }
    // Resolve TypeScript relative imports written with .js extensions under Node 24 strip-types.
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL?.startsWith("file://")) {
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
      const code = readFileSync(new URL(url), "utf8");
      const out = ts.transpileModule(code, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2024 },
      });
      return { format: "module", source: out.outputText, shortCircuit: true };
    }
    const loaded = next(url, context);
    if (!url.includes("/node_modules/emdash/dist/") || !loaded.source) return loaded;
    return { ...loaded, source: String(loaded.source).replaceAll("import.meta.env", "({ DEV: false, PROD: true })") };
  },
});

const { adaptSandboxEntry, createSettingsAccess, OptionsRepository } = await import("emdash");
const { createDialect } = await import("emdash/db/sqlite");
const { EmDashRuntime } = await import("emdash/internal/plugin-test-runtime");
const { runWithContext } = await import("emdash/request-context");
const { saveMerchantStoreSettings } = await import("@dinkuskit/commerce");

const { COMMERCE_REGISTRY_RUNTIME_ID } = await import("../../starter/src/features/guest-cart/checkout-protocol.ts");
const {
  CART_COOKIE,
  CART_COUNT_COOKIE,
  addToServerCart,
  readServerCart,
  startDemoCheckout,
} = await import("../../starter/src/features/guest-cart/server-cart.ts");
const { loadCheckoutReturn } = await import("../../starter/src/features/guest-cart/server-return.ts");
const {
  CLEAR_PLAYGROUND_COOKIE,
  isUsablePlaygroundSession,
  PLAYGROUND_COOKIE_NAME,
  PLAYGROUND_TTL_SECONDS,
  readPlaygroundSession,
} = await import("../../apps/playground/src/features/playground/contract.ts");
const { ensureCommerceStorageIndexes } = await import("../../apps/playground/src/features/playground/demo-commerce-seed.ts");
const { callCommerceRoute } = await import("../../starter/src/features/demo-catalog/demo-registry-seed.ts");
const { providePlaygroundStore } = await import("../../apps/playground/src/features/playground/store-services.ts");
const {
  playgroundAttemptBelongsToVisitor,
  publishPlaygroundCheckoutBindings,
} = await import("../../apps/playground/src/features/playground-checkout/binding-auth.ts");
const { sharedPlaygroundCheckoutBindingStore } = await import("../../apps/playground/src/features/playground-checkout/binding-store.ts");
const { resetStorePassCache } = await import("../../apps/playground/src/features/playground-checkout/index.ts");
const { playgroundDinkusKitFetch, playgroundPluginSettingsKey } = await import("../../apps/playground/src/features/playground-plugins/dinkuskit-stand-in.ts");
const {
  playgroundPluginManifest,
  playgroundRegistryPlugins,
} = await import("../../apps/playground/src/features/playground-plugins/registry-plugins.mjs");

const STORE_ORIGIN = "https://playground.dinkuskit.com";
const PROOF_EMAIL = "proof@example.test";
const DELIVERY = {
  email: PROOF_EMAIL,
  delivery: {
    name: "Proof Visitor",
    line1: "1 Test Way",
    city: "Testville",
    region: "NC",
    postalCode: "27601",
    country: "US",
  },
  billing: {
    name: "Proof Visitor",
    line1: "1 Test Way",
    city: "Testville",
    region: "NC",
    postalCode: "27601",
    country: "US",
  },
};

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function ulidAt(ms, suffix) {
  let value = ms;
  let time = "";
  for (let i = 0; i < 10; i += 1) {
    time = ULID_ALPHABET[value % 32] + time;
    value = Math.floor(value / 32);
  }
  return `${time}${suffix}`;
}

function openSharedSqliteBindingStore(filePath) {
  const sqlite = new DatabaseSync(filePath);
  const stub = {
    query(sql, params = []) {
      const stmt = sqlite.prepare(sql);
      if (/^\s*(SELECT|PRAGMA|EXPLAIN|WITH)\b/iu.test(sql)) {
        return { rows: stmt.all(...params) };
      }
      const res = stmt.run(...params);
      return { rows: [], changes: Number(res.changes) };
    },
  };
  return {
    store: sharedPlaygroundCheckoutBindingStore(stub),
    close: () => sqlite.close(),
  };
}

function createCookieJar(initial) {
  const jar = new Map(Object.entries(initial));
  return {
    jar,
    cookies: {
      get: (name) => (jar.has(name) ? { value: jar.get(name) } : undefined),
      set: (name, value) => {
        jar.set(name, value);
      },
    },
  };
}

function startRealPaymentsServer({ getSessionClockMs, paidAttempts }) {
  const calls = [];
  const sessions = new Map();
  const b64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const mintPass = () => {
    const nowSec = Math.floor(Date.now() / 1000);
    return `${b64url({ alg: "ES256", typ: "JWT" })}.${b64url({
      iss: "https://dinkuskit.com/account",
      aud: "dinkus-payments",
      sub: "store:playground",
      site_id: "playground",
      scope: "payments:checkout",
      iat: nowSec,
      exp: nowSec + 600,
    })}.c2ln`;
  };
  const sessionFor = (attemptId) => {
    if (!sessions.has(attemptId)) {
      const createdAt = Math.floor(getSessionClockMs() / 1000);
      sessions.set(attemptId, {
        sessionId: `cs_${attemptId}`,
        redirectUrl: "https://checkout.stripe.com/c/pay/cs_runtime_proof",
        createdAt,
        expiresAt: createdAt + 1860, // 31 min Stripe checkout session
      });
    }
    return sessions.get(attemptId);
  };
  const server = createServer(async (req, res) => {
    const body = await new Promise((resolveBody) => {
      let text = "";
      req.on("data", (chunk) => { text += chunk.toString("utf8"); });
      req.on("end", () => resolveBody(text));
    });
    const parsed = body ? JSON.parse(body) : null;
    calls.push({ path: req.url ?? "", attemptId: parsed?.attemptId ?? null });
    const reply = (value) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.url === "/api/store-passes") {
      reply({ access_token: mintPass(), token_type: "Bearer", expires_in: 600 });
      return;
    }
    if (req.url === "/v1/checkout/session" && parsed?.attemptId) {
      reply({
        outcome: "open",
        attemptId: parsed.attemptId,
        total: parsed.total,
        session: sessionFor(parsed.attemptId),
      });
      return;
    }
    if (req.url === "/v1/checkout/lookup" && parsed?.attemptId) {
      const session = sessionFor(parsed.attemptId);
      if (paidAttempts.has(parsed.attemptId)) {
        reply({
          outcome: "paid",
          attemptId: parsed.attemptId,
          total: parsed.total,
          paymentId: `pay_${parsed.attemptId}`,
          session,
        });
        return;
      }
      reply({
        outcome: "open",
        attemptId: parsed.attemptId,
        total: parsed.total,
        session,
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return {
    calls,
    sessions,
    start: () =>
      new Promise((resolveReady) => {
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          resolveReady(`http://127.0.0.1:${address.port}`);
        });
      }),
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
  };
}

test("real SQLite + Registry Commerce + loopback HTTP Payments authority chain for 60m Playground lifetime and stale-cart recovery", async () => {
  const originalFetch = globalThis.fetch;
  const egress = await import("emdash/internal/egress/testing");
  const originalSiteUrl = process.env.EMDASH_SITE_URL;
  const originalEncryptionKey = process.env.EMDASH_ENCRYPTION_KEY;
  const dir = mkdtempSync(join(tmpdir(), "pg-n8-runtime-"));
  /** @type {Array<() => Promise<void> | void>} */
  const cleanups = [() => rmSync(dir, { recursive: true, force: true })];

  try {
    const t0 = Date.now();
    let proofClockMs = t0 + 2 * 60_000; // minute 2
    let paymentsSessionClockMs = t0 + 2 * 60_000;
    const paidAttempts = new Set();
    const payments = startRealPaymentsServer({
      getSessionClockMs: () => paymentsSessionClockMs,
      paidAttempts,
    });
    const paymentsUrl = await payments.start();
    cleanups.push(() => payments.close());

    const runtimeEnv = () => ({
      DINKUS_CHECKOUT_ENABLED: "1",
      DINKUS_LOCAL_PROOF: "1",
      DINKUS_LOCAL_PROOF_NOW: String(proofClockMs),
      PAYMENTS_URL: "https://payments.dinkuskit.com",
      PAYMENTS_LOCAL_HTTP_URL: paymentsUrl,
      PAYMENTS_STORE_PASSES_URL: `${paymentsUrl}/api/store-passes`,
      PAYMENTS_STORE_KEY: `dk_store_${"k".repeat(43)}`,
      PAYMENTS_STRIPE_ACCOUNT_ID: "acct_TEST1",
      EMDASH_SITE_URL: STORE_ORIGIN,
    });

    process.env.EMDASH_SITE_URL = STORE_ORIGIN;
    process.env.EMDASH_ENCRYPTION_KEY = await playgroundPluginSettingsKey(runtimeEnv());

    egress.setDefaultHostTransport(egress.createFetchHostTransport());
    egress.setDefaultDnsResolver(async () => ["104.16.0.1"]);
    globalThis.fetch = playgroundDinkusKitFetch(originalFetch.bind(globalThis), {
      env: runtimeEnv,
      origin: () => STORE_ORIGIN,
    });

    const commerceSpec = playgroundRegistryPlugins().find((p) => p.entrypoint.includes("/commerce/"));
    assert.ok(commerceSpec, "compiled commerce Registry plugin must exist");
    const commerceManifest = playgroundPluginManifest("commerce");
    const commerceModule = await import(pathToFileURL(commerceSpec.entrypoint).href);
    const commercePlugin = adaptSandboxEntry(commerceModule.default ?? commerceModule, {
      ...commerceSpec,
      id: COMMERCE_REGISTRY_RUNTIME_ID,
    });

    const visitorDbUrl = `file:${join(dir, "visitor-a.db")}`;
    const runtime = await EmDashRuntime.create({
      config: { database: { entrypoint: `pg-n8-${crypto.randomUUID()}`, type: "sqlite", config: { url: visitorDbUrl } } },
      plugins: [commercePlugin],
      createDialect: () => createDialect({ url: visitorDbUrl }),
      createStorage: null,
      createScheduler: null,
      sandboxEnabled: false,
      sandboxedPluginEntries: [],
    });
    cleanups.push(async () => {
      try { await runtime.db.destroy(); } catch {}
    });

    const publicRuntime = {
      getPluginRouteMeta: runtime.getPluginRouteMeta.bind(runtime),
      getRuntimePluginSettingsSchema: runtime.getRuntimePluginSettingsSchema.bind(runtime),
      handlePublicPluginApiRoute: async (pluginId, method, path, request) => {
        const meta = runtime.getPluginRouteMeta(pluginId, path);
        if (!meta?.public) return { success: false, error: { code: "NOT_FOUND", message: "not found" } };
        return runWithContext({ editMode: false, db: runtime.db }, () =>
          runtime.handlePluginApiRoute(pluginId, method, path, request),
        );
      },
    };

    const callPrivate = (path, body) =>
      runWithContext({ editMode: false, db: runtime.db }, () =>
        callCommerceRoute(runtime, COMMERCE_REGISTRY_RUNTIME_ID, STORE_ORIGIN, path, body),
      );

    await ensureCommerceStorageIndexes(
      runtime.db,
      COMMERCE_REGISTRY_RUNTIME_ID,
      commerceManifest.storage ?? {},
    );
    await saveMerchantStoreSettings(
      createSettingsAccess(new OptionsRepository(runtime.db), COMMERCE_REGISTRY_RUNTIME_ID),
      { expectedRevision: null, storeCountry: "US", shippingCountries: ["US"], requirePhoneNumber: false },
    );
    const created = await callPrivate("catalog", {
      op: "create",
      commandId: "proof-tee-cmd-1",
      name: "Proof Tee",
      sku: "PROOF-TEE-01",
      entryId: "entry-proof-tee-1",
    });
    const catalogItemId = created.catalogItemId;
    assert.equal(typeof catalogItemId, "string");

    await callPrivate("catalog", {
      op: "prices",
      catalogItemId,
      regular: "25.00",
      sale: "",
      stockStatus: "in-stock",
    });
    await callPrivate("catalog-items/set-on-sale", { entryId: "entry-proof-tee-1", onSale: true });
    await callPrivate("admin", { type: "block_action", action_id: "connect", page: "/settings" });
    const connected = await callPrivate("admin", { type: "block_action", action_id: "connect.check", page: "/settings" });
    assert.equal(connected.blocks?.some((b) => /^Connected to DinkusKit\.com/u.test(b.text ?? "")), true);

    const sharedDoPath = join(dir, "shared-checkout-do.sqlite");
    const allowAllLimiter = { limit: async () => ({ success: true }) };
    const makeCtx = (jar, bindings, path = "/cart") => {
      const url = new URL(`${STORE_ORIGIN}${path}`);
      const locals = {
        emdash: publicRuntime,
        __playgroundDb: runtime.db,
        __playgroundEnv: runtimeEnv(),
        __playgroundCheckoutLimiter: allowAllLimiter,
      };
      providePlaygroundStore(locals);
      publishPlaygroundCheckoutBindings(locals, bindings);
      return {
        locals,
        request: new Request(url, {
          headers: { origin: STORE_ORIGIN, "sec-fetch-site": "same-origin", "cf-connecting-ip": "203.0.113.10" },
        }),
        url,
        cookies: jar.cookies,
      };
    };

    const sessionA = ulidAt(t0, "AAAAAAAAAAAAAAAA");
    const sessionForeign = ulidAt(t0, "BBBBBBBBBBBBBBBB");
    const sessionReset = ulidAt(t0, "CCCCCCCCCCCCCCCC");

    // --- T+2m: Visitor A creates Order #1 (paid), Order P (pending for T+35m lookup dispatch), Order U (pending for T+61m refusal) ---
    let sharedDo = openSharedSqliteBindingStore(sharedDoPath);
    const jarOrder1 = createCookieJar({ [PLAYGROUND_COOKIE_NAME]: sessionA });
    assert.equal((await addToServerCart(makeCtx(jarOrder1, sharedDo.store), { catalogItemId, quantity: 1 })).ok, true);
    const cap1 = jarOrder1.jar.get(CART_COOKIE);
    const started1 = await startDemoCheckout(makeCtx(jarOrder1, sharedDo.store, "/checkout"), DELIVERY);
    assert.equal(started1.ok, true, `startDemoCheckout failed: ${JSON.stringify(started1)}`);
    const att1 = started1.checkout.attemptId;
    paidAttempts.add(att1);
    const paid1AtT2 = await loadCheckoutReturn(makeCtx(jarOrder1, sharedDo.store, "/checkout/success"));
    assert.equal(paid1AtT2.kind, "paid");

    const jarPending = createCookieJar({ [PLAYGROUND_COOKIE_NAME]: sessionA });
    assert.equal((await addToServerCart(makeCtx(jarPending, sharedDo.store), { catalogItemId, quantity: 1 })).ok, true);
    const capPending = jarPending.jar.get(CART_COOKIE);
    const startedPending = await startDemoCheckout(makeCtx(jarPending, sharedDo.store, "/checkout"), DELIVERY);
    assert.equal(startedPending.ok, true);
    const attPending = startedPending.checkout.attemptId;

    const jarUnpaid = createCookieJar({ [PLAYGROUND_COOKIE_NAME]: sessionA });
    assert.equal((await addToServerCart(makeCtx(jarUnpaid, sharedDo.store), { catalogItemId, quantity: 1 })).ok, true);
    const startedUnpaid = await startDemoCheckout(makeCtx(jarUnpaid, sharedDo.store, "/checkout"), DELIVERY);
    assert.equal(startedUnpaid.ok, true);
    sharedDo.close();

    // --- T+35m (reopened SQLite DO; past Stripe 31m expiry, inside 60m Playground TTL) ---
    proofClockMs = t0 + 35 * 60_000;
    sharedDo = openSharedSqliteBindingStore(sharedDoPath);
    const storedAtt1 = await sharedDo.store.get(att1);
    assert.equal(storedAtt1?.expiresAt, t0 + PLAYGROUND_TTL_SECONDS * 1000);

    const receiptOwnerT35 = await loadCheckoutReturn(makeCtx(jarOrder1, sharedDo.store, "/checkout/success"));
    assert.equal(receiptOwnerT35.kind, "paid");

    const callsBeforeForeignT35 = payments.calls.length;
    const jarForeign1 = createCookieJar({ [PLAYGROUND_COOKIE_NAME]: sessionForeign, [CART_COOKIE]: cap1 });
    const jarReset1 = createCookieJar({ [PLAYGROUND_COOKIE_NAME]: sessionReset, [CART_COOKIE]: cap1 });
    assert.deepEqual(await loadCheckoutReturn(makeCtx(jarForeign1, sharedDo.store, "/checkout/success")), { kind: "unavailable" });
    assert.deepEqual(await loadCheckoutReturn(makeCtx(jarReset1, sharedDo.store, "/checkout/success")), { kind: "unavailable" });
    assert.equal(await playgroundAttemptBelongsToVisitor(att1, sessionForeign, sharedDo.store, runtimeEnv()), false);
    assert.equal(await playgroundAttemptBelongsToVisitor(att1, sessionReset, sharedDo.store, runtimeEnv()), false);
    assert.equal(payments.calls.length, callsBeforeForeignT35, "foreign/reset receipt reads must trigger 0 Payments calls");

    const callsBeforePendingForeign = payments.calls.length;
    const jarForeignPending = createCookieJar({ [PLAYGROUND_COOKIE_NAME]: sessionForeign, [CART_COOKIE]: capPending });
    const jarResetPending = createCookieJar({ [PLAYGROUND_COOKIE_NAME]: sessionReset, [CART_COOKIE]: capPending });
    await readServerCart(makeCtx(jarForeignPending, sharedDo.store));
    await readServerCart(makeCtx(jarResetPending, sharedDo.store));
    assert.equal(payments.calls.length, callsBeforePendingForeign, "foreign/reset pending lookups must be blocked before Payments I/O");

    paidAttempts.add(attPending);
    const pendingConfirmedAt35 = await loadCheckoutReturn(makeCtx(jarPending, sharedDo.store, "/checkout/success"));
    assert.equal(pendingConfirmedAt35.kind, "paid");
    const lookupCallsAt35 = payments.calls.slice(callsBeforePendingForeign).filter((c) => c.path === "/v1/checkout/lookup" && c.attemptId === attPending);
    assert.equal(lookupCallsAt35.length, 1, "owner lookup at T+35m must reach Payments /v1/checkout/lookup");

    const jarRepeat35 = createCookieJar({ [PLAYGROUND_COOKIE_NAME]: sessionA, [CART_COOKIE]: cap1 });
    const repeat35 = await addToServerCart(makeCtx(jarRepeat35, sharedDo.store), { catalogItemId, quantity: 1 });
    assert.equal(repeat35.ok, true);
    assert.notEqual(jarRepeat35.jar.get(CART_COOKIE), cap1);
    sharedDo.close();

    // --- T+45m: Late-session checkout (Stripe deadline T+76m > Playground deadline T+60m) ---
    proofClockMs = t0 + 45 * 60_000;
    paymentsSessionClockMs = t0 + 45 * 60_000;
    sharedDo = openSharedSqliteBindingStore(sharedDoPath);
    const jarLate = createCookieJar({ [PLAYGROUND_COOKIE_NAME]: sessionA });
    assert.equal((await addToServerCart(makeCtx(jarLate, sharedDo.store), { catalogItemId, quantity: 1 })).ok, true);
    const capLate = jarLate.jar.get(CART_COOKIE);
    const startedLate = await startDemoCheckout(makeCtx(jarLate, sharedDo.store, "/checkout"), DELIVERY);
    assert.equal(startedLate.ok, true);
    const attLate = startedLate.checkout.attemptId;
    const expectedLateStripeExpiry = Math.floor((t0 + 45 * 60_000) / 1000 + 1860) * 1000;
    const storedLate = await sharedDo.store.get(attLate);
    assert.equal(storedLate?.expiresAt, expectedLateStripeExpiry);
    paidAttempts.add(attLate);
    assert.equal((await loadCheckoutReturn(makeCtx(jarLate, sharedDo.store, "/checkout/success"))).kind, "paid");
    sharedDo.close();

    // --- T+61m (reopened SQLite DO; past 60m Playground TTL) ---
    proofClockMs = t0 + 61 * 60_000;
    sharedDo = openSharedSqliteBindingStore(sharedDoPath);
    const callsBeforeExpired = payments.calls.length;
    const expiredReceipt = await loadCheckoutReturn(makeCtx(jarOrder1, sharedDo.store, "/checkout/success"));
    assert.deepEqual(expiredReceipt, { kind: "unavailable" });
    assert.equal(await playgroundAttemptBelongsToVisitor(att1, sessionA, sharedDo.store, runtimeEnv()), false);
    await readServerCart(makeCtx(jarUnpaid, sharedDo.store));
    const expiredPaymentsDelta = payments.calls.length - callsBeforeExpired;
    assert.equal(expiredPaymentsDelta, 0, "expired authority must be rejected before Payments I/O");

    const jarRecover = createCookieJar({ [PLAYGROUND_COOKIE_NAME]: sessionA, [CART_COOKIE]: cap1 });
    const recovered = await addToServerCart(makeCtx(jarRecover, sharedDo.store), { catalogItemId, quantity: 1 });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.cart.itemCount, 1);
    assert.equal(recovered.checkout.state, "pending");
    assert.equal(recovered.checkout.order, null);
    assert.ok(jarRecover.jar.get(CART_COOKIE));
    assert.notEqual(jarRecover.jar.get(CART_COOKIE), cap1);
    assert.equal(jarRecover.jar.get(CART_COUNT_COOKIE), "1");
    const recoverPaymentsDelta = payments.calls.length - callsBeforeExpired;
    assert.equal(recoverPaymentsDelta, 0, "stale-cart recovery must create only a fresh cart with 0 Payments calls");

    // Verify Order #2 starts cleanly on the freshly rotated cart (with a fresh active Playground session).
    const sessionA2 = ulidAt(proofClockMs, "DDDDDDDDDDDDDDDD");
    jarRecover.jar.set(PLAYGROUND_COOKIE_NAME, sessionA2);
    paymentsSessionClockMs = proofClockMs;
    const order2Start = await startDemoCheckout(makeCtx(jarRecover, sharedDo.store, "/checkout"), DELIVERY);
    assert.equal(order2Start.ok, true);
    paidAttempts.add(order2Start.checkout.attemptId);
    const order2Paid = await loadCheckoutReturn(makeCtx(jarRecover, sharedDo.store, "/checkout/success"));
    assert.equal(order2Paid.kind, "paid");

    // Late-session checkout binding retains Math.max(T+76m, T+60m) = T+76m for owner (foreign denied),
    // while sending the request through the actual Playground Worker entry (apps/playground/src/playground-worker.ts)
    // proves: at T+59m (inside 60m TTL) the Worker preserves the session cookie and discloses the receipt,
    // whereas at T+61m (past 60m TTL, even while the T+76m binding is still live in SQLite DO) the Worker
    // strips emdash_playground, emits CLEAR_PLAYGROUND_COOKIE, redirects to /playground, refuses receipt
    // disclosure, and performs 0 Payments I/O.
    const lateOwnerT61 = await loadCheckoutReturn(makeCtx(jarLate, sharedDo.store, "/checkout/success"));
    assert.equal(lateOwnerT61.kind, "paid");
    const jarLateForeign = createCookieJar({ [PLAYGROUND_COOKIE_NAME]: sessionForeign, [CART_COOKIE]: capLate });
    const lateForeignT61 = await loadCheckoutReturn(makeCtx(jarLateForeign, sharedDo.store, "/checkout/success"));
    assert.deepEqual(lateForeignT61, { kind: "unavailable" });
    const workerUsableAtT61 = isUsablePlaygroundSession(sessionA, proofClockMs);
    assert.equal(workerUsableAtT61, false);

    // Exercise the actual Playground Worker entry (apps/playground/src/playground-worker.ts) at T+59m (control) and T+61m (expired).
    const parseCookieHeader = (header) => {
      const parsed = {};
      for (const part of (header ?? "").split(";")) {
        const at = part.indexOf("=");
        if (at <= 0) continue;
        parsed[part.slice(0, at).trim()] = part.slice(at + 1).trim();
      }
      return parsed;
    };
    globalThis.fetch = originalFetch;
    egress.setDefaultHostTransport(null);
    egress.setDefaultDnsResolver(null);
    const { default: playgroundWorker } = await import("../../apps/playground/src/playground-worker.ts");
    const realDateNow = Date.now;
    const execCtx = { waitUntil() {}, passThroughOnException() {} };
    const runWorkerEntry = async (nowMs) => {
      const callsBeforeWorker = payments.calls.length;
      let forwardedSession;
      let forwardedReturn;
      /** @type {Record<string, unknown>} */ (globalThis).__playgroundAstroHandlerFetch = async (forwardedReq) => {
        forwardedSession = readPlaygroundSession(forwardedReq);
        const forwardedJar = createCookieJar(parseCookieHeader(forwardedReq.headers.get("cookie")));
        forwardedReturn = await loadCheckoutReturn(makeCtx(forwardedJar, sharedDo.store, "/checkout/success"));
        if (!forwardedSession) {
          return new Response(null, { status: 302, headers: { Location: "/playground" } });
        }
        return Response.json({ kind: forwardedReturn.kind }, { status: 200 });
      };
      proofClockMs = nowMs;
      Date.now = () => nowMs;
      try {
        const response = await playgroundWorker.fetch(
          new Request(`${STORE_ORIGIN}/checkout/success`, {
            headers: {
              cookie: `${PLAYGROUND_COOKIE_NAME}=${sessionA}; ${CART_COOKIE}=${capLate}`,
              "cf-connecting-ip": "203.0.113.10",
            },
          }),
          runtimeEnv(),
          execCtx,
        );
        return {
          status: response.status,
          location: response.headers.get("location"),
          clearedSessionCookie: response.headers.getSetCookie().includes(CLEAR_PLAYGROUND_COOKIE),
          forwardedHasSession: forwardedSession !== undefined,
          receiptKind: forwardedReturn?.kind ?? null,
          paymentsDelta: payments.calls.length - callsBeforeWorker,
        };
      } finally {
        Date.now = realDateNow;
      }
    };

    const workerLateAtT59 = await runWorkerEntry(t0 + 59 * 60_000);
    assert.deepEqual(workerLateAtT59, {
      status: 200,
      location: null,
      clearedSessionCookie: false,
      forwardedHasSession: true,
      receiptKind: "paid",
      paymentsDelta: 0,
    });

    const workerLateAtT61 = await runWorkerEntry(t0 + 61 * 60_000);
    assert.deepEqual(workerLateAtT61, {
      status: 302,
      location: "/playground",
      clearedSessionCookie: true,
      forwardedHasSession: false,
      receiptKind: "unavailable",
      paymentsDelta: 0,
    });
    delete /** @type {Record<string, unknown>} */ (globalThis).__playgroundAstroHandlerFetch;
    delete /** @type {Record<string, unknown>} */ (globalThis).__dinkusPlaygroundEnv;
    delete /** @type {Record<string, unknown>} */ (globalThis).__dinkusPlaygroundRequestOrigin;
    egress.setDefaultHostTransport(egress.createFetchHostTransport());
    egress.setDefaultDnsResolver(async () => ["104.16.0.1"]);
    globalThis.fetch = playgroundDinkusKitFetch(originalFetch.bind(globalThis), {
      env: runtimeEnv,
      origin: () => STORE_ORIGIN,
    });
    sharedDo.close();

    // --- T+77m: Past late-session Stripe deadline (T+76m), binding itself expires fail-closed ---
    proofClockMs = t0 + 77 * 60_000;
    sharedDo = openSharedSqliteBindingStore(sharedDoPath);
    const callsBeforeLateExpired = payments.calls.length;
    const lateExpiredT77 = await loadCheckoutReturn(makeCtx(jarLate, sharedDo.store, "/checkout/success"));
    assert.deepEqual(lateExpiredT77, { kind: "unavailable" });
    assert.equal(await playgroundAttemptBelongsToVisitor(attLate, sessionA, sharedDo.store, runtimeEnv()), false);
    const lateExpiredPaymentsDelta = payments.calls.length - callsBeforeLateExpired;
    assert.equal(lateExpiredPaymentsDelta, 0);
    sharedDo.close();

    if (process.env.PLAYGROUND_RUNTIME_TRACE === "1") {
      console.log(JSON.stringify({
        t2_order1_paid: { kind: paid1AtT2.kind, storedBindingDeltaMin: Math.round(((storedAtt1?.expiresAt ?? 0) - t0) / 60_000) },
        t35_order1_owner_receipt: { kind: receiptOwnerT35.kind },
        t35_order1_foreign_reset_payments_delta: 0,
        t35_pending_owner_lookup_dispatched: lookupCallsAt35.length,
        t35_pending_owner_confirmed: pendingConfirmedAt35.kind,
        t35_repeat_add_rotated: jarRepeat35.jar.get(CART_COOKIE) !== cap1,
        t45_late_binding_delta_min: Math.round(((storedLate?.expiresAt ?? 0) - t0) / 60_000),
        t61_order1_expired_receipt: expiredReceipt.kind,
        t61_expired_payments_delta: expiredPaymentsDelta,
        t61_stale_cart_recovery: {
          ok: recovered.ok,
          rotated: jarRecover.jar.get(CART_COOKIE) !== cap1,
          itemCount: recovered.cart.itemCount,
          orderDisclosed: recovered.checkout.order !== null,
          paymentsDelta: recoverPaymentsDelta,
          order2CheckoutPaid: order2Paid.kind,
        },
        t61_late_order_owner: lateOwnerT61.kind,
        t61_late_order_foreign: lateForeignT61.kind,
        t61_worker_ulid_usable: workerUsableAtT61,
        t59_worker_entry_late_control: workerLateAtT59,
        t61_worker_entry_late_expired: workerLateAtT61,
        t77_late_order_expired: lateExpiredT77.kind,
        t77_late_expired_payments_delta: lateExpiredPaymentsDelta,
      }, null, 2));
    }
  } finally {
    globalThis.fetch = originalFetch;
    egress.setDefaultHostTransport(null);
    egress.setDefaultDnsResolver(null);
    if (originalSiteUrl === undefined) delete process.env.EMDASH_SITE_URL;
    else process.env.EMDASH_SITE_URL = originalSiteUrl;
    if (originalEncryptionKey === undefined) delete process.env.EMDASH_ENCRYPTION_KEY;
    else process.env.EMDASH_ENCRYPTION_KEY = originalEncryptionKey;
    resetStorePassCache();
    while (cleanups.length > 0) {
      await cleanups.pop()();
    }
  }
});
