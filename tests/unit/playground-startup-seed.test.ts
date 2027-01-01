import { readFileSync } from "node:fs";
import { createSettingsAccess, OptionsRepository, PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { applySeed } from "emdash/seed";
import { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ORDERS_COLLECTION,
  loadMerchantStoreSettings,
  saveMerchantStoreSettings,
  type OrderRecord,
} from "@dinkuskit/commerce";

import {
  DEMO_PRODUCTS,
  demoAvailabilityForSku,
  demoRegularMinorForSku,
} from "../../starter/src/features/demo-catalog/demo-seed-policy.js";
import {
  ensurePlaygroundDemoCatalog,
  PLAYGROUND_COMMERCE_ID,
  PLAYGROUND_SEED_MARKER_OPTION,
  PLAYGROUND_SEED_VERSION,
  type PlaygroundSeedMarker,
} from "../../apps/playground/src/features/playground/demo-commerce-seed.js";
import { dollars, type CommerceSeedRuntime } from "../../starter/src/features/demo-catalog/demo-registry-seed.js";
import { PLAYGROUND_SAMPLE_ORDER_IDS } from "../../apps/playground/src/features/playground/demo-orders.js";
import { STAND_IN_STORAGE, type Label } from "../../apps/playground/src/features/playground-plugins/dinkuskit-stand-in.js";

const STOCK_STATUS: Record<string, string> = {
  "in-stock": "in-stock",
  "out-of-stock": "out-of-stock",
  "available-on-backorder": "on-backorder",
};

interface FakeVariantMember {
  catalogItemId: string;
  sku: string;
  selections: { optionId: string; valueId: string }[];
}

interface FakeProductState {
  catalogItemId: string;
  entryId: string;
  sku: string;
  name: string;
  revision: number;
  onSale: boolean;
  image: string | null;
  members: FakeVariantMember[];
  prices: Map<string, { regular: string; sale: string; stockStatus: string }>;
}

/**
 * Realistic Commerce route handler for testing demo catalog seeding:
 * enforces per-product variant option revision ordering, supports inline prices on create,
 * tracks concurrent in-flight creates, and records every route call.
 */
function createFakeCommerceRuntime(
  db: Kysely<never>,
  options: { connectSucceeds?: boolean; createDelayMs?: number } = {},
) {
  const connectSucceeds = options.connectSucceeds ?? true;
  const createDelayMs = options.createDelayMs ?? 0;
  const products = new Map<string, FakeProductState>();
  const itemToProduct = new Map<string, FakeProductState>();
  const itemToSku = new Map<string, string>();
  const pageToProduct = new Map<string, FakeProductState>();
  const routeCalls: Array<{ path: string; op?: string; sku?: string; catalogItemId?: string }> = [];
  const optionRevisionsBySku = new Map<string, Array<number | undefined>>();
  let connected = false;
  let connectStarted = false;
  let inFlightCreates = 0;
  let maxConcurrentCreates = 0;
  let nextId = 1;

  const allocId = (sku: string) => `item_${nextId++}_${sku.toLowerCase()}`;

  const runtime: CommerceSeedRuntime = {
    db,
    getPluginRouteMeta: () => ({ public: false }),
    async handlePluginApiRoute(_pluginId: string, _method: string, path: string, request: Request) {
      const body = (await request.json()) as Record<string, unknown>;
      const op = typeof body.op === "string" ? body.op : undefined;
      routeCalls.push({
        path,
        op,
        sku: typeof body.sku === "string" ? body.sku : undefined,
        catalogItemId: typeof body.catalogItemId === "string" ? body.catalogItemId : undefined,
      });

      if (path === "admin") {
        if (body.type === "page_load") {
          return {
            success: true,
            data: { blocks: connected ? [{ type: "context", text: "Connected to DinkusKit.com, store playground." }] : [] },
          };
        }
        if (body.type === "block_action" && body.action_id === "connect") {
          connectStarted = true;
          return { success: true, data: { blocks: [] } };
        }
        if (body.type === "block_action" && body.action_id === "connect.check") {
          if (connectStarted && connectSucceeds) connected = true;
          return {
            success: true,
            data: { blocks: connected ? [{ type: "context", text: "Connected to DinkusKit.com, store playground." }] : [] },
          };
        }
        return { success: false, error: { code: "UNKNOWN_ACTION", message: String(body.action_id) } };
      }

      if (path === "catalog" && op === "list") {
        return {
          success: true,
          data: {
            products: [...products.values()].map((product) => ({
              catalogItemId: product.catalogItemId,
              sku: product.sku,
            })),
          },
        };
      }

      if (path === "catalog" && op === "create") {
        inFlightCreates += 1;
        maxConcurrentCreates = Math.max(maxConcurrentCreates, inFlightCreates);
        try {
          if (createDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, createDelayMs));
          const sku = String(body.sku);
          const entryId = String(body.entryId);
          const catalogItemId = allocId(sku);
          const state: FakeProductState = {
            catalogItemId,
            entryId,
            sku,
            name: String(body.name),
            revision: 0,
            onSale: false,
            image: null,
            members: [{ catalogItemId, sku, selections: [] }],
            prices: new Map(),
          };
          if (body.regular !== undefined || body.sale !== undefined || body.stockStatus !== undefined) {
            state.prices.set(catalogItemId, {
              regular: String(body.regular ?? ""),
              sale: String(body.sale ?? ""),
              stockStatus: String(body.stockStatus ?? "in-stock"),
            });
          }
          products.set(sku.toUpperCase(), state);
          itemToProduct.set(catalogItemId, state);
          itemToSku.set(catalogItemId, sku);
          pageToProduct.set(entryId, state);
          return { success: true, data: { catalogItemId } };
        } finally {
          inFlightCreates -= 1;
        }
      }

      if (path === "catalog" && op === "option") {
        const productId = String(body.productId);
        const state = itemToProduct.get(productId);
        if (!state) return { success: false, error: { code: "NOT_FOUND", message: productId } };
        const expectedRevision = body.expectedRevision as number | undefined;
        const history = optionRevisionsBySku.get(state.sku) ?? [];
        history.push(expectedRevision);
        optionRevisionsBySku.set(state.sku, history);
        if (state.revision > 0 && expectedRevision !== state.revision) {
          return { success: false, error: { code: "COMMAND_CONFLICT", message: `Expected revision ${state.revision}, got ${String(expectedRevision)}` } };
        }
        const optionId = String(body.optionId);
        const values = body.values as Array<{
          valueId: string;
          member?: { catalogItemId?: string; sku?: string; selections?: { optionId: string; valueId: string }[] };
          members?: Array<{ catalogItemId?: string; sku?: string; selections?: { optionId: string; valueId: string }[] }>;
        }>;
        const nextMembers: FakeVariantMember[] = [];
        for (const value of values) {
          const refs = value.members ?? (value.member ? [value.member] : []);
          for (const ref of refs) {
            if (ref.catalogItemId) {
              const existing = state.members.find((member) => member.catalogItemId === ref.catalogItemId);
              nextMembers.push({
                catalogItemId: ref.catalogItemId,
                sku: existing?.sku ?? itemToSku.get(ref.catalogItemId) ?? state.sku,
                selections: [...(existing?.selections ?? []), { optionId, valueId: value.valueId }],
              });
            } else if (ref.sku) {
              const catalogItemId = allocId(ref.sku);
              itemToProduct.set(catalogItemId, state);
              itemToSku.set(catalogItemId, ref.sku);
              nextMembers.push({
                catalogItemId,
                sku: ref.sku,
                selections: [...(ref.selections ?? []), { optionId, valueId: value.valueId }],
              });
            }
          }
        }
        state.revision += 1;
        state.members = nextMembers;
        return {
          success: true,
          data: {
            product: {
              revision: state.revision,
              members: state.members.map(({ catalogItemId, selections }) => ({ catalogItemId, selections })),
            },
          },
        };
      }

      if (path === "catalog" && op === "prices") {
        const catalogItemId = String(body.catalogItemId);
        const state = itemToProduct.get(catalogItemId);
        if (!state) return { success: false, error: { code: "NOT_FOUND", message: catalogItemId } };
        state.prices.set(catalogItemId, {
          regular: String(body.regular ?? ""),
          sale: String(body.sale ?? ""),
          stockStatus: String(body.stockStatus ?? "in-stock"),
        });
        return { success: true, data: { saved: true } };
      }

      if (path === "catalog" && op === "get") {
        const catalogItemId = String(body.catalogItemId);
        const state = itemToProduct.get(catalogItemId);
        if (!state) return { success: false, error: { code: "NOT_FOUND", message: catalogItemId } };
        return {
          success: true,
          data: {
            product: { id: state.catalogItemId, sku: state.sku },
            media: {
              catalogItemId: state.catalogItemId,
              image: state.image ? { mediaId: state.image } : null,
              gallery: [],
            },
          },
        };
      }

      if (path === "catalog" && op === "media") {
        const catalogItemId = String(body.catalogItemId);
        const state = itemToProduct.get(catalogItemId);
        if (!state) return { success: false, error: { code: "NOT_FOUND", message: catalogItemId } };
        if (body.image !== undefined) {
          state.image = typeof body.image === "string" && body.image ? body.image : null;
        }
        return { success: true, data: { changed: true } };
      }

      if (path === "catalog-items/set-on-sale") {
        const entryId = String(body.entryId);
        const state = pageToProduct.get(entryId);
        if (!state) return { success: false, error: { code: "NOT_FOUND", message: entryId } };
        state.onSale = Boolean(body.onSale);
        return { success: true, data: { changed: true } };
      }

      return { success: false, error: { code: "NOT_FOUND", message: path } };
    },
  };

  return {
    runtime,
    products,
    itemToSku,
    routeCalls,
    optionRevisionsBySku,
    get maxConcurrentCreates() {
      return maxConcurrentCreates;
    },
  };
}

