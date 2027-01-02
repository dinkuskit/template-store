import { readFileSync } from "node:fs";
import { createStoreHost } from "@dinkuskit/host";
import {
  CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
  CHECKOUT_HOLD_PROTOCOL_VERSION,
  CHECKOUT_HOLD_RECEIPT_SCHEMA,
  CHECKOUT_HOLD_REF_VERSION,
  formatDeterministicCheckoutHoldRef,
  type DelegationReceipt,
  type StoreWorkerPort,
} from "@dinkuskit/inventory/store-worker";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@astrojs/cloudflare/entrypoints/server", () => ({ default: { fetch: vi.fn() } }));
vi.mock("@emdash-cms/cloudflare/worker", () => ({
  createScheduledHandler: () => vi.fn(),
  PluginBridge: class PluginBridge {},
}));

import { ALL as inventoryApi } from "../../starter/src/admin/inventory/api.js";
import {
  INVENTORY_CSRF_COOKIE,
  INVENTORY_CSRF_HEADER,
  createInventoryCsrfToken,
  readInventoryCsrfCookie,
  requireInventoryAdmin,
  verifyInventoryAdminCsrf,
} from "../../starter/src/admin/inventory/auth.js";
import { evaluatePublicBoundary } from "../../starter/src/features/security/public-boundary.js";
import {
  INVENTORY_AUTHORITY_OPTION,
  INVENTORY_WORKBENCH_PATH,
  createStoreWorkerInventoryEngine,
  forgetStoreInventoryCacheForTest,
  lookupStoreAuthority,
  resolveStoreInventoryEngine,
  saveStoreAuthority,
  warmStoreInventoryAuthority,
} from "../../starter/src/features/store-host/inventory.js";
import worker, { InventoryPool as ExportedInventoryPool } from "../../starter/src/worker.js";

const BINDING = Object.freeze({
  storeId: "https://shop.example.test",
  siteId: "shop-site",
  poolId: "primary",
  locationId: "location_1",
  returnsId: "location_2",
});

const RECEIPT: DelegationReceipt = Object.freeze({
  storeId: BINDING.storeId,
  datasetId: "11111111-1111-4111-8111-111111111111",
  bundleId: "22222222-2222-4222-8222-222222222222",
  epoch: 2,
  delegatedAt: "2027-01-01T00:00:00.000Z",
  generation: 1,
  workbench: INVENTORY_WORKBENCH_PATH,
});

