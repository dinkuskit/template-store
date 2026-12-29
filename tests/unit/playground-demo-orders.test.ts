import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PluginStorageRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { runWithContext } from "emdash/request-context";
import { createDialect } from "emdash/db/sqlite";
import { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHECKOUT_PRICING_SCHEMA,
  ORDER_LOOKUP_GUESSES_COLLECTION,
  ORDERS_COLLECTION,
  checkOrder,
  lookUpOrder,
  ordersApi,
  ordersView,
  type OrderRecord,
} from "@dinkuskit/playground-commerce";
import { checkOrder as checkStoreOrder, ordersApi as storeOrdersApi } from "@dinkuskit/commerce";

import { ensureCommerceStorageIndexes, PLAYGROUND_COMMERCE_ID } from "../../apps/playground/src/features/playground/demo-commerce-seed.js";
import { playgroundDinkusKitFetch } from "../../apps/playground/src/features/playground-plugins/dinkuskit-stand-in.js";
import {
  ensurePlaygroundSampleOrders,
  PLAYGROUND_SAMPLE_ORDER_IDS,
  PLAYGROUND_SAMPLE_ORDER_SKUS,
} from "../../apps/playground/src/features/playground/demo-orders.js";
import { PLAYGROUND_FLAT_RATE_SHIPPING } from "../../apps/playground/src/features/playground/flat-rate-shipping.js";
import {
  DEMO_PRODUCTS,
  demoRegularMinorForSku,
} from "../../starter/src/features/demo-catalog/demo-seed-policy.js";
import { orderLookupView } from "../../starter/src/features/order-lookup/index.js";

const ORIGIN = "https://playground.dinkuskit.com";
const COMMERCE_STORAGE = (
  JSON.parse(readFileSync(new URL("../../.artifacts/playground-plugins/commerce/package/manifest.json", import.meta.url), "utf8")) as {
    storage: Record<string, { indexes?: Array<string | string[]>; uniqueIndexes?: Array<string | string[]> }>;
  }
).storage;

function catalogItemMap(): Map<string, string> {
  return new Map(PLAYGROUND_SAMPLE_ORDER_SKUS.map((sku) => [sku, `item_${sku.toLowerCase()}`]));
}

function effectiveDemoMinor(sku: string): string {
  const upper = sku.toUpperCase();
  const product = DEMO_PRODUCTS.find(
    (entry) => entry.sku === upper || entry.variant?.members.some((member) => member.sku === upper),
  );
  if (!product) throw new Error(`Missing demo product for SKU ${sku}`);
  return product.saleMinor ?? demoRegularMinorForSku(product, upper);
}

let db: Kysely<never>;

