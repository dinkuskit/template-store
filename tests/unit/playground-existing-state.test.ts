/**
 * Fresh and existing visitor databases: a real EmDash-migrated SQLite database
 * seeded the way the playground middleware seeds it. The visitor's Commerce is its Registry build
 * (template-one-build-registry-20261031); a stand-in for EmDash's runtime answers its routes as an
 * already-seeded, already-connected store, since the catalog and Connect themselves are proved against the
 * real build by the playground's local and preview runs and the proof store's browser tests. The merchant settings
 * bootstrap runs only for a fresh store, saved settings survive repeat seeding
 * (an isolate restart), and checkout bindings persisted in an existing database
 * stay readable and authoritative after re-seeding.
 */
import { ContentRepository, createSettingsAccess, OptionsRepository, PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ORDERS_COLLECTION,
  loadMerchantStoreSettings,
  saveMerchantStoreSettings,
  type OrderRecord,
} from "@dinkuskit/commerce";
import { applySeed } from "emdash/seed";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ensurePlaygroundDemoCatalog, PLAYGROUND_COMMERCE_ID } from "../../apps/playground/src/features/playground/demo-commerce-seed.js";
import { DEMO_PRODUCTS } from "../../starter/src/features/demo-catalog/demo-seed-policy.js";
import { PLAYGROUND_SAMPLE_ORDER_IDS } from "../../apps/playground/src/features/playground/demo-orders.js";
import { newlyDoneSteps, readTourState, recordShopVisit, tourSteps, visitorOrderCount } from "../../apps/playground/src/features/playground-tour/state.js";
import { playgroundDinkusKitFetch } from "../../apps/playground/src/features/playground-plugins/dinkuskit-stand-in.js";
import { runWithContext } from "emdash/request-context";
import {
  playgroundCheckoutBindingsFor,
  playgroundCheckoutBindingStore,
  SHARED_CHECKOUT_DO_NAME,
  sharedPlaygroundCheckoutBindingStore,
  type SharedCheckoutSqlStub,
} from "../../apps/playground/src/features/playground-checkout/binding-store.js";
import { playgroundAttemptBelongsToVisitor } from "../../apps/playground/src/features/playground-checkout/binding-auth.js";
import {
  playgroundPaymentsFetch,
  reserveCheckoutAttempt,
  withCheckoutVisitor,
} from "../../apps/playground/src/features/playground-checkout/payments-port.js";