function memoryD1() {
  const options = new Map<string, string>();
  return {
    options,
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          args = values;
          return stmt;
        },
        async first() {
          if (/SELECT value FROM options/i.test(sql)) {
            const key = String(args[0]);
            return options.has(key) ? { value: options.get(key) } : null;
          }
          return null;
        },
        async run() {
          if (/INSERT INTO options/i.test(sql)) {
            options.set(String(args[0]), String(args[1]));
          }
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

function fakePool(overrides: Partial<Record<keyof StoreWorkerPort, ReturnType<typeof vi.fn>>> = {}) {
  const stub = {
    importHandoff: vi.fn(async () => RECEIPT),
    checkoutHoldCapabilities: vi.fn(async () => ({
      ok: true as const,
      schema: "dinkuskit.inventory.checkout-hold-capabilities/v1" as const,
      protocolVersion: CHECKOUT_HOLD_PROTOCOL_VERSION,
      holdRefVersion: CHECKOUT_HOLD_REF_VERSION,
      holdRefFormat: "dkh1:<kind>:<generation>:<uri_encoded_order_id>" as const,
      notHeldReceiptSchema: CHECKOUT_HOLD_NOT_HELD_RECEIPT_SCHEMA,
      holdReceiptSchema: CHECKOUT_HOLD_RECEIPT_SCHEMA,
      capabilities: {
        deterministicHoldRefs: true as const,
        durableNotHeldFencing: true as const,
        generationFencing: true as const,
        atomicConsumptionSerialization: true as const,
        supersessionGate: "prohibit_unresolved_release" as const,
      },
    })),
    reserveCheckoutBasket: vi.fn(async () => ({ outcome: "reserved" as const, reservations: [], receipt: { operationId: "basket:op" } })),
    releaseCheckoutBasket: vi.fn(async () => ({ outcome: "released" as const })),
    pinCheckoutHold: vi.fn(async () => ({ outcome: "pinned" as const })),
    releaseCheckoutHold: vi.fn(async () => ({ outcome: "released" as const })),
    consumeCheckoutHold: vi.fn(async () => ({ outcome: "consumed" as const })),
    executeCheckoutTicketPack: vi.fn(async () => ({ outcome: "packed" as const })),
    readBalance: vi.fn(async () => ({ outcome: "found" as const, balance: { available: { value: "4", unit: "each" } } })),
    admin: vi.fn(async () => Response.json({ rows: [{ sku: "SKU-1", onHand: "4" }] })),
    ...overrides,
  };
  return {
    stub,
    namespace: { getByName: vi.fn(() => stub) },
  };
}

function fakeRuntime() {
  return {
    db: {},
    config: {},
    getPluginRouteMeta: () => null,
    handlePluginApiRoute: async () => ({ success: false, error: { code: "NOT_FOUND", message: "none" } }),
  };
}

beforeEach(() => {
  forgetStoreInventoryCacheForTest();
});

describe("Store Worker InventoryPool wiring and Wrangler config", () => {
  it("exports InventoryPool from starter/src/worker.ts and binds SQLite DO migration in starter/wrangler.jsonc", () => {
    expect(typeof ExportedInventoryPool).toBe("function");
    const wrangler = readFileSync("starter/wrangler.jsonc", "utf8");
    expect(wrangler).toContain('"name": "INVENTORY_POOL"');
    expect(wrangler).toContain('"class_name": "InventoryPool"');
    expect(wrangler).toContain('"new_sqlite_classes": ["InventoryPool"]');
  });

  it("keeps unmanaged stores unconfigured while failing closed on unbound/inactive Store Worker inventory", async () => {
    const runtime = fakeRuntime();
    const host = createStoreHost({
      emdashScheduled: () => undefined,
      withEmDashRuntime: async (work) => work(runtime as never),
      resolveInventoryEngine: resolveStoreInventoryEngine,
      requireInventoryEngine: false,
    });

    // Unmanaged store (no authority, not required): stays unconfigured
    expect(resolveStoreInventoryEngine({ INVENTORY_STORE: BINDING })).toBeUndefined();
    const unconfiguredCaps = await host.capabilities({ env: { INVENTORY_STORE: BINDING } });
    expect(unconfiguredCaps.inventory).toBeUndefined();

    // Unbound DO when required: fails closed with D5 INVENTORY_ENGINE_UNBOUND
    const unboundCaps = await host.capabilities({
      env: { INVENTORY_STORE: BINDING, DINKUS_INVENTORY_ENGINE_REQUIRED: "1" },
    });
    expect(unboundCaps.inventoryHolds).toBe(false);
    expect(unboundCaps.inventory).toMatchObject({
      status: "unbound",
      code: "INVENTORY_ENGINE_UNBOUND",
      shopperCode: "inventory_unavailable",
    });
    expect(unboundCaps.inventory?.operatorMessage).toContain("InventoryPool");

    // Bound DO before handoff import (no authority saved): fails closed with D5 INVENTORY_ENGINE_UNHEALTHY (unmigrated)
    const { namespace } = fakePool();
    const inactiveEnv = {
      INVENTORY_POOL: namespace,
      INVENTORY_STORE: BINDING,
      DINKUS_INVENTORY_ENGINE_REQUIRED: "1",
      DB: memoryD1(),
    };
    const inactiveCaps = await host.capabilities({ env: inactiveEnv });
    expect(inactiveCaps.inventoryHolds).toBe(false);
    expect(inactiveCaps.inventory).toMatchObject({
      status: "unhealthy",
      code: "INVENTORY_ENGINE_UNHEALTHY",
      reason: "unmigrated",
      shopperCode: "inventory_unavailable",
    });

    // Bound DO with active authority: reports ready + executes pin/release/consume/availability
    const activeEnv = {
      INVENTORY_POOL: namespace,
      INVENTORY_STORE: BINDING,
      INVENTORY_AUTHORITY: RECEIPT,
    };
    const activeCaps = await host.capabilities({ env: activeEnv });
    expect(activeCaps.inventoryHolds).toBe(true);
    expect(activeCaps.inventory).toMatchObject({ status: "ready", generation: 1, maxBasketLines: 16 });

    const holdRef = formatDeterministicCheckoutHoldRef({ orderId: "order_1", generation: 1, kind: "stock" });
    const avail = await host.checkInventoryAvailability({ skus: ["sku_1"], env: activeEnv });
    expect(avail).toEqual({
      ok: true,
      code: null,
      items: [{ sku: "sku_1", available: 4, locationId: "location_1", tracked: true }],
    });
    const pinned = await host.pinHolds({
      orderId: "order_1",
      attemptId: "att_1",
      operationKey: "op_1",
      inventoryRef: holdRef,
      lines: [{ sku: "sku_1", quantity: 1 }],
      env: activeEnv,
    });
    expect(pinned).toMatchObject({ ok: true, inventory: "ok" });
    const consumed = await host.consumeInventoryHold({
      orderId: "order_1",
      operationKey: "consume_1",
      holdRef,
      env: activeEnv,
    });
    expect(consumed).toEqual({ ok: true, status: "consumed", code: null });
  });

  it("compensates reserved basket if pinCheckoutHold is fenced not-held", async () => {
    const { stub, namespace } = fakePool({
      pinCheckoutHold: vi.fn(async () => ({ outcome: "rejected" as const, code: "HOLD_FENCED_NOT_HELD" })),
    });
    const engine = createStoreWorkerInventoryEngine(
      { INVENTORY_POOL: namespace, INVENTORY_STORE: BINDING, INVENTORY_AUTHORITY: RECEIPT },
    );
    expect(engine).not.toBeNull();
    const holdRef = formatDeterministicCheckoutHoldRef({ orderId: "order_2", generation: 1, kind: "stock" });
    const res = await engine!.pin({
      orderId: "order_2",
      attemptId: "att_1",
      operationKey: "op_fenced",
      holdRef,
      lines: [{ sku: "sku_1", quantity: 1 }],
    });
    expect(res).toEqual({ ok: false, code: "HOLD_FENCED_NOT_HELD" });
    expect(stub.reserveCheckoutBasket).toHaveBeenCalledTimes(1);
    expect(stub.releaseCheckoutBasket).toHaveBeenCalledTimes(1);
  });
});

describe("Authenticated /_emdash/admin/inventory & API access control + CSRF", () => {
  const origin = "https://shop.example.test";
  const adminLocals = (env?: unknown) => ({
    user: { id: "admin_1", email: "owner@example.test", role: 50 },
    runtime: { env },
  });

  it("blocks /_emdash/admin/inventory at the public boundary when admin is disabled, and allows when enabled", () => {
    expect(evaluatePublicBoundary("GET", INVENTORY_WORKBENCH_PATH, "", `${origin}${INVENTORY_WORKBENCH_PATH}`, {}).allowed).toBe(false);
    expect(evaluatePublicBoundary("GET", INVENTORY_WORKBENCH_PATH, "", `${origin}${INVENTORY_WORKBENCH_PATH}`, { DINKUS_EMDASH_ADMIN_ENABLED: "1" }).allowed).toBe(true);
    expect(evaluatePublicBoundary("POST", "/_emdash/api/dinkus/inventory/handoff", "", `${origin}/_emdash/api/dinkus/inventory/handoff`, {}).allowed).toBe(false);
    expect(evaluatePublicBoundary("POST", "/_emdash/api/dinkus/inventory/handoff", "", `${origin}/_emdash/api/dinkus/inventory/handoff`, { DINKUS_EMDASH_ADMIN_ENABLED: "1" }).allowed).toBe(true);
  });

  it("fails closed for unauthenticated and non-admin callers", async () => {
    expect(requireInventoryAdmin({})).toMatchObject({ ok: false, status: 401, code: "UNAUTHENTICATED" });
    expect(requireInventoryAdmin({ user: { id: "u1", role: 10 } })).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
    expect(requireInventoryAdmin({ user: { id: "a1", role: 50 } })).toMatchObject({ ok: true });

    const unauth = await inventoryApi({
      request: new Request(`${origin}/_emdash/api/dinkus/inventory/status`),
      locals: {},
      params: { path: "status" },
      url: new URL(`${origin}/_emdash/api/dinkus/inventory/status`),
    } as never);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("cache-control")).toBe("no-store");

    const editor = await inventoryApi({
      request: new Request(`${origin}/_emdash/api/dinkus/inventory/status`),
      locals: { user: { id: "editor_1", role: 20 } },
      params: { path: "status" },
      url: new URL(`${origin}/_emdash/api/dinkus/inventory/status`),
    } as never);
    expect(editor.status).toBe(403);
  });

  it("enforces strict CSRF checks on POST mutations and forwards authorized requests to InventoryPool", async () => {
    const token = createInventoryCsrfToken();
    const url = new URL(`${origin}/_emdash/api/dinkus/inventory/handoff`);

    // Missing CSRF token
    expect(verifyInventoryAdminCsrf(new Request(url, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: "{}",
    }), url)).toMatchObject({ ok: false, status: 403 });

    // Cross-site Sec-Fetch-Site
    expect(verifyInventoryAdminCsrf(new Request(url, {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        "sec-fetch-site": "cross-site",
        cookie: `${INVENTORY_CSRF_COOKIE}=${token}`,
        [INVENTORY_CSRF_HEADER]: token,
      },
      body: "{}",
    }), url)).toMatchObject({ ok: false, status: 403 });

    // Mismatched origin
    expect(verifyInventoryAdminCsrf(new Request(url, {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
        cookie: `${INVENTORY_CSRF_COOKIE}=${token}`,
        [INVENTORY_CSRF_HEADER]: token,
      },
      body: "{}",
    }), url)).toMatchObject({ ok: false, status: 403 });

    // Valid CSRF imports handoff and persists authority to D1
    const db = memoryD1();
    const { stub, namespace } = fakePool();
    const env = { INVENTORY_POOL: namespace, INVENTORY_STORE: BINDING, DB: db };
    const handoffResp = await inventoryApi({
      request: new Request(url, {
        method: "POST",
        headers: {
          origin,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          cookie: `${INVENTORY_CSRF_COOKIE}=${token}`,
          [INVENTORY_CSRF_HEADER]: token,
        },
        body: JSON.stringify({ parts: [{ kind: "handoff", version: 1, part: 1, parts: 1 }] }),
      }),
      locals: adminLocals(env),
      params: { path: "handoff" },
      url,
    } as never);
    expect(handoffResp.status).toBe(200);
    expect(await handoffResp.json()).toEqual({ ok: true, receipt: RECEIPT });
    expect(JSON.parse(db.options.get(INVENTORY_AUTHORITY_OPTION) ?? "null")).toEqual(RECEIPT);

    // Cold isolate cache warm finds the persisted authority
    forgetStoreInventoryCacheForTest();
    expect(await warmStoreInventoryAuthority(env)).toEqual(RECEIPT);
    expect(resolveStoreInventoryEngine(env)).not.toBeNull();

    // Authenticated GET /v1/state forwards to InventoryPool.admin with admin principal
    const stateUrl = new URL(`${origin}/_emdash/api/dinkus/inventory/v1/state`);
    const stateResp = await inventoryApi({
      request: new Request(stateUrl),
      locals: adminLocals(env),
      params: { path: "v1/state" },
      url: stateUrl,
    } as never);
    expect(stateResp.status).toBe(200);
    expect(stateResp.headers.get("cache-control")).toBe("no-store");
    expect(await stateResp.json()).toEqual({ rows: [{ sku: "SKU-1", onHand: "4" }] });
    expect(stub.admin).toHaveBeenCalledTimes(1);
    expect(stub.admin.mock.calls[0]?.[2]).toEqual({
      kind: "human",
      id: "admin_1",
      displayName: "owner@example.test",
      surface: "admin",
    });
  });

  it("reuses a valid CSRF cookie across open tabs and rejects malformed cookies", () => {
    const valid = createInventoryCsrfToken();
    const withValid = new Request(`${origin}${INVENTORY_WORKBENCH_PATH}`, {
      headers: { cookie: `other=1; ${INVENTORY_CSRF_COOKIE}=${valid}` },
    });
    expect(readInventoryCsrfCookie(withValid)).toBe(valid);

    const withInvalid = new Request(`${origin}${INVENTORY_WORKBENCH_PATH}`, {
      headers: { cookie: `${INVENTORY_CSRF_COOKIE}=short-bad-token` },
    });
    expect(readInventoryCsrfCookie(withInvalid)).toBeNull();
    expect(readInventoryCsrfCookie(new Request(`${origin}${INVENTORY_WORKBENCH_PATH}`))).toBeNull();
  });

  it("isolates authority cache entries across distinct store bindings without cross-env bleed", async () => {
    const storeA = {
      INVENTORY_POOL: fakePool().namespace,
      INVENTORY_STORE: BINDING,
      DB: memoryD1(),
    };
    const storeB = {
      INVENTORY_POOL: fakePool().namespace,
      INVENTORY_STORE: { ...BINDING, storeId: "https://other-shop.example.test", siteId: "other-site" },
      DB: memoryD1(),
    };
    await saveStoreAuthority(storeA, RECEIPT);
    await warmStoreInventoryAuthority(storeB);

    expect(resolveStoreInventoryEngine(storeA)).not.toBeUndefined();
    expect(resolveStoreInventoryEngine(storeB)).toBeUndefined();
  });

  it("warms D1 inventory authority on cold-isolate scheduled ticks", async () => {
    const db = memoryD1();
    db.options.set(INVENTORY_AUTHORITY_OPTION, JSON.stringify(RECEIPT));
    const { namespace } = fakePool();
    const coldEnv = {
      INVENTORY_POOL: namespace,
      INVENTORY_STORE: BINDING,
      DB: db,
    };
    forgetStoreInventoryCacheForTest();
    expect(resolveStoreInventoryEngine(coldEnv)).toBeUndefined();

    const kept: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) { kept.push(promise); },
      passThroughOnException() {},
    };
    void worker.scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, coldEnv, ctx);
    expect(kept).toHaveLength(1);
    await kept[0];
    expect(resolveStoreInventoryEngine(coldEnv)).not.toBeUndefined();
  });

  it("fails closed on D1 read errors and corrupt authority rows instead of downgrading to unmanaged", async () => {
    const failingD1 = (message: string) => ({
      prepare() {
        const stmt = {
          bind() { return stmt; },
          async first() { throw new Error(message); },
          async run() { throw new Error(message); },
        };
        return stmt;
      },
    });
    const { namespace } = fakePool();
    const holdRef = formatDeterministicCheckoutHoldRef({ orderId: "order_err", generation: 1, kind: "stock" });

    // (a) Cold isolate D1 SELECT failure fails closed (not undefined/unmanaged)
    const coldFailEnv = {
      INVENTORY_POOL: namespace,
      INVENTORY_STORE: BINDING,
      DB: failingD1("D1_ERROR: database temporarily unavailable"),
    };
    expect(await lookupStoreAuthority(coldFailEnv)).toEqual({
      kind: "error",
      code: "INVENTORY_AUTHORITY_READ_FAILED",
    });
    await warmStoreInventoryAuthority(coldFailEnv);
    const failedEngine = resolveStoreInventoryEngine(coldFailEnv);
    expect(failedEngine).toBeDefined();
    expect(failedEngine).not.toBeNull();
    expect(await failedEngine!.capabilities()).toEqual({ ok: false, code: "INVENTORY_ENGINE_UNHEALTHY" });
    expect(await failedEngine!.pin({
      orderId: "order_err",
      attemptId: "att_err",
      operationKey: "op_err",
      holdRef,
      lines: [{ sku: "sku_1", quantity: 1 }],
    })).toEqual({ ok: false, code: "INVENTORY_ENGINE_UNHEALTHY", retryable: true });

    // Host surfaces D5 INVENTORY_ENGINE_UNHEALTHY (503) rather than unconfigured
    const host = createStoreHost({
      emdashScheduled: () => undefined,
      withEmDashRuntime: async (work) => work(fakeRuntime() as never),
      resolveInventoryEngine: resolveStoreInventoryEngine,
      requireInventoryEngine: false,
    });
    const hostCaps = await host.capabilities({ env: coldFailEnv });
    expect(hostCaps.inventoryHolds).toBe(false);
    expect(hostCaps.inventory).toMatchObject({
      status: "unhealthy",
      code: "INVENTORY_ENGINE_UNHEALTHY",
      shopperCode: "inventory_unavailable",
    });

    // (b) Transient D1 error on an already-activated store fails closed instead of downgrading to unmanaged
    forgetStoreInventoryCacheForTest();
    const db = memoryD1();
    const liveEnv = { INVENTORY_POOL: namespace, INVENTORY_STORE: BINDING, DB: db };
    await saveStoreAuthority(liveEnv, RECEIPT);
    expect(resolveStoreInventoryEngine(liveEnv)).toBeDefined();
    await warmStoreInventoryAuthority({ ...liveEnv, DB: failingD1("D1_ERROR: transient timeout") });
    const duringOutage = resolveStoreInventoryEngine(liveEnv);
    expect(duringOutage).toBeDefined();
    expect(await duringOutage!.capabilities()).toEqual({ ok: false, code: "INVENTORY_ENGINE_UNHEALTHY" });
    // Recovers cleanly once D1 is reachable again
    expect(await warmStoreInventoryAuthority(liveEnv)).toEqual(RECEIPT);
    const recovered = resolveStoreInventoryEngine(liveEnv);
    expect(await recovered!.capabilities()).toMatchObject({ ok: true, active: true, generation: 1 });

    // (c) Corrupt/unparseable stored authority row fails closed (not unmanaged)
    forgetStoreInventoryCacheForTest();
    const corruptDb = memoryD1();
    corruptDb.options.set(INVENTORY_AUTHORITY_OPTION, "{not-valid-json");
    const corruptEnv = { INVENTORY_POOL: namespace, INVENTORY_STORE: BINDING, DB: corruptDb };
    expect(await lookupStoreAuthority(corruptEnv)).toEqual({
      kind: "error",
      code: "INVENTORY_AUTHORITY_CORRUPT",
    });
    await warmStoreInventoryAuthority(corruptEnv);
    const corruptEngine = resolveStoreInventoryEngine(corruptEnv);
    expect(corruptEngine).toBeDefined();
    expect(await corruptEngine!.capabilities()).toEqual({ ok: false, code: "INVENTORY_ENGINE_UNHEALTHY" });

    // (d) Genuine absent row and fresh-DB missing `options` table still resolve as unmanaged (undefined)
    forgetStoreInventoryCacheForTest();
    const emptyEnv = { INVENTORY_POOL: namespace, INVENTORY_STORE: BINDING, DB: memoryD1() };
    expect(await lookupStoreAuthority(emptyEnv)).toEqual({ kind: "unmanaged" });
    await warmStoreInventoryAuthority(emptyEnv);
    expect(resolveStoreInventoryEngine(emptyEnv)).toBeUndefined();

    forgetStoreInventoryCacheForTest();
    const uninitializedEnv = {
      INVENTORY_POOL: namespace,
      INVENTORY_STORE: BINDING,
      DB: failingD1("SQLITE_ERROR: no such table: options"),
    };
    expect(await lookupStoreAuthority(uninitializedEnv)).toEqual({ kind: "unmanaged" });
    await warmStoreInventoryAuthority(uninitializedEnv);
    expect(resolveStoreInventoryEngine(uninitializedEnv)).toBeUndefined();
  });
});