let db: Kysely<never>;
beforeEach(async () => {
  db = new Kysely<never>({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db as never);
  const seed = JSON.parse(readFileSync(new URL("../../starter/seed/seed.json", import.meta.url), "utf8"));
  await applySeed(db as never, seed, { includeContent: false, onConflict: "skip", skipMediaDownload: true });
});
afterEach(async () => {
  await db.destroy();
});

describe("playground startup seeding (D1a)", () => {
  it("parallelizes independent catalog setup, respects variant revision ordering, skips redundant catalog_items scan, and produces exact demo state", async () => {
    const fake = createFakeCommerceRuntime(db, { createDelayMs: 15 });
    let catalogItemsScans = 0;
    const trackedDb = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "selectFrom") {
          return (table: string) => {
            const origSelect = (target as { selectFrom: (t: string) => Record<string, unknown> }).selectFrom;
            const builder = origSelect.call(target, table);
            if (table !== "_plugin_storage") return builder;
            const wrap = (obj: Record<string, unknown>, sawCatalogItems = false): Record<string, unknown> =>
              new Proxy(obj, {
                get(bTarget, bProp, bRecv) {
                  const value: unknown = Reflect.get(bTarget, bProp, bRecv);
                  if (typeof value !== "function") return value;
                  return (...args: unknown[]) => {
                    const hitCatalogItems = sawCatalogItems || args.includes("catalog_items");
                    if ((bProp === "execute" || bProp === "executeTakeFirst") && hitCatalogItems) {
                      catalogItemsScans += 1;
                    }
                    const next = (value as (...a: unknown[]) => unknown).apply(bTarget, args);
                    if (next && typeof next === "object" && !("then" in next)) {
                      return wrap(next as Record<string, unknown>, hitCatalogItems);
                    }
                    return next;
                  };
                },
              });
            return wrap(builder);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    const result = await ensurePlaygroundDemoCatalog(trackedDb as never, {
      runtime: fake.runtime,
      origin: "https://playground.dinkuskit.com",
    });

    // All 9 demo products created concurrently, preserving DEMO_PRODUCTS ordering in the returned list.
    expect(result.connected).toBe(true);
    expect(result.created).toEqual(DEMO_PRODUCTS.map((product) => product.sku));
    expect(fake.maxConcurrentCreates).toBeGreaterThan(1);
    // All sample-order SKUs came directly from createProduct -> zero redundant catalog_items scans!
    expect(catalogItemsScans).toBe(0);

    // Variant option revisions were applied strictly in order (option 0 undefined -> option 1 revision 1).
    expect(fake.optionRevisionsBySku.get("DEMO-HOSTED-HOODIE-S")).toEqual([undefined, 1]);

    // Every product is on sale, has its deterministic Media Library image linked, and every SKU (including all 6 hoodie variants) got exact prices & availability.
    for (const product of DEMO_PRODUCTS) {
      const state = fake.products.get(product.sku.toUpperCase());
      expect(state).toBeDefined();
      expect(state!.onSale).toBe(true);
      expect(state!.image).toBeTruthy();
      const expectedSkus = product.variant
        ? product.variant.members.map((member) => member.sku)
        : [product.sku];
      expect(state!.members.map((member) => member.sku).sort()).toEqual([...expectedSkus].sort());
      for (const member of state!.members) {
        expect(state!.prices.get(member.catalogItemId)).toEqual({
          regular: dollars(demoRegularMinorForSku(product, member.sku)),
          sale: product.saleMinor === null ? "" : dollars(product.saleMinor),
          stockStatus: STOCK_STATUS[demoAvailabilityForSku(product, member.sku)] ?? "in-stock",
        });
      }
    }

    // Merchant settings and both sample orders (+ practice label) were seeded identically.
    const settings = await loadMerchantStoreSettings(createSettingsAccess(new OptionsRepository(db as never), PLAYGROUND_COMMERCE_ID));
    expect(settings.settings).toMatchObject({ storeCountry: "US", shippingCountries: ["US"], requirePhoneNumber: false });
    const orders = new PluginStorageRepository<OrderRecord>(db as never, PLAYGROUND_COMMERCE_ID, ORDERS_COLLECTION, []);
    const shipped = await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[0]!);
    const paid = await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[1]!);
    expect(shipped?.number).toBe(1001);
    expect(paid?.number).toBe(1002);
    const hoodieState = fake.products.get("DEMO-HOSTED-HOODIE-S")!;
    const hoodieMedium = hoodieState.members.find((member) => member.sku === "DEMO-HOSTED-HOODIE-M")!;
    expect(paid?.paidOrder.lines[0]?.catalogItemId).toBe(hoodieMedium.catalogItemId);
    const labels = new PluginStorageRepository<Label>(db as never, STAND_IN_STORAGE.pluginId, STAND_IN_STORAGE.labels, []);
    expect(await labels.get(`practice_${PLAYGROUND_SAMPLE_ORDER_IDS[0]!}`)).toMatchObject({ status: "bought", practice: true });

    // Durable seed marker was persisted in _emdash_options.
    const marker = await new OptionsRepository(db as never).get<PlaygroundSeedMarker>(PLAYGROUND_SEED_MARKER_OPTION);
    expect(marker).toEqual({
      version: PLAYGROUND_SEED_VERSION,
      connected: true,
      commerceId: PLAYGROUND_COMMERCE_ID,
    });
  });

  it("skips re-seeding on a cold isolate via the durable marker and re-seeds cleanly when the seed version bumps", async () => {
    const fake = createFakeCommerceRuntime(db);
    const first = await ensurePlaygroundDemoCatalog(db as never, {
      runtime: fake.runtime,
      origin: "https://playground.dinkuskit.com",
    });
    expect(first.created).toHaveLength(DEMO_PRODUCTS.length);
    expect(fake.routeCalls.length).toBeGreaterThan(0);

    // Save a custom merchant setting so we can prove a version-bump re-seed keeps visitor edits intact.
    const settings = createSettingsAccess(new OptionsRepository(db as never), PLAYGROUND_COMMERCE_ID);
    const before = await loadMerchantStoreSettings(settings);
    await saveMerchantStoreSettings(settings, {
      expectedRevision: before.revision,
      storeCountry: "US",
      sellingCountries: ["US"],
      shippingCountries: [],
      requirePhoneNumber: true,
    });

    // Fresh cold isolate (no in-memory session cache) hits the same DB -> zero Commerce calls!
    fake.routeCalls.length = 0;
    const coldSkip = await ensurePlaygroundDemoCatalog(db as never, {
      runtime: fake.runtime,
      origin: "https://playground.dinkuskit.com",
    });
    expect(coldSkip).toEqual({ created: [], connected: true });
    expect(fake.routeCalls).toEqual([]);

    // Bumping seedVersion invalidates the marker, re-runs create-only-if-missing setup, and updates the marker.
    const bumpedVersion = PLAYGROUND_SEED_VERSION + 1;
    const afterBump = await ensurePlaygroundDemoCatalog(db as never, {
      runtime: fake.runtime,
      origin: "https://playground.dinkuskit.com",
      seedVersion: bumpedVersion,
    });
    expect(afterBump).toEqual({ created: [], connected: true });
    expect(fake.routeCalls.length).toBeGreaterThan(0);
    expect(await new OptionsRepository(db as never).get<PlaygroundSeedMarker>(PLAYGROUND_SEED_MARKER_OPTION)).toEqual({
      version: bumpedVersion,
      connected: true,
      commerceId: PLAYGROUND_COMMERCE_ID,
    });
    expect((await loadMerchantStoreSettings(settings)).settings).toMatchObject({
      shippingCountries: [],
      requirePhoneNumber: true,
    });
  });

  it("retries connection when a previously non-https or failed-connect store is later accessed over https", async () => {
    // Seed over http:// first (Connect is skipped on non-https).
    const httpFake = createFakeCommerceRuntime(db);
    const httpFirst = await ensurePlaygroundDemoCatalog(db as never, {
      runtime: httpFake.runtime,
      origin: "http://localhost:4321",
    });
    expect(httpFirst.connected).toBe(false);
    expect(await new OptionsRepository(db as never).get<PlaygroundSeedMarker>(PLAYGROUND_SEED_MARKER_OPTION)).toEqual({
      version: PLAYGROUND_SEED_VERSION,
      connected: false,
      commerceId: PLAYGROUND_COMMERCE_ID,
    });

    // A second http:// cold isolate skips cleanly.
    httpFake.routeCalls.length = 0;
    const httpSecond = await ensurePlaygroundDemoCatalog(db as never, {
      runtime: httpFake.runtime,
      origin: "http://localhost:4321",
    });
    expect(httpSecond).toEqual({ created: [], connected: false });
    expect(httpFake.routeCalls).toEqual([]);

    // An https:// request when Connect fails still keeps catalog seeding skipped (only calls admin)
    // and leaves connected: false so a later healthy request retries Connect without re-seeding catalog.
    const failingHttps = createFakeCommerceRuntime(db, { connectSucceeds: false });
    const failedConnect = await ensurePlaygroundDemoCatalog(db as never, {
      runtime: failingHttps.runtime,
      origin: "https://playground.dinkuskit.com",
    });
    expect(failedConnect).toEqual({ created: [], connected: false });
    expect(failingHttps.routeCalls.every((call) => call.path === "admin")).toBe(true);
    expect(await new OptionsRepository(db as never).get<PlaygroundSeedMarker>(PLAYGROUND_SEED_MARKER_OPTION)).toEqual({
      version: PLAYGROUND_SEED_VERSION,
      connected: false,
      commerceId: PLAYGROUND_COMMERCE_ID,
    });

    // Once Connect succeeds over https://, only admin runs (zero catalog calls), marker upgrades to connected: true,
    // and subsequent calls skip everything.
    const healthyHttps = createFakeCommerceRuntime(db, { connectSucceeds: true });
    const upgraded = await ensurePlaygroundDemoCatalog(db as never, {
      runtime: healthyHttps.runtime,
      origin: "https://playground.dinkuskit.com",
    });
    expect(upgraded).toEqual({ created: [], connected: true });
    expect(healthyHttps.routeCalls.every((call) => call.path === "admin")).toBe(true);
    expect(await new OptionsRepository(db as never).get<PlaygroundSeedMarker>(PLAYGROUND_SEED_MARKER_OPTION)).toEqual({
      version: PLAYGROUND_SEED_VERSION,
      connected: true,
      commerceId: PLAYGROUND_COMMERCE_ID,
    });
    healthyHttps.routeCalls.length = 0;
    expect(
      await ensurePlaygroundDemoCatalog(db as never, {
        runtime: healthyHttps.runtime,
        origin: "https://playground.dinkuskit.com",
      }),
    ).toEqual({ created: [], connected: true });
    expect(healthyHttps.routeCalls).toEqual([]);
  });

  it("persists the practice label before its completed sample order so a label write failure leaves the order unwritten and recovers on retry", async () => {
    const fake = createFakeCommerceRuntime(db);
    let labelFailures = 0;
    const failLabelOnceDb = new Proxy(db as object, {
      get(target, prop, receiver) {
        if (prop === "insertInto") {
          return (table: string) => {
            const origInsert = (target as { insertInto: (t: string) => Record<string, unknown> }).insertInto;
            const builder = origInsert.call(target, table);
            if (table !== "_plugin_storage") return builder;
            const wrap = (obj: Record<string, unknown>, isLabelWrite = false): Record<string, unknown> =>
              new Proxy(obj, {
                get(bTarget, bProp, bRecv) {
                  const value: unknown = Reflect.get(bTarget, bProp, bRecv);
                  if (typeof value !== "function") return value;
                  return (...args: unknown[]) => {
                    const touchesLabel =
                      isLabelWrite ||
                      args.some(
                        (arg) =>
                          arg !== null &&
                          typeof arg === "object" &&
                          (arg as { collection?: unknown }).collection === STAND_IN_STORAGE.labels,
                      );
                    if ((bProp === "execute" || bProp === "executeTakeFirst") && touchesLabel && labelFailures === 0) {
                      labelFailures += 1;
                      return Promise.reject(new Error("transient practice label write failure"));
                    }
                    const next = (value as (...a: unknown[]) => unknown).apply(bTarget, args);
                    if (next && typeof next === "object" && !("then" in next)) {
                      return wrap(next as Record<string, unknown>, touchesLabel);
                    }
                    return next;
                  };
                },
              });
            return wrap(builder);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });

    await expect(
      ensurePlaygroundDemoCatalog(failLabelOnceDb as never, {
        runtime: fake.runtime,
        origin: "https://playground.dinkuskit.com",
      }),
    ).rejects.toThrow("transient practice label write failure");
    expect(labelFailures).toBe(1);

    const orders = new PluginStorageRepository<OrderRecord>(db as never, PLAYGROUND_COMMERCE_ID, ORDERS_COLLECTION, []);
    const labels = new PluginStorageRepository<Label>(db as never, STAND_IN_STORAGE.pluginId, STAND_IN_STORAGE.labels, []);
    // The shipped sample order MUST NOT exist without its practice label, and the seed marker MUST NOT be persisted.
    expect(await labels.get(`practice_${PLAYGROUND_SAMPLE_ORDER_IDS[0]!}`)).toBeNull();
    expect(await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[0]!)).toBeNull();
    expect(await new OptionsRepository(db as never).get(PLAYGROUND_SEED_MARKER_OPTION)).toBeNull();

    // Retry succeeds cleanly: both the practice label and completed sample order exist, and the marker is persisted.
    await ensurePlaygroundDemoCatalog(db as never, {
      runtime: fake.runtime,
      origin: "https://playground.dinkuskit.com",
    });
    expect(await labels.get(`practice_${PLAYGROUND_SAMPLE_ORDER_IDS[0]!}`)).toMatchObject({ status: "bought", practice: true });
    expect(await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[0]!)).toMatchObject({ revision: 2 });
    expect(await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[1]!)).toBeDefined();
    expect(await new OptionsRepository(db as never).get<PlaygroundSeedMarker>(PLAYGROUND_SEED_MARKER_OPTION)).toEqual({
      version: PLAYGROUND_SEED_VERSION,
      connected: true,
      commerceId: PLAYGROUND_COMMERCE_ID,
    });
  });

  it("upgrades an existing pre-marker playground database without clobbering products, settings, or orders, then skips on next cold start", async () => {
    // Seed a store first, then delete the seed marker to simulate a live pre-upgrade Playground DB.
    const fake = createFakeCommerceRuntime(db);
    await ensurePlaygroundDemoCatalog(db as never, {
      runtime: fake.runtime,
      origin: "https://playground.dinkuskit.com",
    });

    // Populate catalog_items rows (as real Commerce holds them, including variant members like DEMO-HOSTED-HOODIE-M).
    const catalog = new PluginStorageRepository<Record<string, unknown>>(db as never, PLAYGROUND_COMMERCE_ID, "catalog_items", []);
    for (const product of fake.products.values()) {
      for (const member of product.members) {
        await catalog.put(member.catalogItemId, {
          recordKind: "catalog-item",
          itemId: member.catalogItemId,
          sku: member.sku,
          name: product.name,
        });
      }
    }

    // Record visitor edits: custom merchant settings and a visitor-placed order.
    const settings = createSettingsAccess(new OptionsRepository(db as never), PLAYGROUND_COMMERCE_ID);
    const savedBefore = await loadMerchantStoreSettings(settings);
    await saveMerchantStoreSettings(settings, {
      expectedRevision: savedBefore.revision,
      storeCountry: "US",
      sellingCountries: ["US"],
      shippingCountries: [],
      requirePhoneNumber: true,
    });
    const orders = new PluginStorageRepository<Record<string, unknown>>(db as never, PLAYGROUND_COMMERCE_ID, ORDERS_COLLECTION, []);
    await orders.put("ord_visitor_existing", {
      number: 1003,
      revision: 1,
      paidOrder: { orderId: "ord_visitor_existing" },
    });
    const shippedBefore = await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[0]!);
    const paidBefore = await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[1]!);

    // Remove the durable seed marker to reproduce a pre-upgrade DB created before this release.
    const optionsRepo = new OptionsRepository(db as never);
    await optionsRepo.delete(PLAYGROUND_SEED_MARKER_OPTION);
    expect(await optionsRepo.get(PLAYGROUND_SEED_MARKER_OPTION)).toBeNull();

    // First cold start after upgrade: does not recreate products or clobber edits/orders, and persists the marker.
    fake.routeCalls.length = 0;
    const upgraded = await ensurePlaygroundDemoCatalog(db as never, {
      runtime: fake.runtime,
      origin: "https://playground.dinkuskit.com",
    });
    expect(upgraded).toEqual({ created: [], connected: true });
    expect(fake.routeCalls.some((call) => call.op === "create")).toBe(false);
    expect((await loadMerchantStoreSettings(settings)).settings).toMatchObject({
      shippingCountries: [],
      requirePhoneNumber: true,
    });
    expect(await orders.get("ord_visitor_existing")).toMatchObject({ number: 1003 });
    expect(await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[0]!)).toEqual(shippedBefore);
    expect(await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[1]!)).toEqual(paidBefore);
    expect(await optionsRepo.get<PlaygroundSeedMarker>(PLAYGROUND_SEED_MARKER_OPTION)).toEqual({
      version: PLAYGROUND_SEED_VERSION,
      connected: true,
      commerceId: PLAYGROUND_COMMERCE_ID,
    });

    // Subsequent cold start skips completely with zero Commerce route calls.
    fake.routeCalls.length = 0;
    expect(
      await ensurePlaygroundDemoCatalog(db as never, {
        runtime: fake.runtime,
        origin: "https://playground.dinkuskit.com",
      }),
    ).toEqual({ created: [], connected: true });
    expect(fake.routeCalls).toEqual([]);
  });

  it("does not skip seeding when the persisted marker lacks or mismatches the active Commerce identity", async () => {
    const optionsRepo = new OptionsRepository(db as never);
    // Reproduce a pre-identity version-1 connected marker (for example from a beta Commerce store).
    await optionsRepo.set(PLAYGROUND_SEED_MARKER_OPTION, {
      version: PLAYGROUND_SEED_VERSION,
      connected: true,
    });

    const fake = createFakeCommerceRuntime(db);
    const initialized = await ensurePlaygroundDemoCatalog(db as never, {
      runtime: fake.runtime,
      origin: "https://playground.dinkuskit.com",
    });
    expect(initialized.connected).toBe(true);
    expect(initialized.created).toEqual(DEMO_PRODUCTS.map((product) => product.sku));
    expect(await optionsRepo.get<PlaygroundSeedMarker>(PLAYGROUND_SEED_MARKER_OPTION)).toEqual({
      version: PLAYGROUND_SEED_VERSION,
      connected: true,
      commerceId: PLAYGROUND_COMMERCE_ID,
    });

    // A marker stamped with a different Commerce identity also re-runs idempotent setup and updates the marker.
    await optionsRepo.set(PLAYGROUND_SEED_MARKER_OPTION, {
      version: PLAYGROUND_SEED_VERSION,
      connected: true,
      commerceId: "r_fjzjvld3ssb4j63o",
    });
    fake.routeCalls.length = 0;
    const switched = await ensurePlaygroundDemoCatalog(db as never, {
      runtime: fake.runtime,
      origin: "https://playground.dinkuskit.com",
    });
    expect(switched).toEqual({ created: [], connected: true });
    expect(fake.routeCalls.length).toBeGreaterThan(0);
    expect(await optionsRepo.get<PlaygroundSeedMarker>(PLAYGROUND_SEED_MARKER_OPTION)).toEqual({
      version: PLAYGROUND_SEED_VERSION,
      connected: true,
      commerceId: PLAYGROUND_COMMERCE_ID,
    });
  });
});