beforeEach(async () => {
  db = new Kysely<never>({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db as never);
  await ensureCommerceStorageIndexes(db as never, PLAYGROUND_COMMERCE_ID, COMMERCE_STORAGE);
});

afterEach(async () => {
  await db.destroy();
});

describe("playground demo orders", () => {
  it("seeds emailKey, shippedKey, paidKey, and accurate pricing breakdowns matching Commerce invariants", async () => {
    const fixedNow = Date.UTC(2026, 11, 29, 12, 0, 0);
    await ensurePlaygroundSampleOrders(db as never, catalogItemMap(), fixedNow);

    const orders = new PluginStorageRepository<OrderRecord>(db as never, PLAYGROUND_COMMERCE_ID, ORDERS_COLLECTION, []);
    const shipped = await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[0]!);
    const paid = await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[1]!);

    expect(shipped).not.toBeNull();
    expect(paid).not.toBeNull();

    // Both records satisfy Commerce's own checkOrder validator (v0.9.0 playground release and v0.10.0 store release).
    expect(checkOrder({ id: shipped!.paidOrder.orderId, data: shipped! })).toEqual(shipped);
    expect(checkOrder({ id: paid!.paidOrder.orderId, data: paid! })).toEqual(paid);
    expect(checkStoreOrder({ id: shipped!.paidOrder.orderId, data: shipped! as never })).toEqual(shipped);
    expect(checkStoreOrder({ id: paid!.paidOrder.orderId, data: paid! as never })).toEqual(paid);

    expect(shipped!.emailKey).toBe("jordan.rivers@example.com");
    expect(shipped!.paidKey).toBe(`${shipped!.paidOrder.paidAt} ${shipped!.paidOrder.orderId}`);
    expect(shipped!.completed).toMatchObject({ carrier: "USPS", tracking: "TEST10010000000" });
    expect(shipped!.shippedKey).toBe(`${shipped!.completed!.at} ${shipped!.paidOrder.orderId}`);
    expect(shipped!.revision).toBe(2);

    expect(paid!.emailKey).toBe("sam.okafor@example.com");
    expect(paid!.paidKey).toBe(`${paid!.paidOrder.paidAt} ${paid!.paidOrder.orderId}`);
    expect(paid!.completed).toBeUndefined();
    expect(paid!.shippedKey).toBeUndefined();
    expect(paid!.revision).toBe(1);

    const itemToSku = new Map([...catalogItemMap().entries()].map(([sku, id]) => [id, sku]));
    for (const [record, expectedSubtotal, expectedTotal] of [
      [shipped!, "5000", "5500"],
      [paid!, "10800", "11300"],
    ] as const) {
      const { paidOrder } = record;
      const pricing = paidOrder.pricing!;
      expect(pricing).toBeDefined();
      expect(pricing.schema).toBe(CHECKOUT_PRICING_SCHEMA);
      expect(pricing.lines).toHaveLength(paidOrder.lines.length);

      let sumLines = 0n;
      for (let i = 0; i < paidOrder.lines.length; i += 1) {
        const line = paidOrder.lines[i]!;
        const pricingLine = pricing.lines[i]!;
        const sku = itemToSku.get(line.catalogItemId)!;
        expect(line.unitPrice).toEqual({ currency: "USD", minor: effectiveDemoMinor(sku) });
        const expectedLineMinor = BigInt(line.unitPrice.minor) * BigInt(line.quantity);
        sumLines += expectedLineMinor;
        expect(pricingLine).toEqual({
          catalogItemId: line.catalogItemId,
          quantity: line.quantity,
          unitPrice: line.unitPrice,
          lineSubtotal: { currency: "USD", minor: expectedLineMinor.toString() },
          discount: { currency: "USD", minor: "0" },
          netAmount: { currency: "USD", minor: expectedLineMinor.toString() },
        });
      }

      expect(pricing.merchandiseSubtotal).toEqual({ currency: "USD", minor: expectedSubtotal });
      expect(sumLines.toString()).toBe(pricing.merchandiseSubtotal.minor);
      expect(pricing.couponDiscount).toEqual({ currency: "USD", minor: "0" });
      expect(pricing.netMerchandise).toEqual({
        currency: "USD",
        minor: (BigInt(pricing.merchandiseSubtotal.minor) - BigInt(pricing.couponDiscount.minor)).toString(),
      });
      expect(pricing.shipping).toEqual({
        configurationId: PLAYGROUND_FLAT_RATE_SHIPPING.configurationId,
        revision: PLAYGROUND_FLAT_RATE_SHIPPING.revision,
        mode: PLAYGROUND_FLAT_RATE_SHIPPING.mode,
        charge: { currency: "USD", minor: PLAYGROUND_FLAT_RATE_SHIPPING.amount.minor },
      });
      expect(pricing.finalTotal).toEqual({
        currency: "USD",
        minor: (BigInt(pricing.netMerchandise.minor) + BigInt(pricing.shipping.charge.minor)).toString(),
      });
      expect(pricing.finalTotal).toEqual({ currency: "USD", minor: expectedTotal });
      expect(paidOrder.total).toEqual(pricing.finalTotal);
    }

    // Admin Orders detail view renders the itemized subtotal, shipping, and total.
    const shippedAdminText = JSON.stringify(ordersView({ status: "available", orders: [shipped!] }, shipped!.paidOrder.orderId));
    expect(shippedAdminText).toContain('"Items subtotal","value":"$50.00"');
    expect(shippedAdminText).toContain('"Shipping","value":"$5.00"');
    expect(shippedAdminText).toContain('"Order total","value":"$55.00"');

    const paidAdminText = JSON.stringify(ordersView({ status: "available", orders: [paid!] }, paid!.paidOrder.orderId));
    expect(paidAdminText).toContain('"Items subtotal","value":"$108.00"');
    expect(paidAdminText).toContain('"Shipping","value":"$5.00"');
    expect(paidAdminText).toContain('"Order total","value":"$113.00"');
  });

  it("supports Commerce email lookup and orderLookupView for both seeded sample orders", async () => {
    await ensurePlaygroundSampleOrders(db as never, catalogItemMap(), Date.UTC(2026, 11, 29, 12, 0, 0));

    const orders = new PluginStorageRepository<OrderRecord>(
      db as never,
      PLAYGROUND_COMMERCE_ID,
      ORDERS_COLLECTION,
      COMMERCE_STORAGE.orders?.indexes ?? [],
    );
    const guesses = new PluginStorageRepository<{ tries: number; expiresAt: number }>(
      db as never,
      PLAYGROUND_COMMERCE_ID,
      ORDER_LOOKUP_GUESSES_COLLECTION,
      COMMERCE_STORAGE.order_lookup_guesses?.indexes ?? [],
    );
    const ctx = {
      site: { url: ORIGIN },
      storage: { [ORDERS_COLLECTION]: orders, [ORDER_LOOKUP_GUESSES_COLLECTION]: guesses },
    };
    const lookup = (orderNumber: string, email: string) =>
      lookUpOrder(
        {
          input: { orderNumber, email },
          request: {
            url: `${ORIGIN}/_emdash/api/plugins/${PLAYGROUND_COMMERCE_ID}/orders/lookup`,
            headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
          },
        },
        ctx as never,
        1_800_000_000,
      );

    // Case-insensitive email and `#` prefix match the shipped sample order via emailKey index.
    const shippedLookup = await lookup("#1001", "JORDAN.RIVERS@EXAMPLE.COM");
    expect(shippedLookup.ok).toBe(true);
    if (!shippedLookup.ok) return;
    expect(shippedLookup.order).toMatchObject({
      orderId: "playground-sample-shipped",
      number: 1001,
      status: "completed",
      total: { currency: "USD", minor: "5500" },
      pricing: {
        merchandiseSubtotal: { currency: "USD", minor: "5000" },
        couponDiscount: { currency: "USD", minor: "0" },
        netMerchandise: { currency: "USD", minor: "5000" },
        shipping: { mode: "flat", charge: { currency: "USD", minor: "500" } },
        finalTotal: { currency: "USD", minor: "5500" },
      },
      completed: { carrier: "USPS", tracking: "TEST10010000000" },
    });
    expect(orderLookupView(shippedLookup.order)).toMatchObject({
      number: "1001",
      status: "Completed",
      totals: [
        { label: "Subtotal", amount: "$50.00" },
        { label: "Shipping", amount: "$5.00" },
        { label: "Total", amount: "$55.00" },
      ],
      carrier: "USPS",
      tracking: "TEST10010000000",
    });

    // Paid/unshipped sample order matches via emailKey index with Processing status and accurate breakdown.
    const paidLookup = await lookup("1002", "sam.okafor@example.com");
    expect(paidLookup.ok).toBe(true);
    if (!paidLookup.ok) return;
    expect(paidLookup.order).toMatchObject({
      orderId: "playground-sample-paid",
      number: 1002,
      status: "processing",
      total: { currency: "USD", minor: "11300" },
      pricing: {
        merchandiseSubtotal: { currency: "USD", minor: "10800" },
        couponDiscount: { currency: "USD", minor: "0" },
        netMerchandise: { currency: "USD", minor: "10800" },
        shipping: { mode: "flat", charge: { currency: "USD", minor: "500" } },
        finalTotal: { currency: "USD", minor: "11300" },
      },
      completed: null,
    });
    expect(orderLookupView(paidLookup.order)).toMatchObject({
      number: "1002",
      status: "Processing",
      totals: [
        { label: "Subtotal", amount: "$108.00" },
        { label: "Shipping", amount: "$5.00" },
        { label: "Total", amount: "$113.00" },
      ],
      carrier: null,
      tracking: null,
    });

    // Wrong email for an existing order number is refused cleanly.
    expect(await lookup("#1001", "sam.okafor@example.com")).toMatchObject({
      ok: false,
      error: { code: "ORDER_NOT_FOUND" },
    });
  });

  it("filters seeded sample orders accurately by shipped vs unshipped status in Commerce ordersApi", async () => {
    await ensurePlaygroundSampleOrders(db as never, catalogItemMap(), Date.UTC(2026, 11, 29, 12, 0, 0));

    const orders = new PluginStorageRepository<OrderRecord>(
      db as never,
      PLAYGROUND_COMMERCE_ID,
      ORDERS_COLLECTION,
      COMMERCE_STORAGE.orders?.indexes ?? [],
    );
    const ctx = { storage: { [ORDERS_COLLECTION]: orders } };
    const callApi = async (
      apiFn: typeof ordersApi,
      input: Record<string, unknown>,
    ) =>
      (await apiFn(
        { user: { role: 50 }, input } as never,
        ctx as never,
      )) as {
        orders?: Array<{ orderId: string; status: string; number: number; total: { minor: string } }>;
        total?: number;
        result?: string;
        order?: { orderId: string; status: string; version: number };
      };

    for (const apiFn of [ordersApi, storeOrdersApi as unknown as typeof ordersApi]) {
      const completed = await callApi(apiFn, { action: "list", status: "completed" });
      expect(completed.total).toBe(1);
      expect(completed.orders?.map((order) => [order.orderId, order.status, order.total.minor])).toEqual([
        ["playground-sample-shipped", "completed", "5500"],
      ]);

      const processing = await callApi(apiFn, { action: "list", status: "processing" });
      expect(processing.total).toBe(1);
      expect(processing.orders?.map((order) => [order.orderId, order.status, order.total.minor])).toEqual([
        ["playground-sample-paid", "processing", "11300"],
      ]);

      const newest = await callApi(apiFn, { action: "list", order: "newest" });
      expect(newest.total).toBe(2);
      expect(newest.orders?.map((order) => order.orderId)).toEqual([
        "playground-sample-paid",
        "playground-sample-shipped",
      ]);

      const oldest = await callApi(apiFn, { action: "list", order: "oldest" });
      expect(oldest.total).toBe(2);
      expect(oldest.orders?.map((order) => order.orderId)).toEqual([
        "playground-sample-shipped",
        "playground-sample-paid",
      ]);
    }

    // Completing the paid sample order and reopening the shipped sample order flips shippedKey filters cleanly.
    const completedPaid = await callApi(ordersApi, {
      action: "complete",
      orderId: "playground-sample-paid",
      version: 1,
      carrier: "USPS",
      tracking: "TEST10020000000",
    });
    expect(completedPaid.result).toBe("saved");
    expect(completedPaid.order?.status).toBe("completed");
    expect((await callApi(ordersApi, { action: "list", status: "completed" })).total).toBe(2);
    expect((await callApi(ordersApi, { action: "list", status: "processing" })).total).toBe(0);

    const reopenedShipped = await callApi(ordersApi, {
      action: "reopen",
      orderId: "playground-sample-shipped",
      version: 2,
    });
    expect(reopenedShipped.result).toBe("saved");
    expect(reopenedShipped.order?.status).toBe("processing");
    expect((await callApi(ordersApi, { action: "list", status: "completed" })).orders?.map((o) => o.orderId)).toEqual([
      "playground-sample-paid",
    ]);
    expect((await callApi(ordersApi, { action: "list", status: "processing" })).orders?.map((o) => o.orderId)).toEqual([
      "playground-sample-shipped",
    ]);
  });

  it("keeps shippedKey in sync when Playground Ship buys or cancels practice labels", async () => {
    await ensurePlaygroundSampleOrders(db as never, catalogItemMap(), Date.UTC(2026, 11, 29, 12, 0, 0));

    const orders = new PluginStorageRepository<OrderRecord>(
      db as never,
      PLAYGROUND_COMMERCE_ID,
      ORDERS_COLLECTION,
      COMMERCE_STORAGE.orders?.indexes ?? [],
    );
    const network = vi.fn(async () => new Response("network", { status: 599 }));
    const standIn = playgroundDinkusKitFetch(network as unknown as typeof fetch, {
      env: () => ({}),
      origin: () => ORIGIN,
    });
    const verifier = "playground-ship-label-sync-verifier-0123456789abcdef";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const pass = await runWithContext({ editMode: false, db } as never, async () => {
      const started = (await (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          protocol_version: 2,
          client_id: "dinkus-ship-emdash",
          service: "ship",
          code_challenge: challenge,
        }),
      })).json()) as { connection_id: string };
      const exchanged = (await (await standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_id: "dinkus-ship-emdash",
          connection_id: started.connection_id,
          code_verifier: verifier,
        }),
      })).json()) as { store_key: string };
      const issued = (await (await standIn("https://dinkuskit.com/api/store-passes", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${exchanged.store_key}` },
        body: JSON.stringify({ site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" }),
      })).json()) as { access_token: string };
      return issued.access_token;
    });

    // Cancelling the shipped sample's practice label clears both completed and shippedKey.
    const cancelRes = await runWithContext({ editMode: false, db } as never, () =>
      standIn(`https://ship.dinkuskit.com/v1/admin/labels/practice_${PLAYGROUND_SAMPLE_ORDER_IDS[0]!}/cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${pass}` },
      }));
    expect(cancelRes.status).toBe(200);
    const reopened = await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[0]!);
    expect(reopened?.completed).toBeUndefined();
    expect(reopened?.shippedKey).toBeUndefined();

    // Buying a practice label for the paid sample order sets both completed and shippedKey.
    const buyRes = await runWithContext({ editMode: false, db } as never, () =>
      standIn(`https://ship.dinkuskit.com/v1/admin/orders/${PLAYGROUND_SAMPLE_ORDER_IDS[1]!}/labels`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${pass}` },
        body: JSON.stringify({ version: 1, boxId: "small", weightOz: 12, service: "GA" }),
      }));
    expect(buyRes.status).toBe(200);
    const bought = (await buyRes.json()) as { label: { createdAt: string; tracking: string } };
    const shippedNow = await orders.get(PLAYGROUND_SAMPLE_ORDER_IDS[1]!);
    expect(shippedNow?.completed).toEqual({
      at: bought.label.createdAt,
      carrier: "USPS",
      tracking: bought.label.tracking,
    });
    expect(shippedNow?.shippedKey).toBe(`${bought.label.createdAt} ${PLAYGROUND_SAMPLE_ORDER_IDS[1]!}`);

    const completedList = (await ordersApi(
      { user: { role: 50 }, input: { action: "list", status: "completed" } } as never,
      { storage: { [ORDERS_COLLECTION]: orders } } as never,
    )) as { orders: Array<{ orderId: string }> };
    const processingList = (await ordersApi(
      { user: { role: 50 }, input: { action: "list", status: "processing" } } as never,
      { storage: { [ORDERS_COLLECTION]: orders } } as never,
    )) as { orders: Array<{ orderId: string }> };
    expect(completedList.orders.map((o) => o.orderId)).toEqual(["playground-sample-paid"]);
    expect(processingList.orders.map((o) => o.orderId)).toEqual(["playground-sample-shipped"]);
    expect(network).not.toHaveBeenCalled();
  });
});
