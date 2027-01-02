import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "../..");
const require = createRequire(import.meta.url);
const fromWrangler = createRequire(require.resolve("wrangler/package.json"));
const { build } = fromWrangler("esbuild");
const { convertV4MiniflareOptions, Miniflare } = fromWrangler("miniflare");

const BINDING = {
  storeId: "https://shop.example.test",
  siteId: "shop-site",
  poolId: "primary",
  locationId: "location_1",
  returnsId: "location_2",
};

function makeFrozenHandoffParts() {
  const datasetId = "d8b08037-a37f-4775-90d7-dd900e674f5d";
  const base = {
    storeId: BINDING.storeId,
    datasetId,
    epoch: 2,
    version: 1,
    kind: "handoff",
    bundleId: "fbc6c919-bc75-4821-bda7-f6669aaf2867",
    snapshot: "rev-2",
    locations: ["Primary", "Returns"],
    skuCount: 1,
    factCount: 1,
    part: 1,
    parts: 1,
    skus: [{ id: 1, code: "CAMP-MUG-01", name: "Camp Mug", unit: "each", archived: false }],
    facts: [{
      storeId: BINDING.storeId,
      datasetId,
      epoch: 1,
      sku: 1,
      location: 1,
      kind: "count",
      quantity: "1",
      note: "Opening count",
      seq: 1,
      commandId: `${datasetId}:1:1:11111111-1111-4111-8111-111111111111`,
      actor: "owner_1",
      at: "2027-01-01T00:00:00.000Z",
      before: "0",
      after: "1",
    }],
    onHand: [["1"], [null]],
  };
  const checksum = createHash("sha256").update(JSON.stringify(base)).digest("hex");
  return [{ ...base, checksum }];
}

/**
 * Bundles the real Store Worker inventory modules (`InventoryPool`, `starter/src/features/store-host/inventory.ts`,
 * `starter/src/admin/inventory/api.ts`, `@dinkuskit/host`) into a real Cloudflare `workerd` Worker with a SQLite DO
 * and real D1 database.
 */
const compiled = await build({
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  mainFields: ["module", "main"],
  conditions: ["workerd", "worker", "browser", "import"],
  external: ["cloudflare:workers", "node:*", "virtual:emdash/*", "astro:*"],
  plugins: [
    {
      name: "stub-emdash-virtuals",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^emdash\/(?:middleware|runtime)$/ }, ({ path }) => ({
          path,
          namespace: "emdash-stub",
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: "emdash-stub" }, () => ({
          contents: "export const withEmDashRuntime = (run) => run({}); export const getDb = () => null;",
          loader: "js",
        }));
      },
    },
  ],
  stdin: {
    resolveDir: root,
    contents: `
      import { createStoreHost } from "@dinkuskit/host";
      import { InventoryPool, formatDeterministicCheckoutHoldRef } from "@dinkuskit/inventory/store-worker";
      import {
        forgetStoreInventoryCacheForTest,
        importStoreInventoryHandoff,
        resolveStoreInventoryEngine,
        warmStoreInventoryAuthority,
      } from "./starter/src/features/store-host/inventory.ts";
      import { ALL as inventoryApi } from "./starter/src/admin/inventory/api.ts";
      import {
        INVENTORY_CSRF_COOKIE,
        INVENTORY_CSRF_HEADER,
        createInventoryCsrfToken,
      } from "./starter/src/admin/inventory/auth.ts";

      export { InventoryPool };

      const fakeRuntime = {
        db: {},
        config: {},
        getPluginRouteMeta: () => null,
        handlePluginApiRoute: async () => ({ success: false, error: { code: "NOT_FOUND", message: "none" } }),
      };

      const host = createStoreHost({
        emdashScheduled: () => undefined,
        withEmDashRuntime: async (work) => work(fakeRuntime),
        resolveInventoryEngine: resolveStoreInventoryEngine,
        requireInventoryEngine: false,
      });

      export default {
        async fetch(request, env) {
          const url = new URL(request.url);
          if (url.pathname.startsWith("/_emdash/api/dinkus/inventory/")) {
            const roleHeader = request.headers.get("x-test-role");
            const userId = request.headers.get("x-test-user");
            const locals = {
              ...(userId ? { user: { id: userId, role: Number(roleHeader ?? 0) } } : {}),
              runtime: { env },
            };
            const subpath = url.pathname.slice("/_emdash/api/dinkus/inventory/".length);
            return inventoryApi({ request, locals, params: { path: subpath }, url });
          }
          if (url.pathname === "/__test/csrf") {
            return Response.json({ token: createInventoryCsrfToken(), cookie: INVENTORY_CSRF_COOKIE, header: INVENTORY_CSRF_HEADER });
          }
          if (url.pathname === "/__test/rpc") {
            const { op, payload, mode } = await request.json();
            const activeEnv = mode === "unbound"
              ? { INVENTORY_STORE: env.INVENTORY_STORE, DINKUS_INVENTORY_ENGINE_REQUIRED: "1", DB: env.DB }
              : env;
            if (op === "resetCache") {
              forgetStoreInventoryCacheForTest();
              return Response.json({ ok: true });
            }
            if (op === "warm") {
              return Response.json(await warmStoreInventoryAuthority(activeEnv));
            }
            if (op === "importHandoff") {
              return Response.json(await importStoreInventoryHandoff(activeEnv, payload.parts));
            }
            if (op === "holdRef") {
              return Response.json({ holdRef: formatDeterministicCheckoutHoldRef(payload) });
            }
            if (op === "capabilities") {
              return Response.json(await host.capabilities({ env: activeEnv }));
            }
            if (op === "availability") {
              return Response.json(await host.checkInventoryAvailability({ ...payload, env: activeEnv }));
            }
            if (op === "pin") {
              return Response.json(await host.pinHolds({ ...payload, env: activeEnv }));
            }
            if (op === "release") {
              return Response.json(await host.releaseHolds({ ...payload, env: activeEnv }));
            }
            if (op === "consume") {
              return Response.json(await host.consumeInventoryHold({ ...payload, env: activeEnv }));
            }
            return Response.json({ error: "unknown op" }, { status: 400 });
          }
          return new Response("not found", { status: 404 });
        },
      };
    `,
  },
});