let db: Kysely<never>;
async function visitorDb(): Promise<Kysely<never>> {
  const visitor = new Kysely<never>({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(visitor as never);
  // The playground's own seed (schema only), as every visitor database gets it.
  const seed = JSON.parse(readFileSync(new URL("../../starter/seed/seed.json", import.meta.url), "utf8"));
  await applySeed(visitor as never, seed, { includeContent: false, onConflict: "skip", skipMediaDownload: true });
  return visitor;
}
beforeEach(async () => { db = await visitorDb(); });

const COMMERCE_PLUGIN_ID = PLAYGROUND_COMMERCE_ID;
/** EmDash's runtime as the seed sees it: Commerce answers as a store whose demo catalog exists and that is connected. */
const seededRuntime = (target: Kysely<never>) => ({
  db: target,
  getPluginRouteMeta: () => ({ public: false }),
  async handlePluginApiRoute(_pluginId: string, _method: string, path: string) {
    if (path === "catalog") return { success: true, data: { products: DEMO_PRODUCTS.map((product) => ({ catalogItemId: `item-${product.sku}`, sku: product.sku })) } };
    if (path === "admin") return { success: true, data: { blocks: [{ type: "context", text: "Connected to DinkusKit.com, store playground." }] } };
    return { success: false, error: { code: "NOT_FOUND", message: path } };
  },
});
/** Every demo SKU's catalog item, as Commerce holds them once the seed's routes have run. */
const DEMO_SKUS = DEMO_PRODUCTS.flatMap((product) => [product.sku, ...(product.variant?.members.map((member) => member.sku) ?? [])]);
const seed = async (target: Kysely<never> = db) => {
  const catalog = new PluginStorageRepository<Record<string, unknown>>(target as never, COMMERCE_PLUGIN_ID, "catalog_items", []);
  for (const sku of new Set(DEMO_SKUS)) {
    if (!(await catalog.get(`item-${sku}`))) await catalog.put(`item-${sku}`, { recordKind: "catalog-item", itemId: `item-${sku}`, sku, name: sku });
  }
  return ensurePlaygroundDemoCatalog(target as never, { runtime: seededRuntime(target), origin: "https://playground.dinkuskit.com" });
};
afterEach(async () => { await db.destroy(); });

const settingsOf = () => loadMerchantStoreSettings(createSettingsAccess(new OptionsRepository(db as never), COMMERCE_PLUGIN_ID));

describe("playground visitor database state", () => {
  it("bootstraps US merchant settings once for a fresh store", async () => {
    expect((await settingsOf()).revision).toBeNull();
    await seed(db);
    const fresh = await settingsOf();
    expect(fresh.revision).not.toBeNull();
    expect(fresh.settings).toMatchObject({ storeCountry: "US", sellingCountries: ["US"], shippingCountries: ["US"] });
  });

  it("preserves saved settings, including an empty country list, across repeat seeding", async () => {
    await seed(db);
    const settings = createSettingsAccess(new OptionsRepository(db as never), COMMERCE_PLUGIN_ID);
    const before = await loadMerchantStoreSettings(settings);
    await saveMerchantStoreSettings(settings, { expectedRevision: before.revision, storeCountry: "US",
      sellingCountries: ["US"], shippingCountries: [], requirePhoneNumber: true });
    const saved = await settingsOf();
    await seed(db);
    await seed(db);
    const after = await settingsOf();
    expect(after.revision).toBe(saved.revision);
    expect(after.settings).toMatchObject({ shippingCountries: [], requirePhoneNumber: true });
  });

  it("keeps persisted checkout bindings authoritative in an existing database after re-seeding", async () => {
    await seed(db);
    const expiresAt = Date.now() + 30 * 60_000;
    await playgroundCheckoutBindingStore(db as never).put("attempt-existing", {
      recordKind: "playground-checkout-binding", attemptId: "attempt-existing", sessionId: "visitor-a", expiresAt });
    await seed(db);
    // A new store instance over the same database, as after an isolate restart.
    const reopened = playgroundCheckoutBindingStore(db as never);
    expect(await playgroundAttemptBelongsToVisitor("attempt-existing", "visitor-a", reopened)).toBe(true);
    expect(await playgroundAttemptBelongsToVisitor("attempt-existing", "visitor-b", reopened)).toBe(false);
    expect(await playgroundAttemptBelongsToVisitor("attempt-missing", "visitor-a", reopened)).toBe(false);
  });

  it("gives the playground's sample orders numbers no other order in the store has, and never counts them as the visitor's", async () => {
    const numbersIn = async (visitor: Kysely<never>) => {
      const orders = new PluginStorageRepository<OrderRecord>(visitor as never, COMMERCE_PLUGIN_ID, ORDERS_COLLECTION, []);
      const all = (await orders.query({ limit: 100 })).items.map((row) => row.data.number);
      const samples: Array<number | null | undefined> = [];
      for (const id of PLAYGROUND_SAMPLE_ORDER_IDS) samples.push((await orders.get(id))?.number);
      return { all, samples };
    };
    const nextIn = async (visitor: Kysely<never>) =>
      (await new PluginStorageRepository<{ next: number }>(visitor as never, COMMERCE_PLUGIN_ID, "order_numbers", []).get("next"))?.next;

    // An existing store that already holds placed orders #1001 to #1003.
    const placed = new PluginStorageRepository<Record<string, unknown>>(db as never, COMMERCE_PLUGIN_ID, ORDERS_COLLECTION, []);
    for (const number of [1001, 1002, 1003]) {
      await placed.put(`ord_visitor_${number}`, { number, revision: 1, paidOrder: { orderId: `ord_visitor_${number}` } });
    }
    await new PluginStorageRepository<{ next: number }>(db as never, COMMERCE_PLUGIN_ID, "order_numbers", []).put("next", { next: 1004 });
    await seed(db);
    await seed(db);
    const existing = await numbersIn(db);
    expect(existing.samples).toEqual([1004, 1005]);
    expect(new Set(existing.all).size).toBe(existing.all.length);
    expect(await nextIn(db)).toBe(1006);
    expect(await visitorOrderCount(db as never)).toBe(3);
    // A store that used the old instant demo sign-in keeps its demo shopper orders; they are not the visitor's.
    for (const id of ["ord_demo_shopper_1001", "ord_pre_upgrade_1000"]) {
      await placed.put(id, { number: 1100, revision: 1, paidOrder: { orderId: id } });
    }
    expect(await visitorOrderCount(db as never)).toBe(3);

    // A fresh store, where the samples take the first numbers.
    const fresh = await visitorDb();
    await seed(fresh);
    const later = await numbersIn(fresh);
    expect(later.samples).toEqual([1001, 1002]);
    expect(new Set(later.all).size).toBe(later.all.length);
    expect(await nextIn(fresh)).toBe(1003);
    expect(await visitorOrderCount(fresh as never)).toBe(0);
    await fresh.destroy();
  });

  it("ticks the playground tour off from what the visitor's own store holds", async () => {
    await seed(db);
    // The shipped sample's practice label and the sample orders are the playground's, not the visitor's.
    const first = await readTourState(db as never, true);
    expect(first).toEqual({ productEdited: false, paymentsConnected: false, orders: 0, labels: 0, shopVisited: false, checkoutOpen: true });
    expect(await newlyDoneSteps(db as never, tourSteps(first))).toEqual([]);

    // Change a product the way Commerce's Products page saves it.
    const items = new PluginStorageRepository<Record<string, unknown>>(db as never, COMMERCE_PLUGIN_ID, "catalog_items", []);
    const [item] = (await items.query({ limit: 1 })).items;
    await items.put(item!.id, { ...item!.data, title: "Renamed by the visitor" });

    // Finish Payments' pretend Connect through the stand-in, inside the visitor's request.
    const network = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("network", { status: 599 }));
    const sharedEnv = { PAYMENTS_STORE_KEY: "shared-payments-store-key-across-visitors" };
    const standIn = playgroundDinkusKitFetch(network as unknown as typeof fetch, { env: () => sharedEnv, origin: () => "https://playground.dinkuskit.com" });
    // Concurrent Connects on a DB store distinct pending records (neither invalidates the other).
    const verifier = "existing-state-pkce-verifier-0123456789abcdef";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const verifier2 = "existing-state-pkce-verifier-fedcba9876543210";
    const challenge2 = createHash("sha256").update(verifier2).digest("base64url");
    const [started, started2] = await Promise.all([
      runWithContext({ editMode: false, db } as never, async () =>
        (await standIn("https://dinkuskit.com/api/store-connections", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: challenge }),
        })).json() as Promise<{ connection_id: string }>),
      runWithContext({ editMode: false, db } as never, async () =>
        (await standIn("https://dinkuskit.com/api/store-connections", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: challenge2 }),
        })).json() as Promise<{ connection_id: string }>),
    ]);
    // A second visitor DB sharing the exact same PAYMENTS_STORE_KEY cannot redeem this DB's connection_id.
    const otherVisitorDb = await visitorDb();
    try {
      const otherDbAttempt = await runWithContext({ editMode: false, db: otherVisitorDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: started.connection_id, code_verifier: verifier }),
      }));
      expect(otherDbAttempt.status).toBe(400);
    } finally {
      await otherVisitorDb.destroy();
    }
    // Atomic DB compareAndDelete: two concurrent exchanges of the same connection_id yield strictly one 200 and one 400.
    const [r1, r2] = await Promise.all([
      runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: started.connection_id, code_verifier: verifier }),
      })),
      runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: started.connection_id, code_verifier: verifier }),
      })),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 400]);

    // Page-boundary pruning (>64 expired pending rows + 2 live pending rows): ascending expiry-key ordering
    // sweeps all 68 expired rows across two 64-row pages while keeping live rows intact.
    const secondWrapper = playgroundDinkusKitFetch(network as unknown as typeof fetch, { env: () => sharedEnv, origin: () => "https://playground.dinkuskit.com" });
    const optionsRepo = new OptionsRepository(db as never);
    const staleBase = Date.now() - 120_000;
    const futureAt = Date.now() + 240_000;
    const staleKeys: string[] = [];
    for (let i = 0; i < 68; i += 1) {
      const staleAt = staleBase + i;
      const key = `plugin:dinkuskit-playground:connect-pending:${String(staleAt).padStart(16, "0")}:stale_${String(i).padStart(2, "0")}`;
      staleKeys.push(key);
      await optionsRepo.set(key, { clientId: "dinkus-payments-emdash", challenge, expiresAt: staleAt });
    }
    const liveKey1 = `plugin:dinkuskit-playground:connect-pending:${String(futureAt).padStart(16, "0")}:live_01`;
    const liveKey2 = `plugin:dinkuskit-playground:connect-pending:${String(futureAt + 1).padStart(16, "0")}:live_02`;
    await optionsRepo.set(liveKey1, { clientId: "dinkus-payments-emdash", challenge, expiresAt: futureAt });
    await optionsRepo.set(liveKey2, { clientId: "dinkus-payments-emdash", challenge, expiresAt: futureAt + 1 });

    // A DB outage specifically on the atomic delete step (after getVersioned succeeds) returns 503
    // and leaves the pending connection unconsumed so a retry succeeds.
    const failDeleteDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "deleteFrom") return () => { throw new Error("d1 delete down"); };
        if (prop === "transaction") {
          return () => ({ execute: (fn: (trx: object) => Promise<unknown>) => fn(failDeleteDb) });
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const deleteDownToken = await runWithContext({ editMode: false, db: failDeleteDb } as never, () => secondWrapper("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: started2.connection_id, code_verifier: verifier2 }),
    }));
    expect(deleteDownToken.status).toBe(503);

    // Signing failure BEFORE compareAndDelete returns 503 and leaves the pending connection intact and retryable.
    const signFailSpy = vi.spyOn(crypto.subtle, "sign").mockRejectedValueOnce(new Error("subtle sign down"));
    const signFailedToken = await runWithContext({ editMode: false, db } as never, () => secondWrapper("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: started2.connection_id, code_verifier: verifier2 }),
    }));
    signFailSpy.mockRestore();
    expect(signFailedToken.status).toBe(503);

    // Retry on healthy DB succeeds across the second wrapper and advertises floored remaining expires_in.
    const beforeExchangeMs = Date.now();
    const secondExchanged = await runWithContext({ editMode: false, db } as never, () => secondWrapper("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: started2.connection_id, code_verifier: verifier2 }),
    }));
    expect(secondExchanged.status).toBe(200);
    const exchangedBody = await secondExchanged.json() as { access_token: string; expires_in: number; store_key: string };
    const jwtPayload = JSON.parse(Buffer.from(exchangedBody.access_token.split(".")[1]!, "base64url").toString("utf8")) as { iat: number; exp: number };
    expect(exchangedBody.expires_in).toBeGreaterThan(0);
    expect(exchangedBody.expires_in).toBeLessThanOrEqual(Math.floor(jwtPayload.exp - beforeExchangeMs / 1000));
    expect(exchangedBody.store_key).toMatch(/^dk_store_[A-Za-z0-9_-]{43}$/u);

    // Cross-isolate cold reload of persisted signing key & store_key: wrap `db` in a distinct handle object
    // so `dbSigningKeys` WeakMap misses and reloads the persisted JWK signing key from SQLite.
    const coldDbHandle: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const thirdWrapper = playgroundDinkusKitFetch(network as unknown as typeof fetch, { env: () => sharedEnv, origin: () => "https://playground.dinkuskit.com" });
    const jwks1 = await runWithContext({ editMode: false, db } as never, async () =>
      (await secondWrapper("https://dinkuskit.com/account/.well-known/jwks.json")).json() as Promise<{ keys: { kid: string }[] }>);
    const jwks3 = await runWithContext({ editMode: false, db: coldDbHandle } as never, async () =>
      (await thirdWrapper("https://dinkuskit.com/account/.well-known/jwks.json")).json() as Promise<{ keys: { kid: string }[] }>);
    expect(jwks3.keys[0]!.kid).toBe(jwks1.keys[0]!.kid);
    const crossIsolateStatus = await runWithContext({ editMode: false, db: coldDbHandle } as never, () => thirdWrapper("https://payments.dinkuskit.com/v1/status", {
      headers: { authorization: `Bearer ${exchangedBody.access_token}` },
    }));
    expect(crossIsolateStatus.status).toBe(200);
    const crossIsolatePass = await runWithContext({ editMode: false, db: coldDbHandle } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${exchangedBody.store_key}` },
      body: JSON.stringify({ site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" }),
    }));
    expect(crossIsolatePass.status).toBe(200);

    // Concurrent distinct Connect redemptions for the same plugin both stay active (out-of-order 200s never 401),
    // and in non-transactional D1 fallback a failed tour-marker write never fails a committed redemption with 503.
    const concV1 = "concurrent-key-verifier-1-0123456789abcdef01";
    const concC1 = createHash("sha256").update(concV1).digest("base64url");
    const concV2 = "concurrent-key-verifier-2-0123456789abcdef02";
    const concC2 = createHash("sha256").update(concV2).digest("base64url");
    const [concStart1, concStart2] = await Promise.all([
      runWithContext({ editMode: false, db } as never, async () =>
        (await standIn("https://dinkuskit.com/api/store-connections", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: concC1 }),
        })).json() as Promise<{ connection_id: string }>),
      runWithContext({ editMode: false, db } as never, async () =>
        (await standIn("https://dinkuskit.com/api/store-connections", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: concC2 }),
        })).json() as Promise<{ connection_id: string }>),
    ]);
    let nonTxInsertCalls = 0;
    const nonTxTourFailDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => ({ execute: async () => { throw new Error("Transactions are not supported"); } });
        }
        if (prop === "insertInto") {
          return (table: string) => {
            nonTxInsertCalls += 1;
            // Insert #1 is candidate store_key, #2 is flatten to plain string, #3 is tour marker (fails).
            if (nonTxInsertCalls === 3) throw new Error("tour marker write failed");
            const origInsert = (target as { insertInto: (t: string) => unknown }).insertInto;
            return origInsert.call(target, table);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const [concRes1, concRes2] = await Promise.all([
      runWithContext({ editMode: false, db: nonTxTourFailDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: concStart1.connection_id, code_verifier: concV1 }),
      })),
      runWithContext({ editMode: false, db } as never, () => secondWrapper("https://dinkuskit.com/api/store-connections/token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: concStart2.connection_id, code_verifier: concV2 }),
      })),
    ]);
    expect(concRes1.status).toBe(200);
    expect(concRes2.status).toBe(200);
    const concKey1 = (await concRes1.json() as { store_key: string }).store_key;
    const concKey2 = (await concRes2.json() as { store_key: string }).store_key;
    expect((await runWithContext({ editMode: false, db } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${concKey1}` },
      body: JSON.stringify({ site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" }),
    }))).status).toBe(200);
    expect((await runWithContext({ editMode: false, db } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${concKey2}` },
      body: JSON.stringify({ site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" }),
    }))).status).toBe(200);

    const isolatedVisitorDb = await visitorDb();
    try {
      const foreignJwks = await runWithContext({ editMode: false, db: isolatedVisitorDb } as never, async () =>
        (await thirdWrapper("https://dinkuskit.com/account/.well-known/jwks.json")).json() as Promise<{ keys: { kid: string }[] }>);
      expect(foreignJwks.keys[0]!.kid).not.toBe(jwks1.keys[0]!.kid);
      expect((await runWithContext({ editMode: false, db: isolatedVisitorDb } as never, () => thirdWrapper("https://payments.dinkuskit.com/v1/status", {
        headers: { authorization: `Bearer ${exchangedBody.access_token}` },
      }))).status).toBe(401);
      // Visitor 1's stand-in key is fenced locally (401, never forwarded upstream) even on visitor 2's DB.
      expect((await runWithContext({ editMode: false, db: isolatedVisitorDb } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${exchangedBody.store_key}` },
        body: JSON.stringify({ site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" }),
      }))).status).toBe(401);
      expect((await runWithContext({ editMode: false, db: isolatedVisitorDb } as never, () => thirdWrapper("https://evil.example/leak", {
        headers: { authorization: `Bearer ${exchangedBody.store_key}` },
      }))).status).toBe(401);
      expect(network).not.toHaveBeenCalled();
    } finally {
      await isolatedVisitorDb.destroy();
    }

    // Store-key classification is 100% synchronous (zero DB await before pass-through):
    // external Request headers, oversized mutable Uint8Array, and mutable FormData are forwarded
    // synchronously before post-call caller mutation can execute.
    const externalKeyForMut = `dk_store_${"x".repeat(43)}`;
    const mutHeaderReq = new Request("https://external.example/cold-db-mut", {
      headers: { authorization: `Bearer ${externalKeyForMut}` },
    });
    const mutHeaderPromise = runWithContext({ editMode: false, db: coldDbHandle } as never, () => thirdWrapper(mutHeaderReq));
    expect(network).toHaveBeenCalledTimes(1);
    mutHeaderReq.headers.set("authorization", `Bearer ${exchangedBody.store_key}`);
    expect((await mutHeaderPromise).status).toBe(599);
    const forwardedMutReq = network.mock.calls.at(-1)![0] as Request;
    expect(forwardedMutReq.headers.get("authorization")).toBe(`Bearer ${externalKeyForMut}`);
    network.mockClear();

    const syncSnapshots: Array<{ kind: string; firstByte?: number; formVal?: string | null }> = [];
    const syncCaptureNet = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body instanceof Uint8Array) {
        syncSnapshots.push({ kind: "bytes", firstByte: init.body[0] });
      } else if (init?.body instanceof FormData) {
        syncSnapshots.push({ kind: "form", formVal: init.body.get("field") as string | null });
      } else {
        syncSnapshots.push({ kind: "other" });
      }
      return new Response("upstream", { status: 599 });
    });
    const syncCaptureWrapper = playgroundDinkusKitFetch(syncCaptureNet as unknown as typeof fetch, {
      env: () => ({}),
      origin: () => "https://playground.dinkuskit.com",
    });
    const coldPassReq = new Request("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${externalKeyForMut}` },
      body: JSON.stringify({ site_id: "s", scope: "payments:checkout", audience: "dinkus-payments" }),
    });
    const coldPassPromise = runWithContext({ editMode: false, db: coldDbHandle } as never, () => syncCaptureWrapper(coldPassReq));
    expect(syncCaptureNet).toHaveBeenCalledTimes(1);
    await expect(coldPassReq.text()).rejects.toThrow();
    expect((await coldPassPromise).status).toBe(599);
    const oversizedMutBytes = new Uint8Array(200 * 1024);
    oversizedMutBytes[0] = 0x41;
    const oversizedPromise = runWithContext({ editMode: false, db: coldDbHandle } as never, () => syncCaptureWrapper("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/octet-stream", authorization: `Bearer ${externalKeyForMut}` },
      body: oversizedMutBytes,
    }));
    oversizedMutBytes[0] = 0xff;
    expect((await oversizedPromise).status).toBe(599);
    expect(syncSnapshots[1]).toEqual({ kind: "bytes", firstByte: 0x41 });
    const mutForm = new FormData();
    mutForm.set("field", "before-mutation");
    const formPromise = runWithContext({ editMode: false, db: coldDbHandle } as never, () => syncCaptureWrapper("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { authorization: `Bearer ${externalKeyForMut}` },
      body: mutForm,
    }));
    mutForm.set("field", "tampered-after-call");
    expect((await formPromise).status).toBe(599);
    expect(syncSnapshots[2]).toEqual({ kind: "form", formVal: "before-mutation" });

    // Pre-upgrade deployed deterministic legacy key is fenced locally (401, never leaks to network) synchronously.
    const legacyKey = `dk_store_${createHash("sha256").update("dinkuskit-playground-stand-in:key:dinkus-commerce-emdash").digest("base64url")}`;
    expect((await runWithContext({ editMode: false, db } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${legacyKey}` },
      body: JSON.stringify({ site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" }),
    }))).status).toBe(401);
    expect((await runWithContext({ editMode: false, db } as never, () => thirdWrapper("https://evil.example/leak", {
      headers: { authorization: `Bearer ${legacyKey}` },
    }))).status).toBe(401);
    expect(network).not.toHaveBeenCalled();

    // D1 non-transactional fallback: if store_key insert fails BEFORE pending-ID deletion,
    // redemption returns 503 AND the pending ID stays intact so retrying succeeds with 200.
    const d1FailKeyVerifier = "d1-fail-key-write-verifier-0123456789abcdef01";
    const d1FailKeyChallenge = createHash("sha256").update(d1FailKeyVerifier).digest("base64url");
    const d1FailKeyStart = await runWithContext({ editMode: false, db } as never, async () =>
      (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: d1FailKeyChallenge }),
      })).json() as Promise<{ connection_id: string }>);
    const nonTxFailKeyDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => ({ execute: async () => { throw new Error("transactions are not supported"); } });
        }
        if (prop === "insertInto") {
          return () => { throw new Error("store_key write failed"); };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const d1KeyFailRes = await runWithContext({ editMode: false, db: nonTxFailKeyDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: d1FailKeyStart.connection_id, code_verifier: d1FailKeyVerifier }),
    }));
    expect(d1KeyFailRes.status).toBe(503);
    const d1KeyRetryRes = await runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: d1FailKeyStart.connection_id, code_verifier: d1FailKeyVerifier }),
    }));
    expect(d1KeyRetryRes.status).toBe(200);

    // Recursive Kysely query-builder proxy wrapper so chained immutable builders keep the fault hook.
    const wrapBuilder = <T extends object>(
      builder: T,
      onExec: (fn: () => Promise<unknown>) => Promise<unknown>,
    ): T => new Proxy(builder, {
      get(bTarget, bProp, bRecv) {
        if (bProp === "executeTakeFirst" || bProp === "execute") {
          return () => onExec(() => (bTarget as Record<string, () => Promise<unknown>>)[bProp]!());
        }
        const bv: unknown = Reflect.get(bTarget, bProp, bRecv);
        if (typeof bv !== "function") return bv;
        return (...args: unknown[]) => {
          const res = (bv as (...a: unknown[]) => unknown).apply(bTarget, args);
          if (typeof res === "object" && res !== null && !("then" in res)) {
            return wrapBuilder(res as object, onExec);
          }
          return res;
        };
      },
    });

    // D1 ambiguous commit CAS ack (compareAndSet committed `status = 'redeemed'` on D1 before throwing):
    // fault genuinely executes (`ambigThrowCount === 1`), readback recovers, returns 200, and replay fails 400!
    const d1AmbigVerifier = "d1-ambiguous-delete-ack-verifier-0123456789ab";
    const d1AmbigChallenge = createHash("sha256").update(d1AmbigVerifier).digest("base64url");
    const d1AmbigStart = await runWithContext({ editMode: false, db } as never, async () =>
      (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: d1AmbigChallenge }),
      })).json() as Promise<{ connection_id: string }>);
    let ambigUpdateOnce = false;
    let ambigThrowCount = 0;
    const nonTxAmbigCommitDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => ({ execute: async () => { throw new Error("transactions are not supported"); } });
        }
        if (prop === "updateTable" && !ambigUpdateOnce) {
          ambigUpdateOnce = true;
          return (table: string) => {
            const origUpd = (target as { updateTable: (t: string) => object }).updateTable;
            return wrapBuilder(origUpd.call(target, table), async (exec) => {
              await exec();
              ambigThrowCount += 1;
              throw new Error("ambiguous D1 commit CAS ack lost");
            });
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const d1AmbigRes = await runWithContext({ editMode: false, db: nonTxAmbigCommitDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: d1AmbigStart.connection_id, code_verifier: d1AmbigVerifier }),
    }));
    expect(ambigThrowCount).toBe(1);
    expect(d1AmbigRes.status).toBe(200);
    const d1AmbigKey = (await d1AmbigRes.json() as { store_key: string }).store_key;
    expect((await runWithContext({ editMode: false, db } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${d1AmbigKey}` },
      body: JSON.stringify({ site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" }),
    }))).status).toBe(200);
    expect((await runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: d1AmbigStart.connection_id, code_verifier: d1AmbigVerifier }),
    }))).status).toBe(400);

    // D1 ambiguous commit CAS ack AND failed readback -> 503 on first call, then PKCE-verified retry
    // recovers the exact committed store_key with 200 (and a second retry fails with 400).
    const d1BothFailVerifier = "d1-ambig-cas-and-readback-fail-0123456789abcd";
    const d1BothFailChallenge = createHash("sha256").update(d1BothFailVerifier).digest("base64url");
    const d1BothFailStart = await runWithContext({ editMode: false, db } as never, async () =>
      (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: d1BothFailChallenge }),
      })).json() as Promise<{ connection_id: string }>);
    let bothUpdateCount = 0;
    let bothReadbackFailCount = 0;
    let failNextSelect = false;
    const nonTxBothFailDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => ({ execute: async () => { throw new Error("transactions are not supported"); } });
        }
        if (prop === "updateTable" && bothUpdateCount === 0) {
          return (table: string) => {
            const origUpd = (target as { updateTable: (t: string) => object }).updateTable;
            return wrapBuilder(origUpd.call(target, table), async (exec) => {
              await exec();
              bothUpdateCount += 1;
              failNextSelect = true;
              throw new Error("ambiguous D1 commit CAS ack lost");
            });
          };
        }
        if (prop === "selectFrom" && failNextSelect) {
          return (table: string) => {
            const origSel = (target as { selectFrom: (t: string) => object }).selectFrom;
            return wrapBuilder(origSel.call(target, table), async () => {
              failNextSelect = false;
              bothReadbackFailCount += 1;
              throw new Error("D1 readback also failed");
            });
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const d1BothRes1 = await runWithContext({ editMode: false, db: nonTxBothFailDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: d1BothFailStart.connection_id, code_verifier: d1BothFailVerifier }),
    }));
    expect(bothUpdateCount).toBe(1);
    expect(bothReadbackFailCount).toBe(1);
    expect(d1BothRes1.status).toBe(503);
    // Wrong verifier cannot recover the committed key.
    expect((await runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: d1BothFailStart.connection_id, code_verifier: "wrong-verifier-cannot-recover-0123456789abcde" }),
    }))).status).toBe(400);
    // Valid PKCE retry recovers the exact winning key with 200, and a subsequent replay returns 400.
    const d1BothRetryRes = await runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: d1BothFailStart.connection_id, code_verifier: d1BothFailVerifier }),
    }));
    expect(d1BothRetryRes.status).toBe(200);
    const d1BothKey = (await d1BothRetryRes.json() as { store_key: string }).store_key;
    expect((await runWithContext({ editMode: false, db } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${d1BothKey}` },
      body: JSON.stringify({ site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" }),
    }))).status).toBe(200);
    expect((await runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: d1BothFailStart.connection_id, code_verifier: d1BothFailVerifier }),
    }))).status).toBe(400);

    // D1 exclusive delivery race: normal commit winner writes `delivered: false` and pauses BEFORE
    // `claimDbConnectDelivery`; concurrent recovery wins 200 and normal winner returns 400 (ZERO duplicate delivery!).
    const exclV = "d1-exclusive-delivery-race-verifier-0123456789";
    const exclC = createHash("sha256").update(exclV).digest("base64url");
    const exclStart = await runWithContext({ editMode: false, db } as never, async () =>
      (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: exclC }),
      })).json() as Promise<{ connection_id: string }>);
    let exclCommitDone!: () => void;
    const exclCommitReady = new Promise<void>((resolve) => { exclCommitDone = resolve; });
    let releaseExclWinner!: () => void;
    const exclWinnerGate = new Promise<void>((resolve) => { releaseExclWinner = resolve; });
    let exclUpdates = 0;
    const nonTxExclRaceDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => ({ execute: async () => { throw new Error("transactions are not supported"); } });
        }
        if (prop === "updateTable" && exclUpdates === 0) {
          return (table: string) => {
            const origUpd = (target as { updateTable: (t: string) => object }).updateTable;
            return wrapBuilder(origUpd.call(target, table), async (exec) => {
              exclUpdates += 1;
              const r = await exec();
              exclCommitDone();
              await exclWinnerGate;
              return r;
            });
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const exclWinnerPromise = runWithContext({ editMode: false, db: nonTxExclRaceDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: exclStart.connection_id, code_verifier: exclV }),
    }));
    await exclCommitReady;
    const exclRecoveryRes = await runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: exclStart.connection_id, code_verifier: exclV }),
    }));
    releaseExclWinner();
    const exclWinnerRes = await exclWinnerPromise;
    expect(exclRecoveryRes.status).toBe(200);
    expect(exclWinnerRes.status).toBe(400);

    // D1 recovery delivery-claim ambiguous ack: delivery claim commits `delivered: true, deliveryOwner`
    // then throws -> readback recognizes `deliveryOwner` and STILL returns 200 (replay returns 400).
    const recAckV = "d1-recovery-claim-ambiguous-ack-0123456789abcd";
    const recAckC = createHash("sha256").update(recAckV).digest("base64url");
    const recAckStart = await runWithContext({ editMode: false, db } as never, async () =>
      (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: recAckC }),
      })).json() as Promise<{ connection_id: string }>);
    let recStage = 0;
    let recFailSelect = false;
    const nonTxRecSeedDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => ({ execute: async () => { throw new Error("transactions are not supported"); } });
        }
        if (prop === "updateTable" && recStage === 0) {
          return (table: string) => {
            const origUpd = (target as { updateTable: (t: string) => object }).updateTable;
            return wrapBuilder(origUpd.call(target, table), async (exec) => {
              await exec();
              recStage = 1;
              recFailSelect = true;
              throw new Error("ambiguous commit ack");
            });
          };
        }
        if (prop === "selectFrom" && recFailSelect) {
          return (table: string) => {
            const origSel = (target as { selectFrom: (t: string) => object }).selectFrom;
            return wrapBuilder(origSel.call(target, table), async () => {
              recFailSelect = false;
              throw new Error("readback failed");
            });
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    expect((await runWithContext({ editMode: false, db: nonTxRecSeedDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: recAckStart.connection_id, code_verifier: recAckV }),
    }))).status).toBe(503);
    let deliveryClaimAckThrows = 0;
    const nonTxRecClaimAckFailDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "updateTable" && deliveryClaimAckThrows === 0) {
          return (table: string) => {
            const origUpd = (target as { updateTable: (t: string) => object }).updateTable;
            return wrapBuilder(origUpd.call(target, table), async (exec) => {
              await exec();
              deliveryClaimAckThrows += 1;
              throw new Error("ambiguous delivery-claim ack lost");
            });
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const recAckRes = await runWithContext({ editMode: false, db: nonTxRecClaimAckFailDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: recAckStart.connection_id, code_verifier: recAckV }),
    }));
    expect(deliveryClaimAckThrows).toBe(1);
    expect(recAckRes.status).toBe(200);
    expect((await runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: recAckStart.connection_id, code_verifier: recAckV }),
    }))).status).toBe(400);

    // D1 delayed winner: Candidate A writes its candidate row and pauses BEFORE commit CAS;
    // 4 newer D1 redemptions commit first; delayed Candidate A then commits and enters the active 4!
    const delayedVerifier = "d1-delayed-winner-sort-order-0123456789abcdef";
    const delayedChallenge = createHash("sha256").update(delayedVerifier).digest("base64url");
    const delayedStart = await runWithContext({ editMode: false, db } as never, async () =>
      (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: delayedChallenge }),
      })).json() as Promise<{ connection_id: string }>);
    let candidateInserted!: () => void;
    const candidateInsertedReady = new Promise<void>((resolve) => { candidateInserted = resolve; });
    let releaseDelayedCommit!: () => void;
    const delayedCommitGate = new Promise<void>((resolve) => { releaseDelayedCommit = resolve; });
    let delayedInsertCount = 0;
    const nonTxDelayedDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => ({ execute: async () => { throw new Error("transactions are not supported"); } });
        }
        if (prop === "insertInto" && delayedInsertCount === 0) {
          return (table: string) => {
            const origIns = (target as { insertInto: (t: string) => object }).insertInto;
            return wrapBuilder(origIns.call(target, table), async (exec) => {
              delayedInsertCount += 1;
              const r = await exec();
              candidateInserted();
              await delayedCommitGate;
              return r;
            });
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const delayedPromise = runWithContext({ editMode: false, db: nonTxDelayedDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: delayedStart.connection_id, code_verifier: delayedVerifier }),
    }));
    await candidateInsertedReady;
    for (let i = 0; i < 4; i += 1) {
      const fastV = `d1-fast-commit-ahead-of-delayed-${String(i).padStart(2, "0")}-0123456789`;
      const fastC = createHash("sha256").update(fastV).digest("base64url");
      const fastS = await runWithContext({ editMode: false, db } as never, async () =>
        (await standIn("https://dinkuskit.com/api/store-connections", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: fastC }),
        })).json() as Promise<{ connection_id: string }>);
      const fastT = await runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: fastS.connection_id, code_verifier: fastV }),
      }));
      expect(fastT.status).toBe(200);
    }
    releaseDelayedCommit();
    const delayedRes = await delayedPromise;
    expect(delayedRes.status).toBe(200);
    const delayedKey = (await delayedRes.json() as { store_key: string }).store_key;
    expect((await runWithContext({ editMode: false, db } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${delayedKey}` },
      body: JSON.stringify({ site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" }),
    }))).status).toBe(200);

    // D1 failed flatten: key stays active even after the 5-minute pending-connection expiry sweep runs!
    const flattenFailDb = await visitorDb();
    try {
      const ffV = "d1-failed-flatten-survives-expiry-0123456789a";
      const ffC = createHash("sha256").update(ffV).digest("base64url");
      const ffStart = await runWithContext({ editMode: false, db: flattenFailDb } as never, async () =>
        (await standIn("https://dinkuskit.com/api/store-connections", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: ffC }),
        })).json() as Promise<{ connection_id: string }>);
      let ffCommitted = false;
      let ffFlattenFailed = 0;
      const nonTxFlattenFailDb: object = new Proxy(flattenFailDb as object, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return () => ({ execute: async () => { throw new Error("transactions are not supported"); } });
          }
          if (prop === "updateTable") {
            return (table: string) => {
              const origUpd = (target as { updateTable: (t: string) => object }).updateTable;
              return wrapBuilder(origUpd.call(target, table), async (exec) => {
                const res = await exec();
                ffCommitted = true;
                return res;
              });
            };
          }
          if (prop === "insertInto") {
            return (table: string) => {
              const origIns = (target as { insertInto: (t: string) => object }).insertInto;
              return wrapBuilder(origIns.call(target, table), async (exec) => {
                if (ffCommitted && ffFlattenFailed === 0) {
                  ffFlattenFailed += 1;
                  throw new Error("D1 post-commit flatten write failed");
                }
                return await exec();
              });
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
      const ffRes = await runWithContext({ editMode: false, db: nonTxFlattenFailDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: ffStart.connection_id, code_verifier: ffV }),
      }));
      expect(ffFlattenFailed).toBe(1);
      expect(ffRes.status).toBe(200);
      const ffKey = (await ffRes.json() as { store_key: string }).store_key;
      // Replay is blocked with 400 (delivered: true).
      expect((await runWithContext({ editMode: false, db: flattenFailDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: ffStart.connection_id, code_verifier: ffV }),
      }))).status).toBe(400);
      // Advance wall clock > 5 minutes and trigger pruneDbPendingConnections via a new Connect request.
      const ffRealNow = Date.now.bind(Date);
      const ffNowSpy = vi.spyOn(Date, "now").mockImplementation(() => ffRealNow() + 10 * 60_000);
      try {
        expect((await runWithContext({ editMode: false, db: flattenFailDb } as never, () => standIn("https://dinkuskit.com/api/store-connections", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: ffC }),
        }))).status).toBe(200);
      } finally {
        ffNowSpy.mockRestore();
      }
      // Unflattened key STILL returns 200 on /api/store-passes after expiry sweep!
      expect((await runWithContext({ editMode: false, db: flattenFailDb } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ffKey}` },
        body: JSON.stringify({ site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" }),
      }))).status).toBe(200);
    } finally {
      await flattenFailDb.destroy();
    }

    // Pre-commit abort inside commitConnectRedemption returns structured 503 (never rejects fetch).
    const preAbortVerifier = "pre-commit-abort-structured-503-0123456789abc";
    const preAbortChallenge = createHash("sha256").update(preAbortVerifier).digest("base64url");
    const preAbortStart = await runWithContext({ editMode: false, db } as never, async () =>
      (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: preAbortChallenge }),
      })).json() as Promise<{ connection_id: string }>);
    const preAbortCtrl = new AbortController();
    const preAbortDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => ({
            execute: async (fn: (trx: unknown) => Promise<unknown>) => {
              preAbortCtrl.abort();
              return await (target as { transaction: () => { execute: (cb: (trx: unknown) => Promise<unknown>) => Promise<unknown> } }).transaction().execute(fn);
            },
          });
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const preAbortRes = await runWithContext({ editMode: false, db: preAbortDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      signal: preAbortCtrl.signal,
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: preAbortStart.connection_id, code_verifier: preAbortVerifier }),
    }));
    expect(preAbortRes.status).toBe(503);
    // Retrying the pre-commit aborted connection succeeds cleanly (proving rollback kept it intact).
    const preAbortRetryRes = await runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: preAbortStart.connection_id, code_verifier: preAbortVerifier }),
    }));
    expect(preAbortRetryRes.status).toBe(200);

    // Late abort AFTER commit succeeds still returns 200 carrying the committed store_key (never discarded).
    const lateAbortVerifier = "late-abort-after-commit-verifier-0123456789ab";
    const lateAbortChallenge = createHash("sha256").update(lateAbortVerifier).digest("base64url");
    const lateAbortStart = await runWithContext({ editMode: false, db } as never, async () =>
      (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: lateAbortChallenge }),
      })).json() as Promise<{ connection_id: string }>);
    const lateAbortCtrl = new AbortController();
    const abortAfterCommitDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => ({
            execute: async (fn: (trx: unknown) => Promise<unknown>) => {
              const txResult = await (target as { transaction: () => { execute: (cb: (trx: unknown) => Promise<unknown>) => Promise<unknown> } }).transaction().execute(fn);
              lateAbortCtrl.abort();
              return txResult;
            },
          });
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const lateAbortRes = await runWithContext({ editMode: false, db: abortAfterCommitDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      signal: lateAbortCtrl.signal,
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: lateAbortStart.connection_id, code_verifier: lateAbortVerifier }),
    }));
    expect(lateAbortRes.status).toBe(200);
    const lateAbortBody = await lateAbortRes.json() as { store_key: string; expires_in: number };
    expect(lateAbortBody.store_key).toMatch(/^dk_store_[A-Za-z0-9_-]{43}$/u);

    // Delayed transactional commit: if wall clock advances past JWT exp after commit completes,
    // expires_in is computed AFTER commit and publishes 0 (never a stale positive lifetime).
    const delayedExpVerifier = "delayed-commit-exp-verifier-0123456789abcdef0";
    const delayedExpChallenge = createHash("sha256").update(delayedExpVerifier).digest("base64url");
    const delayedExpStart = await runWithContext({ editMode: false, db } as never, async () =>
      (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: delayedExpChallenge }),
      })).json() as Promise<{ connection_id: string }>);
    let delayedNow = Date.now();
    const delayedNowSpy = vi.spyOn(Date, "now").mockImplementation(() => delayedNow);
    const delayedCommitDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => ({
            execute: async (fn: (trx: unknown) => Promise<unknown>) => {
              const txResult = await (target as { transaction: () => { execute: (cb: (trx: unknown) => Promise<unknown>) => Promise<unknown> } }).transaction().execute(fn);
              delayedNow += 10 * 60_000;
              return txResult;
            },
          });
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const delayedExpRes = await runWithContext({ editMode: false, db: delayedCommitDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: delayedExpStart.connection_id, code_verifier: delayedExpVerifier }),
    }));
    delayedNowSpy.mockRestore();
    expect(delayedExpRes.status).toBe(200);
    expect((await delayedExpRes.json() as { expires_in: number }).expires_in).toBe(0);

    // 5 sequential DB redemptions immediately evict key #1 (401, never leaks to network) without another Connect,
    // and even with 65 pre-existing store-key rows, the newest 4 keys immediately return 200 (never truncated by ASC LIMIT 64).
    const burstIds: Array<{ id: string; verifier: string }> = [];
    for (let i = 0; i < 5; i += 1) {
      const verifier = `five-seq-redemptions-verifier-${String(i).padStart(2, "0")}-0123456789abcdef`;
      const challengeForBurst = createHash("sha256").update(verifier).digest("base64url");
      const startedBurst = await runWithContext({ editMode: false, db } as never, async () =>
        (await standIn("https://dinkuskit.com/api/store-connections", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: challengeForBurst }),
        })).json() as Promise<{ connection_id: string }>);
      burstIds.push({ id: startedBurst.connection_id, verifier });
    }
    const fiveKeys: string[] = [];
    for (const item of burstIds) {
      const tokRes = await runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: item.id, code_verifier: item.verifier }),
      }));
      expect(tokRes.status).toBe(200);
      fiveKeys.push((await tokRes.json() as { store_key: string }).store_key);
    }
    expect((await runWithContext({ editMode: false, db } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${fiveKeys[0]!}` },
      body: JSON.stringify({ site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" }),
    }))).status).toBe(401);
    expect(network).not.toHaveBeenCalled();
    for (let i = 1; i < 5; i += 1) {
      expect((await runWithContext({ editMode: false, db } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${fiveKeys[i]!}` },
        body: JSON.stringify({ site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" }),
      }))).status).toBe(200);
    }
    // D1 non-transactional 3-phase CAS: with 4 active keys and 2 concurrent retries for one connection_id,
    // strictly [200, 400] occur and all 4 newest valid keys remain active (loser never triggers over-pruning to 3).
    const d1RaceV = "d1-concurrent-retry-no-overprune-0123456789ab";
    const d1RaceC = createHash("sha256").update(d1RaceV).digest("base64url");
    const d1RaceStart = await runWithContext({ editMode: false, db } as never, async () =>
      (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: d1RaceC }),
      })).json() as Promise<{ connection_id: string }>);
    const nonTxDb: object = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => ({ execute: async () => { throw new Error("transactions are not supported"); } });
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const [d1RaceRes1, d1RaceRes2] = await Promise.all([
      runWithContext({ editMode: false, db: nonTxDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: d1RaceStart.connection_id, code_verifier: d1RaceV }),
      })),
      runWithContext({ editMode: false, db: nonTxDb } as never, () => secondWrapper("https://dinkuskit.com/api/store-connections/token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: d1RaceStart.connection_id, code_verifier: d1RaceV }),
      })),
    ]);
    expect([d1RaceRes1.status, d1RaceRes2.status].sort()).toEqual([200, 400]);
    const winnerRes = d1RaceRes1.status === 200 ? d1RaceRes1 : d1RaceRes2;
    const d1RaceWinnerKey = (await winnerRes.json() as { store_key: string }).store_key;
    for (const activeKey of [fiveKeys[2]!, fiveKeys[3]!, fiveKeys[4]!, d1RaceWinnerKey]) {
      expect((await runWithContext({ editMode: false, db } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${activeKey}` },
        body: JSON.stringify({ site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" }),
      }))).status).toBe(200);
    }

    // Seed 65 older unpruned rows directly (simulating 65 D1 redemptions where best-effort prune failed)
    // and verify ORDER BY name DESC LIMIT 4 still serves the newest 4 keys immediately with 200.
    for (let i = 0; i < 65; i += 1) {
      await optionsRepo.set(
        `plugin:dinkuskit-playground:store-key:dinkus-ship-emdash:${String(1000 + i).padStart(16, "0")}:000000:old${i}`,
        `dk_store_${String(i).padStart(43, "0")}`,
      );
    }
    expect((await runWithContext({ editMode: false, db } as never, () => thirdWrapper("https://dinkuskit.com/api/store-passes", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${fiveKeys[4]!}` },
      body: JSON.stringify({ site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" }),
    }))).status).toBe(200);

    // Cross-handle DB checkout reservation cannot be reclaimed by a second DB handle even after >60s
    // while the first visitor is still awaiting the real-pass broker.
    const dbCheckoutEnv = {
      DINKUS_CHECKOUT_ENABLED: "1",
      PAYMENTS_URL: "https://payments.dinkuskit.com",
      PAYMENTS_STORE_KEY: `dk_store_${"p".repeat(43)}`,
      PAYMENTS_STRIPE_ACCOUNT_ID: "acct_TEST1",
      EMDASH_SITE_URL: "https://playground.dinkuskit.com",
    };
    let releaseDbBroker!: () => void;
    const dbBrokerSpy = vi.fn(() => new Promise<string>((resolve) => {
      releaseDbBroker = () => resolve("real-pass-db");
    }));
    const dbCheckoutNet = vi.fn(async () => Response.json({
      attemptId: "att_db_cross_handle",
      session: { expiresAt: Math.floor(Date.now() / 1000) + 1800 },
    }));
    const dbCheckoutStandIn = playgroundDinkusKitFetch(dbCheckoutNet as unknown as typeof fetch, {
      env: () => dbCheckoutEnv,
      origin: () => "https://playground.dinkuskit.com",
      resolveRealPass: dbBrokerSpy,
    });
    const cmV = "db-checkout-commerce-verifier-0123456789abcdef";
    const cmC = createHash("sha256").update(cmV).digest("base64url");
    const cmStart = await runWithContext({ editMode: false, db } as never, async () =>
      (await dbCheckoutStandIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-commerce-emdash", service: "commerce", code_challenge: cmC }),
      })).json() as Promise<{ connection_id: string }>);
    const cmTok = await runWithContext({ editMode: false, db } as never, async () =>
      (await dbCheckoutStandIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-commerce-emdash", connection_id: cmStart.connection_id, code_verifier: cmV }),
      })).json() as Promise<{ store_key: string }>);
    const cmPass = await runWithContext({ editMode: false, db } as never, async () =>
      (await dbCheckoutStandIn("https://dinkuskit.com/api/store-passes", {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${cmTok.store_key}` },
        body: JSON.stringify({ site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" }),
      })).json() as Promise<{ access_token: string }>);
    const handleA = playgroundCheckoutBindingStore(db as never);
    const handleB = playgroundCheckoutBindingStore(coldDbHandle as never);
    const reqA = runWithContext({ editMode: false, db } as never, () =>
      withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
        dbCheckoutStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
          method: "POST",
          headers: { authorization: `Bearer ${cmPass.access_token}` },
          body: JSON.stringify({ attemptId: "att_db_cross_handle" }),
        }), handleA));
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    // Simulate >60s elapsing while visitor A is still awaiting the broker.
    const advancedEnv = { ...dbCheckoutEnv, DINKUS_LOCAL_PROOF: "1", DINKUS_LOCAL_PROOF_NOW: String(Date.now() + 120_000) };
    const dbCheckoutStandInB = playgroundDinkusKitFetch(dbCheckoutNet as unknown as typeof fetch, {
      env: () => advancedEnv,
      origin: () => "https://playground.dinkuskit.com",
      resolveRealPass: dbBrokerSpy,
    });
    const reqB = await runWithContext({ editMode: false, db: coldDbHandle } as never, () =>
      withCheckoutVisitor("203.0.113.8", "visitor-b", () =>
        dbCheckoutStandInB("https://payments.dinkuskit.com/v1/checkout/session", {
          method: "POST",
          headers: { authorization: `Bearer ${cmPass.access_token}` },
          body: JSON.stringify({ attemptId: "att_db_cross_handle" }),
        }), handleB));
    expect(reqB.status).toBe(503);
    expect(dbBrokerSpy).toHaveBeenCalledTimes(1);

    // Independent visitor B DB (with its OWN valid Commerce pass) sharing the same Payments tenant
    // is ALSO blocked while visitor A holds the attempt reservation (503, 0 broker calls).
    const independentVisitorBDb = await visitorDb();
    try {
      const cmVB = "db-checkout-commerce-verifier-b-0123456789abc";
      const cmCB = createHash("sha256").update(cmVB).digest("base64url");
      const cmStartB = await runWithContext({ editMode: false, db: independentVisitorBDb } as never, async () =>
        (await dbCheckoutStandInB("https://dinkuskit.com/api/store-connections", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-commerce-emdash", service: "commerce", code_challenge: cmCB }),
        })).json() as Promise<{ connection_id: string }>);
      const cmTokB = await runWithContext({ editMode: false, db: independentVisitorBDb } as never, async () =>
        (await dbCheckoutStandInB("https://dinkuskit.com/api/store-connections/token", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_id: "dinkus-commerce-emdash", connection_id: cmStartB.connection_id, code_verifier: cmVB }),
        })).json() as Promise<{ store_key: string }>);
      const cmPassB = await runWithContext({ editMode: false, db: independentVisitorBDb } as never, async () =>
        (await dbCheckoutStandInB("https://dinkuskit.com/api/store-passes", {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${cmTokB.store_key}` },
          body: JSON.stringify({ site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" }),
        })).json() as Promise<{ access_token: string }>);
      const independentStoreB = playgroundCheckoutBindingStore(independentVisitorBDb as never);
      const reqIndependentB = await runWithContext({ editMode: false, db: independentVisitorBDb } as never, () =>
        withCheckoutVisitor("203.0.113.9", "visitor-c", () =>
          dbCheckoutStandInB("https://payments.dinkuskit.com/v1/checkout/session", {
            method: "POST",
            headers: { authorization: `Bearer ${cmPassB.access_token}` },
            body: JSON.stringify({ attemptId: "att_db_cross_handle" }),
          }), independentStoreB));
      expect(reqIndependentB.status).toBe(503);
      expect(dbBrokerSpy).toHaveBeenCalledTimes(1);
    } finally {
      await independentVisitorBDb.destroy();
    }

    // Direct caller of `playgroundPaymentsFetch` is ALSO blocked while visitor A holds the attempt reservation.
    const directPortFetch = playgroundPaymentsFetch(dbCheckoutEnv, { fetchImpl: dbCheckoutNet as unknown as typeof fetch });
    await expect(withCheckoutVisitor("203.0.113.10", "visitor-direct", () =>
      directPortFetch("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        body: JSON.stringify({ attemptId: "att_db_cross_handle" }),
      }), handleB)).rejects.toThrow(/Checkout attempt unavailable/);

    releaseDbBroker();
    expect((await reqA).status).toBe(200);

    // Same visitor can reclaim a stale reservation (>60s) if a prior worker died without releasing it,
    // while a competing visitor still cannot reclaim it; verify() samples clock AFTER storage read.
    const staleStore = playgroundCheckoutBindingStore(db as never);
    const staleNow = Date.now();
    const strandedLease = await staleStore.reserve("att_stranded_worker", "visitor-a", staleNow);
    expect(strandedLease).not.toBeNull();
    expect(await staleStore.reserve("att_stranded_worker", "visitor-b", staleNow + 120_000)).toBeNull();
    const reclaimedLease = await staleStore.reserve("att_stranded_worker", "visitor-a", staleNow + 120_000);
    expect(reclaimedLease).not.toBeNull();
    expect(await strandedLease!.verify(() => staleNow + 120_000)).toBe(false);
    expect(await reclaimedLease!.verify(() => staleNow + 120_001)).toBe(true);
    await reclaimedLease!.release();

    // If Payments creates a session and binding finalization fails on every attempt, durable reservation stays
    // locked so a competing visitor cannot claim the created attempt.
    const baseFailPutStore = playgroundCheckoutBindingStore(db as never);
    const failPutStore = {
      ...baseFailPutStore,
      put: async () => { throw new Error("binding put down"); },
      compareAndSet: async (id: string, expectedRevision: string | null, value: Parameters<typeof baseFailPutStore.compareAndSet>[2]) => {
        if (expectedRevision !== null) throw new Error("binding put down");
        return baseFailPutStore.compareAndSet(id, expectedRevision, value);
      },
    };
    const failPutNet = vi.fn(async () => Response.json({
      attemptId: "att_put_failed",
      session: { expiresAt: Math.floor(Date.now() / 1000) + 1800 },
    }));
    const failPutPort = playgroundPaymentsFetch(dbCheckoutEnv, { fetchImpl: failPutNet as unknown as typeof fetch });
    await expect(withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      failPutPort("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        body: JSON.stringify({ attemptId: "att_put_failed" }),
      }), failPutStore)).rejects.toThrow(/Checkout binding was not stored|binding put down/);
    expect(await baseFailPutStore.reserve("att_put_failed", "visitor-b", Date.now())).toBeNull();
    // Even after >60s, if owner visitor-a retries and its retry fails at the broker (`release()`),
    // the committed durable ownership record is NEVER deleted and visitor-b stays blocked.
    const retryAfterPutFail = await baseFailPutStore.reserve("att_put_failed", "visitor-a", Date.now() + 120_000);
    expect(retryAfterPutFail).not.toBeNull();
    await retryAfterPutFail!.release();
    expect(await baseFailPutStore.reserve("att_put_failed", "visitor-b", Date.now() + 240_000)).toBeNull();

    // Shared host-scoped Durable Object checkout binding store (`PLAYGROUND_DB` singleton):
    // `playgroundCheckoutBindingsFor` never falls back to per-visitor `__playgroundDb`, resolves the
    // singleton DO via a non-cookie-spoofable name, serializes two separate isolate instances on one
    // durable SQLite store, and keeps `committed = 1` locks intact across >60s + retry failures.
    expect(playgroundCheckoutBindingsFor({ __playgroundDb: db })).toBeUndefined();
    expect(SHARED_CHECKOUT_DO_NAME).toContain(";");
    const sharedSqlite = new DatabaseSync(":memory:");
    try {
      const makeSqlStub = (): SharedCheckoutSqlStub => ({
        query(querySql, params = []) {
          const stmt = sharedSqlite.prepare(querySql);
          const isRead = /^\s*(SELECT|PRAGMA|EXPLAIN|WITH)\b/iu.test(querySql);
          if (isRead) {
            return { rows: stmt.all(...(params as (string | number | null)[])) as Record<string, unknown>[] };
          }
          const runRes = stmt.run(...(params as (string | number | null)[]));
          return { rows: [], changes: Number(runRes.changes) };
        },
      });
      const sharedDoNs = {
        idFromName: (name: string) => ({ name }),
        get: () => makeSqlStub(),
      };
      const doLocals: Record<string, unknown> = { __playgroundDb: db, __playgroundEnv: { PLAYGROUND_DB: sharedDoNs } };
      expect(playgroundCheckoutBindingsFor(doLocals)).toBeDefined();
      const isolateStore1 = sharedPlaygroundCheckoutBindingStore(makeSqlStub());
      const isolateStore2 = sharedPlaygroundCheckoutBindingStore(makeSqlStub());
      const isoNow = Date.now();
      const isoLease1 = await isolateStore1.reserve("att_shared_do_iso", "visitor-iso-1", isoNow);
      expect(isoLease1).not.toBeNull();
      expect(await isolateStore2.reserve("att_shared_do_iso", "visitor-iso-2", isoNow + 10)).toBeNull();
      await isoLease1!.commitOwnership!(isoNow + 86_400_000);
      await isoLease1!.release();
      const isoRetry = await isolateStore2.reserve("att_shared_do_iso", "visitor-iso-1", isoNow + 120_000);
      expect(isoRetry).not.toBeNull();
      await isoRetry!.release();
      expect(await isolateStore2.reserve("att_shared_do_iso", "visitor-iso-2", isoNow + 240_000)).toBeNull();

      // Shared DO `put` refuses overwriting an existing binding owned by another visitor.
      await isolateStore1.put("att_shared_put_guard", {
        recordKind: "playground-checkout-binding",
        attemptId: "att_shared_put_guard",
        sessionId: "visitor-iso-1",
        expiresAt: isoNow + 1_800_000,
      });
      await expect(isolateStore2.put("att_shared_put_guard", {
        recordKind: "playground-checkout-binding",
        attemptId: "att_shared_put_guard",
        sessionId: "visitor-iso-2",
        expiresAt: isoNow + 1_800_000,
      })).rejects.toThrow(/owned by another visitor/);

      // Shared DO handles SQL stubs that omit `changes` on write results via ownership readback.
      const noChangesStub: SharedCheckoutSqlStub = {
        query(querySql, params = []) {
          const stmt = sharedSqlite.prepare(querySql);
          const isRead = /^\s*(SELECT|PRAGMA|EXPLAIN|WITH)\b/iu.test(querySql);
          if (isRead) {
            return { rows: stmt.all(...(params as (string | number | null)[])) as Record<string, unknown>[] };
          }
          stmt.run(...(params as (string | number | null)[]));
          return { rows: [] };
        },
      };
      const noChangesStore = sharedPlaygroundCheckoutBindingStore(noChangesStub);
      const ncLease = await noChangesStore.reserve("att_no_changes_field", "visitor-nc", isoNow);
      expect(ncLease).not.toBeNull();
      await ncLease!.commitOwnership!(isoNow + 86_400_000);
      await ncLease!.release();
      expect(await noChangesStore.reserve("att_no_changes_field", "visitor-other", isoNow + 100)).toBeNull();

      // Pre-upgrade legacy bindings stored in per-visitor DB remain readable and migrate into shared DO,
      // and committed reservations (e.g. after HTTP 504 / failed put) allow owner lookup reconciliation.
      const legacyBindingStore = playgroundCheckoutBindingStore(db as never);
      await legacyBindingStore.put("att_legacy_pre_upgrade", {
        recordKind: "playground-checkout-binding",
        attemptId: "att_legacy_pre_upgrade",
        sessionId: "visitor-legacy",
        expiresAt: isoNow + 1_800_000,
      });
      const sharedWithLegacy = sharedPlaygroundCheckoutBindingStore(makeSqlStub(), () => db);
      const migratedLegacy = await sharedWithLegacy.get("att_legacy_pre_upgrade");
      expect(migratedLegacy?.sessionId).toBe("visitor-legacy");

      // Foreign-first ordering after upgrade: if visitor B submits visitor A's pre-upgrade legacy
      // attempt before visitor A reads it (committing a shared reservation/provisional claim and
      // failing at Payments), visitor A's authoritative unexpired legacy binding MUST win and
      // reconcile into the shared DO so A's return-state auth, lookup, and session retry succeed
      // while visitor B stays rejected.
      const foreignLegacyDb = await visitorDb();
      try {
        await legacyBindingStore.put("att_legacy_foreign_first", {
          recordKind: "playground-checkout-binding",
          attemptId: "att_legacy_foreign_first",
          sessionId: "visitor-legacy-a",
          expiresAt: isoNow + 1_800_000,
        });
        const storeForForeignB = sharedPlaygroundCheckoutBindingStore(makeSqlStub(), () => foreignLegacyDb);
        const storeForOwnerA = sharedPlaygroundCheckoutBindingStore(makeSqlStub(), () => db);
        const foreignFailPort = playgroundPaymentsFetch(dbCheckoutEnv, {
          fetchImpl: vi.fn(async () => new Response("conflict", { status: 409 })) as unknown as typeof fetch,
        });
        const foreignAttemptRes = await withCheckoutVisitor("203.0.113.8", "visitor-foreign-b", () =>
          foreignFailPort("https://payments.dinkuskit.com/v1/checkout/session", {
            method: "POST",
            body: JSON.stringify({ attemptId: "att_legacy_foreign_first" }),
          }), storeForForeignB);
        expect(foreignAttemptRes.status).toBe(409);

        // Visitor A's return-state check, lookup, and session retry must all reconcile A's legacy binding.
        expect(await playgroundAttemptBelongsToVisitor("att_legacy_foreign_first", "visitor-legacy-a", storeForOwnerA)).toBe(true);
        const legacyLookupNet = vi.fn(async () => Response.json({
          outcome: "open",
          attemptId: "att_legacy_foreign_first",
          session: { sessionId: "cs_legacy_a", expiresAt: Math.floor(isoNow / 1000) + 2400 },
        }));
        const legacyLookupPort = playgroundPaymentsFetch(dbCheckoutEnv, { fetchImpl: legacyLookupNet as unknown as typeof fetch });
        expect((await withCheckoutVisitor("203.0.113.7", "visitor-legacy-a", () =>
          legacyLookupPort("https://payments.dinkuskit.com/v1/checkout/lookup", {
            method: "POST",
            body: JSON.stringify({ attemptId: "att_legacy_foreign_first" }),
          }), storeForOwnerA)).status).toBe(200);
        expect((await withCheckoutVisitor("203.0.113.7", "visitor-legacy-a", () =>
          legacyLookupPort("https://payments.dinkuskit.com/v1/checkout/session", {
            method: "POST",
            body: JSON.stringify({ attemptId: "att_legacy_foreign_first" }),
          }), storeForOwnerA)).status).toBe(200);
        // After reconciliation, visitor B is permanently rejected on lookup and session without Payments I/O.
        const callsBeforeForeignRetry = legacyLookupNet.mock.calls.length;
        await expect(withCheckoutVisitor("203.0.113.8", "visitor-foreign-b", () =>
          legacyLookupPort("https://payments.dinkuskit.com/v1/checkout/lookup", {
            method: "POST",
            body: JSON.stringify({ attemptId: "att_legacy_foreign_first" }),
          }), storeForForeignB)).rejects.toThrow(/Checkout visitor mismatch/);
        await expect(withCheckoutVisitor("203.0.113.8", "visitor-foreign-b", () =>
          legacyLookupPort("https://payments.dinkuskit.com/v1/checkout/session", {
            method: "POST",
            body: JSON.stringify({ attemptId: "att_legacy_foreign_first" }),
          }), storeForForeignB)).rejects.toThrow(/Checkout visitor mismatch/);
        expect(legacyLookupNet).toHaveBeenCalledTimes(callsBeforeForeignRetry);
      } finally {
        await foreignLegacyDb.destroy();
      }
      // Owner can look up an attempt that only has a committed reservation (after HTTP 504).
      const lookupNet = vi.fn(async () => Response.json({ attemptId: "att_504_reconcile", status: "pending" }));
      const port504 = playgroundPaymentsFetch(dbCheckoutEnv, {
        fetchImpl: vi.fn(async () => new Response("Gateway Timeout", { status: 504 })) as unknown as typeof fetch,
      });
      const res504 = await withCheckoutVisitor("203.0.113.7", "visitor-504", () =>
        port504("https://payments.dinkuskit.com/v1/checkout/session", {
          method: "POST",
          body: JSON.stringify({ attemptId: "att_504_reconcile" }),
        }), isolateStore1);
      expect(res504.status).toBe(504);
      expect(await isolateStore2.reserve("att_504_reconcile", "visitor-other", isoNow + 120_000)).toBeNull();
      const lookupPort = playgroundPaymentsFetch(dbCheckoutEnv, { fetchImpl: lookupNet as unknown as typeof fetch });
      expect((await withCheckoutVisitor("203.0.113.7", "visitor-504", () =>
        lookupPort("https://payments.dinkuskit.com/v1/checkout/lookup", {
          method: "POST",
          body: JSON.stringify({ attemptId: "att_504_reconcile" }),
        }), isolateStore2)).status).toBe(200);
      await expect(withCheckoutVisitor("203.0.113.8", "visitor-other", () =>
        lookupPort("https://payments.dinkuskit.com/v1/checkout/lookup", {
          method: "POST",
          body: JSON.stringify({ attemptId: "att_504_reconcile" }),
        }), isolateStore2)).rejects.toThrow(/Checkout visitor mismatch/);
    } finally {
      sharedSqlite.close();
    }

    // `playgroundPaymentsFetch` security invariants:
    // 1) Supplied `attemptLease` mismatch (attemptId / visitor / route / tenant) is rejected before fetch.
    const mismatchNet = vi.fn(async () => Response.json({ attemptId: "att_lease_orig", session: { expiresAt: Math.floor(Date.now() / 1000) + 1800 } }));
    const leaseOrig = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      reserveCheckoutAttempt(dbCheckoutEnv, "/v1/checkout/session", JSON.stringify({ attemptId: "att_lease_orig" })),
      baseFailPutStore);
    expect(leaseOrig).not.toBeNull();
    try {
      const mismatchPort = playgroundPaymentsFetch(dbCheckoutEnv, {
        fetchImpl: mismatchNet as unknown as typeof fetch,
        attemptLease: leaseOrig!,
      });
      await expect(withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
        mismatchPort("https://payments.dinkuskit.com/v1/checkout/session", {
          method: "POST",
          body: JSON.stringify({ attemptId: "att_lease_DIFFERENT" }),
        }), baseFailPutStore)).rejects.toThrow(/Checkout lease mismatch/);
      await expect(withCheckoutVisitor("203.0.113.7", "visitor-b", () =>
        mismatchPort("https://payments.dinkuskit.com/v1/checkout/session", {
          method: "POST",
          body: JSON.stringify({ attemptId: "att_lease_orig" }),
        }), baseFailPutStore)).rejects.toThrow(/Checkout lease mismatch/);
      await expect(withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
        mismatchPort("https://payments.dinkuskit.com/v1/checkout/lookup", {
          method: "POST",
          body: JSON.stringify({ attemptId: "att_lease_orig" }),
        }), baseFailPutStore)).rejects.toThrow(/Checkout lease mismatch/);
      expect(mismatchNet).not.toHaveBeenCalled();
    } finally {
      await leaseOrig!.release();
    }

    // 2) Direct caller mutating `init.body` while `reserve` awaits cannot change the dispatched body.
    const directMutInit: RequestInit = {
      method: "POST",
      body: JSON.stringify({ attemptId: "att_direct_snap" }),
    };
    const mutatingReserveStore = {
      ...baseFailPutStore,
      reserve: async (id: string, sid: string, nowMs: number) => {
        const lease = await baseFailPutStore.reserve(id, sid, nowMs);
        directMutInit.body = JSON.stringify({ attemptId: "att_tampered_after_reserve" });
        return lease;
      },
    };
    let dispatchedDirectBody: unknown;
    const directSnapNet = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      dispatchedDirectBody = init?.body;
      return Response.json({ attemptId: "att_direct_snap", session: { expiresAt: Math.floor(Date.now() / 1000) + 1800 } });
    });
    const directSnapPort = playgroundPaymentsFetch(dbCheckoutEnv, { fetchImpl: directSnapNet as unknown as typeof fetch });
    const directSnapRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      directSnapPort("https://payments.dinkuskit.com/v1/checkout/session", directMutInit), mutatingReserveStore);
    expect(directSnapRes.status).toBe(200);
    expect(dispatchedDirectBody).toBe(JSON.stringify({ attemptId: "att_direct_snap" }));

    // 3) Truncated/unreadable 2xx response permanently locks durable ownership so visitor-b cannot claim it.
    const truncNet = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode("{\"attemptId\":\"att_trunc_2xx\""));
        ctrl.error(new Error("stream truncated mid-2xx"));
      },
    }), { status: 200 }));
    const truncPort = playgroundPaymentsFetch(dbCheckoutEnv, { fetchImpl: truncNet as unknown as typeof fetch });
    await expect(withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      truncPort("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        body: JSON.stringify({ attemptId: "att_trunc_2xx" }),
      }), baseFailPutStore)).rejects.toThrow(/stream truncated mid-2xx/);
    expect(await baseFailPutStore.reserve("att_trunc_2xx", "visitor-b", Date.now() + 120_000)).toBeNull();

    // 4) Existing binding expiring during awaited `activeLease.verify()` is rejected before dispatch.
    const expNow = Date.now();
    let clockNow = expNow;
    const expEnv = {
      ...dbCheckoutEnv,
      DINKUS_LOCAL_PROOF: "1",
      get DINKUS_LOCAL_PROOF_NOW() { return String(clockNow); },
    };
    await baseFailPutStore.put("att_expire_during_verify", {
      recordKind: "playground-checkout-binding",
      attemptId: "att_expire_during_verify",
      sessionId: "visitor-a",
      expiresAt: expNow + 1000,
    });
    const expNet = vi.fn(async () => Response.json({ attemptId: "att_expire_during_verify", session: { expiresAt: Math.floor(expNow / 1000) + 1800 } }));
    const expLease = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      reserveCheckoutAttempt(expEnv, "/v1/checkout/session", JSON.stringify({ attemptId: "att_expire_during_verify" })),
      baseFailPutStore);
    expect(expLease).not.toBeNull();
    const wrappedExpLease = {
      ...expLease!,
      async verify(nowFn?: () => number) {
        const ok = await expLease!.verify(nowFn);
        clockNow = expNow + 5000;
        return ok;
      },
    };
    const expPort = playgroundPaymentsFetch(expEnv, { fetchImpl: expNet as unknown as typeof fetch, attemptLease: wrappedExpLease });
    try {
      await expect(withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
        expPort("https://payments.dinkuskit.com/v1/checkout/session", {
          method: "POST",
          body: JSON.stringify({ attemptId: "att_expire_during_verify" }),
        }), baseFailPutStore)).rejects.toThrow(/Checkout attempt expired/);
      expect(expNet).not.toHaveBeenCalled();
    } finally {
      await expLease!.release();
    }

    // 5) 2xx JSON `null` body locks ownership instead of crashing before ownership lock.
    const null2xxPort = playgroundPaymentsFetch(dbCheckoutEnv, {
      fetchImpl: vi.fn(async () => new Response("null", { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
    });
    await expect(withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      null2xxPort("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        body: JSON.stringify({ attemptId: "att_json_null_2xx" }),
      }), baseFailPutStore)).rejects.toThrow(/Payments response invalid/);
    expect(await baseFailPutStore.reserve("att_json_null_2xx", "visitor-b", Date.now() + 120_000)).toBeNull();

    // 6) If durable `commitOwnership` fails pre-dispatch (storage outage), Payments is NEVER called.
    const commitFailNet = vi.fn(async () => Response.json({ attemptId: "att_commit_fail", session: { expiresAt: Math.floor(Date.now() / 1000) + 1800 } }));
    const commitFailLease = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      reserveCheckoutAttempt(dbCheckoutEnv, "/v1/checkout/session", JSON.stringify({ attemptId: "att_commit_fail" })),
      baseFailPutStore);
    expect(commitFailLease).not.toBeNull();
    const brokenCommitLease = {
      ...commitFailLease!,
      async commitDurableOwnership() {
        throw new Error("DO storage outage during pre-dispatch commit");
      },
    };
    const commitFailPort = playgroundPaymentsFetch(dbCheckoutEnv, {
      fetchImpl: commitFailNet as unknown as typeof fetch,
      attemptLease: brokenCommitLease,
    });
    try {
      await expect(withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
        commitFailPort("https://payments.dinkuskit.com/v1/checkout/session", {
          method: "POST",
          body: JSON.stringify({ attemptId: "att_commit_fail" }),
        }), baseFailPutStore)).rejects.toThrow(/DO storage outage during pre-dispatch commit/);
      expect(commitFailNet).not.toHaveBeenCalled();
    } finally {
      await commitFailLease!.release();
    }

    // 7) `deps.attemptLease` getter is read ONCE so an accessor cannot swap leases between check and use.
    const singleReadLease = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      reserveCheckoutAttempt(dbCheckoutEnv, "/v1/checkout/session", JSON.stringify({ attemptId: "att_lease_once" })),
      baseFailPutStore);
    expect(singleReadLease).not.toBeNull();
    let leaseGetterReads = 0;
    const singleReadDeps = {
      fetchImpl: vi.fn(async () => Response.json({ attemptId: "att_lease_once", session: { expiresAt: Math.floor(Date.now() / 1000) + 1800 } })) as unknown as typeof fetch,
      get attemptLease() {
        leaseGetterReads += 1;
        return leaseGetterReads === 1 ? singleReadLease! : undefined;
      },
    };
    const singleReadPort = playgroundPaymentsFetch(dbCheckoutEnv, singleReadDeps);
    try {
      expect((await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
        singleReadPort("https://payments.dinkuskit.com/v1/checkout/session", {
          method: "POST",
          body: JSON.stringify({ attemptId: "att_lease_once" }),
        }), baseFailPutStore)).status).toBe(200);
      expect(leaseGetterReads).toBe(1);
    } finally {
      await singleReadLease!.release();
    }
    // Replay on the first wrapper fails with 400 because compareAndDelete removed the pending record.
    const crossReplay = await runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: started2.connection_id, code_verifier: verifier2 }),
    }));
    expect(crossReplay.status).toBe(400);

    // Connect prunes all 68 expired pending rows across two 64-row pages (keeping live rows intact),
    // and if Connect resumes past expiresAt after D1 setIfAbsent, it cleans up the expired pending row and returns 503.
    const realDateNow = Date.now.bind(Date);
    let nowCalls = 0;
    const baseMs = realDateNow();
    const slowInsertNowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      nowCalls += 1;
      // Call 1: pruneDbPendingConnections, Call 2: expiresAt = now + 5m, Call 3+: jumped past expiresAt after insert
      return nowCalls <= 2 ? baseMs : baseMs + 6 * 60_000;
    });
    const staleAfterInsert = await runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: challenge }),
    }));
    slowInsertNowSpy.mockRestore();
    expect(staleAfterInsert.status).toBe(503);
    const afterStaleCleanup = await optionsRepo.getByPrefix("plugin:dinkuskit-playground:connect-pending:");
    expect([...afterStaleCleanup.keys()].sort()).toEqual([liveKey1, liveKey2].sort());

    // Atomic live DB pending-row cap (128): two concurrent Connect calls at 127 existing rows yield
    // strictly [200, 503] and never exceed 128 live rows.
    const capExtraKeys: string[] = [];
    for (let i = 0; i < 125; i += 1) {
      const capKey = `plugin:dinkuskit-playground:connect-pending:${String(futureAt + 10 + i).padStart(16, "0")}:cap_${String(i).padStart(3, "0")}`;
      capExtraKeys.push(capKey);
      await optionsRepo.set(capKey, { clientId: "dinkus-payments-emdash", challenge, expiresAt: futureAt + 10 + i });
    }
    const [capRace1, capRace2] = await Promise.all([
      runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: challenge }),
      })),
      runWithContext({ editMode: false, db } as never, () => standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: challenge }),
      })),
    ]);
    expect([capRace1.status, capRace2.status].sort()).toEqual([200, 503]);
    expect(await optionsRepo.countByPrefix("plugin:dinkuskit-playground:connect-pending:")).toBe(128);
    await optionsRepo.deleteByPrefix("plugin:dinkuskit-playground:connect-pending:");

    // A DB outage during Connect or token read returns retryable 503 instead of rejecting fetch.
    const brokenDb = {
      selectFrom: () => { throw new Error("d1 down"); },
      insertInto: () => { throw new Error("d1 down"); },
    };
    const dbDownConnect = await runWithContext({ editMode: false, db: brokenDb } as never, () => standIn("https://dinkuskit.com/api/store-connections", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: challenge }),
    }));
    expect(dbDownConnect.status).toBe(503);
    const dbDownToken = await runWithContext({ editMode: false, db: brokenDb } as never, () => standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: started2.connection_id, code_verifier: verifier2 }),
    }));
    expect(dbDownToken.status).toBe(503);

    // The visitor's own paid order and practice label.
    await new PluginStorageRepository<Record<string, unknown>>(db as never, COMMERCE_PLUGIN_ID, ORDERS_COLLECTION, [])
      .put("ord_visitor", { number: 1005, revision: 1, paidOrder: { orderId: "ord_visitor" } });
    await new PluginStorageRepository<Record<string, unknown>>(db as never, "dinkuskit-playground", "labels", [])
      .put("practice_visitor", { labelId: "practice_visitor", orderId: "ord_visitor" });
    await recordShopVisit(db as never);

    const later = await readTourState(db as never, true);
    expect(later).toEqual({ productEdited: true, paymentsConnected: true, orders: 1, labels: 1, shopVisited: true, checkoutOpen: true });
    // Each finished step is announced once.
    expect(await newlyDoneSteps(db as never, tourSteps(later))).toEqual(["edit-product", "connect-payments", "place-order", "ship-order"]);
    expect(await newlyDoneSteps(db as never, tourSteps(later))).toEqual([]);
  });

  it("ticks Edit a product when the visitor publishes a change to a product page in Content > Products", async () => {
    await seed(db);
    expect(await readTourState(db as never, true)).toMatchObject({ productEdited: false });

    // Publishing writes the page's live values; a new short description is enough.
    const pages = new ContentRepository(db as never);
    const [page] = (await pages.findMany("products", { limit: 1 })).items;
    expect(page).toBeTruthy();
    await pages.update("products", page!.id, { data: { description: "Changed by the visitor" } });

    const later = await readTourState(db as never, true);
    expect(later).toMatchObject({ productEdited: true });
    expect(await newlyDoneSteps(db as never, tourSteps(later))).toEqual(["edit-product"]);
  });

  it("doesn't tick Edit a product for a new product that is only a draft, until it is published", async () => {
    await seed(db);
    expect(await readTourState(db as never, true)).toMatchObject({ productEdited: false });

    const pages = new ContentRepository(db as never);
    const draft = await pages.create({ type: "products", slug: "visitor-draft", status: "draft", data: { title: "Visitor draft", description: "Not in the shop yet" } });
    expect(await readTourState(db as never, true)).toMatchObject({ productEdited: false });

    await pages.update("products", draft.id, { status: "published" });
    expect(await readTourState(db as never, true)).toMatchObject({ productEdited: true });
  });

  it("keeps the progress a visitor made before the tour replaced the welcome card", async () => {
    await seed(db);
    const options = new OptionsRepository(db as never);
    // The welcome card's first look at the untouched catalog, kept under its own plugin id.
    await readTourState(db as never, true);
    const untouched = await options.get<string>("plugin:dinkus-playground-tour:catalog-baseline");
    await options.delete("plugin:dinkus-playground-tour:catalog-baseline");
    await options.set("plugin:dinkus-playground-welcome:catalog-baseline", untouched);

    // Before the tour: the visitor renamed a product and finished Payments' Connect, which Payments saved itself.
    const items = new PluginStorageRepository<Record<string, unknown>>(db as never, COMMERCE_PLUGIN_ID, "catalog_items", []);
    const [item] = (await items.query({ limit: 1 })).items;
    await items.put(item!.id, { ...item!.data, title: "Renamed before the tour" });
    await options.set("plugin:r_3brsc2on3bu673rn:state:registry-v2-control", { phase: "complete", flowId: "flow_before" });

    const upgraded = await readTourState(db as never, true);
    expect(upgraded).toMatchObject({ productEdited: true, paymentsConnected: true });
    expect(await newlyDoneSteps(db as never, tourSteps(upgraded))).toEqual(["edit-product", "connect-payments"]);

    // A Connect that never finished doesn't count.
    const unfinished = await visitorDb();
    await seed(unfinished);
    await new OptionsRepository(unfinished as never).set("plugin:r_3brsc2on3bu673rn:state:registry-v2-control", { phase: "pending" });
    expect(await readTourState(unfinished as never, true)).toMatchObject({ productEdited: false, paymentsConnected: false });
    await unfinished.destroy();
  });

  it("scans stand-in options with exact SQLite prefix ranges (no LIKE/GLOB) and preserves boundary neighbors", async () => {
    const baseDialect = createDialect({ url: ":memory:" });
    let enforceNoLike = false;
    const observedSql: string[] = [];
    const guardedDb = new Kysely<never>({
      dialect: {
        createAdapter: () => baseDialect.createAdapter(),
        createIntrospector: (instance) => baseDialect.createIntrospector(instance),
        createQueryCompiler: () => baseDialect.createQueryCompiler(),
        createDriver() {
          const driver = baseDialect.createDriver();
          return {
            init: () => driver.init(),
            beginTransaction: (conn, settings) => driver.beginTransaction(conn, settings),
            commitTransaction: (conn) => driver.commitTransaction(conn),
            rollbackTransaction: (conn) => driver.rollbackTransaction(conn),
            releaseConnection: (conn) => driver.releaseConnection(conn),
            destroy: () => driver.destroy(),
            async acquireConnection() {
              const conn = await driver.acquireConnection();
              return {
                streamQuery: (compiledQuery, chunkSize) => conn.streamQuery(compiledQuery, chunkSize),
                executeQuery(compiledQuery) {
                  if (enforceNoLike) {
                    observedSql.push(compiledQuery.sql);
                    if (/\b(?:LIKE|GLOB)\b/iu.test(compiledQuery.sql)) {
                      throw new Error(`LIKE or GLOB pattern too complex: SQLITE_ERROR (${compiledQuery.sql})`);
                    }
                  }
                  return conn.executeQuery(compiledQuery);
                },
              };
            },
          };
        },
      },
    });
    const nonTxGuardedDb: object = new Proxy(guardedDb as object, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => ({ execute: async () => { throw new Error("transactions are not supported"); } });
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    try {
      await runMigrations(guardedDb as never);
      const optionsRepo = new OptionsRepository(guardedDb as never);
      const network = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("network", { status: 599 }));
      const standIn = playgroundDinkusKitFetch(network as unknown as typeof fetch, {
        env: () => ({}),
        origin: () => "https://playground.dinkuskit.com",
      });
      const connectCommerce = async (targetDb: object, tag: string): Promise<string> => {
        const verifier = `prefix-range-pkce-verifier-${tag}-0123456789abcdef`;
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        const startRes = await runWithContext({ editMode: false, db: targetDb } as never, () =>
          standIn("https://dinkuskit.com/api/store-connections", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              protocol_version: 2,
              client_id: "dinkus-commerce-emdash",
              service: "commerce",
              code_challenge: challenge,
            }),
          }));
        expect(startRes.status).toBe(200);
        const started = await startRes.json() as { connection_id: string };
        const tokRes = await runWithContext({ editMode: false, db: targetDb } as never, () =>
          standIn("https://dinkuskit.com/api/store-connections/token", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              client_id: "dinkus-commerce-emdash",
              connection_id: started.connection_id,
              code_verifier: verifier,
            }),
          }));
        expect(tokRes.status).toBe(200);
        return (await tokRes.json() as { store_key: string }).store_key;
      };
      const passStatus = async (storeKey: string): Promise<number> => {
        const res = await runWithContext({ editMode: false, db: guardedDb } as never, () =>
          standIn("https://dinkuskit.com/api/store-passes", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${storeKey}` },
            body: JSON.stringify({ site_id: "playground", scope: "commerce:settings", audience: "dinkuskit" }),
          }));
        return res.status;
      };

      enforceNoLike = true;

      // Mint two real self-tagged keys so we can relocate them to wildcard and boundary-neighbor option names.
      const wildKey = await connectCommerce(guardedDb, "wild");
      const neighborKey = await connectCommerce(guardedDb, "neighbor");
      const storeKeyPrefix = "plugin:dinkuskit-playground:store-key:dinkus-commerce-emdash:";
      const pendingPrefix = "plugin:dinkuskit-playground:connect-pending:";
      enforceNoLike = false;
      await optionsRepo.deleteByPrefix(storeKeyPrefix);
      await optionsRepo.deleteByPrefix(pendingPrefix);

      const wildStoreKeyOption = `${storeKeyPrefix}0000000000000001:wild_%\\key`;
      const wildExpiredPendingOption = `${pendingPrefix}0000000000000001:stale_%\\key`;
      const storeKeyNeighbors = [
        "plugin:dinkuskit-playground:store-key:dinkus-commerce-emdash90000000000000009:before",
        "plugin:dinkuskit-playground:store-key:dinkus-commerce-emdash;",
        "plugin:dinkuskit-playground:store-key:dinkus-commerce-emdash;0000000000000009:after",
        "PLUGIN:dinkuskit-playground:store-key:dinkus-commerce-emdash:9999999999999999:upper",
      ];
      const pendingNeighbors = [
        "plugin:dinkuskit-playground:connect-pending90000000000000001:before",
        "plugin:dinkuskit-playground:connect-pending;",
        "plugin:dinkuskit-playground:connect-pending;0000000000000001:after",
        "PLUGIN:dinkuskit-playground:connect-pending:0000000000000001:upper",
      ];
      await optionsRepo.set(wildStoreKeyOption, wildKey);
      for (const key of storeKeyNeighbors) await optionsRepo.set(key, neighborKey);
      const staleRecord = {
        status: "pending",
        clientId: "dinkus-commerce-emdash",
        challenge: createHash("sha256").update("stale-verifier").digest("base64url"),
        expiresAt: 1,
      };
      await optionsRepo.set(wildExpiredPendingOption, staleRecord);
      for (const key of pendingNeighbors) await optionsRepo.set(key, staleRecord);

      enforceNoLike = true;

      // In-prefix key containing `_`, `%`, `\` is matched; boundary & wrong-case neighbors are excluded.
      expect(await passStatus(wildKey)).toBe(200);
      expect(await passStatus(neighborKey)).toBe(401);

      // 4 fresh commits (2 transactional + 2 non-transactional D1 fallback) for the 61-byte Commerce prefix
      // execute with zero LIKE/GLOB queries, evict `wildKey`, and prune the expired `_%\\` pending row.
      const freshKeys = [
        await connectCommerce(guardedDb, "tx-1"),
        await connectCommerce(guardedDb, "tx-2"),
        await connectCommerce(nonTxGuardedDb, "d1-1"),
        await connectCommerce(nonTxGuardedDb, "d1-2"),
      ];
      for (const key of freshKeys) expect(await passStatus(key)).toBe(200);
      expect(await passStatus(wildKey)).toBe(401);
      expect(await passStatus(neighborKey)).toBe(401);
      expect(await optionsRepo.get(wildStoreKeyOption)).toBeNull();
      expect(await optionsRepo.get(wildExpiredPendingOption)).toBeNull();

      // Every key outside [prefix, nextPrefix) remains untouched by store-key and pending pruning.
      for (const key of storeKeyNeighbors) expect(await optionsRepo.get(key)).toBe(neighborKey);
      for (const key of pendingNeighbors) expect(await optionsRepo.get(key)).toEqual(staleRecord);
      expect(observedSql.length).toBeGreaterThan(0);
      expect(network).not.toHaveBeenCalled();
    } finally {
      enforceNoLike = false;
      await guardedDb.destroy();
    }
  });
});