test("real workerd InventoryPool SQLite DO: frozen handoff import, checkout holds, fail-closed D5 diagnostics, and authenticated admin API", async (t) => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: "store-worker-inventory-test",
    modules: true,
    script: compiled.outputFiles[0].text,
    compatibilityDate: "2026-10-07",
    compatibilityFlags: ["nodejs_compat"],
    bindings: {
      INVENTORY_STORE: BINDING,
      DINKUS_INVENTORY_ENGINE_REQUIRED: "1",
    },
    d1Databases: { DB: "store-worker-inventory-test-db" },
    durableObjects: {
      INVENTORY_POOL: { className: "InventoryPool", useSQLite: true },
    },
  }));
  t.after(() => mf.dispose());

  const origin = BINDING.storeId;
  const rpc = async (op, payload = {}, mode = "bound") => {
    const res = await mf.dispatchFetch(`${origin}/__test/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op, payload, mode }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };

  // 1. Before handoff import: fail-closed D5 diagnostic (unmigrated)
  const beforeCaps = await rpc("capabilities");
  assert.equal(beforeCaps.inventoryHolds, false);
  assert.equal(beforeCaps.inventory?.status, "unhealthy");
  assert.equal(beforeCaps.inventory?.code, "INVENTORY_ENGINE_UNHEALTHY");
  assert.equal(beforeCaps.inventory?.reason, "unmigrated");
  assert.equal(beforeCaps.inventory?.shopperCode, "inventory_unavailable");

  // 2. Unauthenticated & non-admin access fails closed (401 / 403)
  const unauthResp = await mf.dispatchFetch(`${origin}/_emdash/api/dinkus/inventory/v1/state`);
  assert.equal(unauthResp.status, 401);
  assert.equal(unauthResp.headers.get("cache-control"), "no-store");

  const nonAdminResp = await mf.dispatchFetch(`${origin}/_emdash/api/dinkus/inventory/v1/state`, {
    headers: { "x-test-user": "editor_1", "x-test-role": "20" },
  });
  assert.equal(nonAdminResp.status, 403);

  // 3. Authenticated admin imports frozen handoff parts with CSRF enforcement
  const csrf = await (await mf.dispatchFetch(`${origin}/__test/csrf`)).json();
  const parts = makeFrozenHandoffParts();

  const missingCsrf = await mf.dispatchFetch(`${origin}/_emdash/api/dinkus/inventory/handoff`, {
    method: "POST",
    headers: { origin, "content-type": "application/json", "x-test-user": "owner_1", "x-test-role": "50" },
    body: JSON.stringify({ parts }),
  });
  assert.equal(missingCsrf.status, 403);

  const importResp = await mf.dispatchFetch(`${origin}/_emdash/api/dinkus/inventory/handoff`, {
    method: "POST",
    headers: {
      origin,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      cookie: `${csrf.cookie}=${csrf.token}`,
      [csrf.header]: csrf.token,
      "x-test-user": "owner_1",
      "x-test-role": "50",
    },
    body: JSON.stringify({ parts }),
  });
  assert.equal(importResp.status, 200, await importResp.clone().text());
  const imported = await importResp.json();
  assert.equal(imported.ok, true);
  assert.equal(imported.receipt.workbench, "/_emdash/admin/inventory");
  assert.equal(imported.receipt.generation, 1);

  // Idempotent retry returns the exact same receipt
  const retryReceipt = await rpc("importHandoff", { parts });
  assert.deepEqual(retryReceipt, imported.receipt);

  // 4. Cold isolate warm from real D1 + live host capabilities & availability
  await rpc("resetCache");
  const warmed = await rpc("warm");
  assert.deepEqual(warmed, imported.receipt);

  const activeCaps = await rpc("capabilities");
  assert.equal(activeCaps.inventoryHolds, true);
  assert.equal(activeCaps.inventory?.status, "ready");
  assert.equal(activeCaps.inventory?.generation, 1);

  const initialAvail = await rpc("availability", { skus: ["sku_1"] });
  assert.equal(initialAvail.ok, true);
  assert.deepEqual(initialAvail.items, [{ sku: "sku_1", available: 1, locationId: "location_1", tracked: true }]);

  // 5. Last-unit checkout hold contention, release, re-reserve, and consume
  const { holdRef: hold1 } = await rpc("holdRef", { orderId: "order_1", generation: 1, kind: "stock" });
  const { holdRef: hold2 } = await rpc("holdRef", { orderId: "order_2", generation: 1, kind: "stock" });
  const pin1 = await rpc("pin", {
    orderId: "order_1",
    attemptId: "att_1",
    operationKey: "pin_order_1",
    inventoryRef: hold1,
    lines: [{ sku: "sku_1", quantity: 1 }],
  });
  assert.equal(pin1.ok, true);
  assert.equal(pin1.inventory, "ok");

  assert.equal((await rpc("availability", { skus: ["sku_1"] })).items[0].available, 0);

  const pin2Blocked = await rpc("pin", {
    orderId: "order_2",
    attemptId: "att_2",
    operationKey: "pin_order_2",
    inventoryRef: hold2,
    lines: [{ sku: "sku_1", quantity: 1 }],
  });
  assert.equal(pin2Blocked.ok, false);
  assert.equal(pin2Blocked.code, "insufficient_available");

  // Release order 1 restores stock
  const rel1 = await rpc("release", {
    orderId: "order_1",
    attemptId: "att_1",
    operationKey: "rel_order_1",
    inventoryRef: hold1,
  });
  assert.equal(rel1.ok, true);
  assert.equal(rel1.inventory, "ok");
  assert.equal((await rpc("availability", { skus: ["sku_1"] })).items[0].available, 1);

  // Order 3 reserves, pins, and consumes; late cancellation is refused with ALREADY_CONSUMED
  const { holdRef: hold3 } = await rpc("holdRef", { orderId: "order_3", generation: 1, kind: "stock" });
  const pin3 = await rpc("pin", {
    orderId: "order_3",
    attemptId: "att_3",
    operationKey: "pin_order_3",
    inventoryRef: hold3,
    lines: [{ sku: "sku_1", quantity: 1 }],
  });
  assert.equal(pin3.ok, true);
  const consumed = await rpc("consume", {
    orderId: "order_3",
    operationKey: "consume_order_3",
    holdRef: hold3,
  });
  assert.equal(consumed.ok, true);
  assert.equal(consumed.status, "consumed");

  const lateRelease = await rpc("release", {
    orderId: "order_3",
    attemptId: "att_3",
    operationKey: "late_cancel_order_3",
    inventoryRef: hold3,
  });
  assert.equal(lateRelease.ok, false);
  assert.equal(lateRelease.code, "ALREADY_CONSUMED");

  // 6. Authenticated admin GET /v1/state queries the live SQLite DO ledger
  const stateResp = await mf.dispatchFetch(`${origin}/_emdash/api/dinkus/inventory/v1/state`, {
    headers: { "x-test-user": "owner_1", "x-test-role": "50" },
  });
  assert.equal(stateResp.status, 200);
  const stateBody = await stateResp.json();
  assert.equal(stateBody.rows.length, 1);
  assert.equal(stateBody.rows[0].sku, "CAMP-MUG-01");

  // 7. Unbound DO fails closed with INVENTORY_ENGINE_UNBOUND
  const unboundCaps = await rpc("capabilities", {}, "unbound");
  assert.equal(unboundCaps.inventoryHolds, false);
  assert.equal(unboundCaps.inventory?.status, "unbound");
  assert.equal(unboundCaps.inventory?.code, "INVENTORY_ENGINE_UNBOUND");
});
