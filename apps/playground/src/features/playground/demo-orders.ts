/**
 * The playground's two sample orders (GrillTrack playground-commerce-until-part-2-20261022):
 * one shipped, with its practice label, and one paid and waiting to ship. They sit
 * in Commerce's orders like every other TEST order, so Ship lists them beside the
 * prospect's own. Each takes the next number no order in the store has.
 * Made once per playground store; never touched after.
 */
import { PluginStorageRepository } from "emdash";
import { CHECKOUT_PRICING_SCHEMA, ORDER_NUMBERS_COLLECTION, ORDERS_COLLECTION, PAID_ORDER_SCHEMA } from "@dinkuskit/commerce";
import { PLAYGROUND_INSTALLED_PLUGIN_IDS } from "../playground-plugins/registry-plugins.mjs";
import { BOXES, STAND_IN_STORAGE, type Label } from "../playground-plugins/dinkuskit-stand-in.js";
import { PLAYGROUND_FLAT_RATE_SHIPPING } from "./flat-rate-shipping.js";

type Db = ConstructorParameters<typeof PluginStorageRepository>[0];
type Line = { sku: string; name: string; quantity: number; unitMinor: string };

/** Commerce's orders, under the id the playground installs it with (its Registry runtime id). */
const COMMERCE = PLAYGROUND_INSTALLED_PLUGIN_IDS.commerce;
const SHIPPING_MINOR = Number(PLAYGROUND_FLAT_RATE_SHIPPING.amount.minor);
const HOUR = 3_600_000;

const FIRST_NUMBER = 1001;

const SAMPLES: { orderId: string; paidHoursAgo: number; shippedHoursAgo?: number; name: string; email: string; city: string; region: string; postalCode: string; line1: string; lines: Line[] }[] = [
  {
    orderId: "playground-sample-shipped", paidHoursAgo: 50, shippedHoursAgo: 26,
    name: "Jordan Rivers", email: "jordan.rivers@example.com", line1: "214 Laurel Ave", city: "Asheville", region: "NC", postalCode: "28801",
    lines: [
      { sku: "DEMO-HOSTED-SHIRT", name: "Dinkus Demo Heavyweight T-Shirt", quantity: 1, unitMinor: "3200" },
      { sku: "DEMO-HOSTED-MUG", name: "Dinkus Demo Ceramic Mug", quantity: 1, unitMinor: "1800" },
    ],
  },
  {
    orderId: "playground-sample-paid", paidHoursAgo: 3,
    name: "Sam Okafor", email: "sam.okafor@example.com", line1: "88 Pine Street", city: "Knoxville", region: "TN", postalCode: "37902",
    lines: [
      { sku: "DEMO-HOSTED-HOODIE-M", name: "Dinkus Demo Everyday Hoodie", quantity: 1, unitMinor: "6000" },
      { sku: "DEMO-HOSTED-CAP", name: "Dinkus Demo Structured Cap", quantity: 2, unitMinor: "2400" },
    ],
  },
];

/** The sample orders' ids, so the playground tour can tell them from the visitor's own orders. */
export const PLAYGROUND_SAMPLE_ORDER_IDS: readonly string[] = SAMPLES.map((sample) => sample.orderId);
/** The SKUs referenced by the playground sample orders, upper-cased for catalog lookup. */
export const PLAYGROUND_SAMPLE_ORDER_SKUS: readonly string[] = [
  ...new Set(SAMPLES.flatMap((sample) => sample.lines.map((line) => line.sku.toUpperCase()))),
];

const money = (minor: number) => ({ currency: "USD", minor: String(minor) });

/** Adds the sample orders a playground store does not have yet; `items` maps each SKU to its catalog item. */
export async function ensurePlaygroundSampleOrders(db: Db, items: ReadonlyMap<string, string>, now = Date.now()): Promise<void> {
  const orders = new PluginStorageRepository<Record<string, unknown>>(db, COMMERCE, ORDERS_COLLECTION, []);
  const numbers = new PluginStorageRepository<{ next: number }>(db, COMMERCE, ORDER_NUMBERS_COLLECTION, []);
  const labels = new PluginStorageRepository<Label>(db, STAND_IN_STORAGE.pluginId, STAND_IN_STORAGE.labels, []);
  const seedable = SAMPLES.filter((sample) => sample.lines.every((line) => items.has(line.sku)));
  const present = await orders.getMany(seedable.map((sample) => sample.orderId));
  if (seedable.every((sample) => present.has(sample.orderId))) return;
  const taken = new Set<number>();
  const [, counter] = await Promise.all([
    (async () => {
      let cursor: string | undefined;
      do {
        const page = await orders.query({ limit: 100, ...(cursor ? { cursor } : {}) });
        for (const row of page.items) if (typeof row.data.number === "number") taken.add(row.data.number);
        cursor = page.cursor;
      } while (cursor);
    })(),
    numbers.get("next"),
  ]);
  let number = Math.max(FIRST_NUMBER, counter?.next ?? FIRST_NUMBER);
  const sampleWrites: Promise<unknown>[] = [];
  for (const sample of seedable) {
    if (present.has(sample.orderId)) continue;
    while (taken.has(number)) number += 1;
    taken.add(number);
    const assignedNumber = number;
    const lines = sample.lines.map((line) => ({
      catalogItemId: items.get(line.sku)!,
      name: line.name,
      quantity: line.quantity,
      unitPrice: money(Number(line.unitMinor)),
    }));
    const pricingLines = lines.map((line) => {
      const lineMinor = Number(line.unitPrice.minor) * line.quantity;
      return {
        catalogItemId: line.catalogItemId,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        lineSubtotal: money(lineMinor),
        discount: money(0),
        netAmount: money(lineMinor),
      };
    });
    const merchandise = pricingLines.reduce((sum, line) => sum + Number(line.lineSubtotal.minor), 0);
    const totalMinor = merchandise + SHIPPING_MINOR;
    const pricing = {
      schema: CHECKOUT_PRICING_SCHEMA,
      merchandiseSubtotal: money(merchandise),
      couponDiscount: money(0),
      netMerchandise: money(merchandise),
      shipping: {
        configurationId: PLAYGROUND_FLAT_RATE_SHIPPING.configurationId,
        revision: PLAYGROUND_FLAT_RATE_SHIPPING.revision,
        mode: PLAYGROUND_FLAT_RATE_SHIPPING.mode,
        charge: money(SHIPPING_MINOR),
      },
      finalTotal: money(totalMinor),
      lines: pricingLines,
    };
    const paidAt = new Date(now - sample.paidHoursAgo * HOUR).toISOString();
    const delivery = { name: sample.name, line1: sample.line1, city: sample.city, region: sample.region, postalCode: sample.postalCode, country: "US" };
    const record: Record<string, unknown> = {
      paidOrder: {
        schema: PAID_ORDER_SCHEMA,
        orderId: sample.orderId,
        receiptId: `${sample.orderId}-receipt`,
        attemptId: `${sample.orderId}-attempt`,
        paidAt,
        mode: "test",
        lines,
        total: money(totalMinor),
        pricing,
        contactSnapshot: { schema: "dinkuskit.commerce.checkout-contact/v1", contact: { email: sample.email, delivery }, requirePhoneNumber: false, revision: null },
      },
      emailKey: sample.email.trim().toLowerCase(),
      paidKey: `${paidAt} ${sample.orderId}`,
      number: assignedNumber,
      revision: 1,
    };
    let labelWrite: { id: string; label: Label } | undefined;
    if (sample.shippedHoursAgo !== undefined) {
      const at = new Date(now - sample.shippedHoursAgo * HOUR).toISOString();
      const tracking = `TEST${assignedNumber}0000000`;
      const box = BOXES[0]!;
      labelWrite = {
        id: `practice_${sample.orderId}`,
        label: {
          labelId: `practice_${sample.orderId}`, orderId: sample.orderId, version: 1, test: true, service: "GA", box, weightOz: 20,
          carrier: "USPS", tracking, status: "bought", createdAt: at, cancelledAt: null, practice: true, priceCents: null, refund: null, delivery: null,
        },
      };
      record.revision = 2;
      record.completed = { at, carrier: "USPS", tracking };
      record.shippedKey = `${at} ${sample.orderId}`;
    }
    sampleWrites.push((async () => {
      // Persist the practice label before its completed order so a label write failure leaves the order retryable.
      if (labelWrite) await labels.put(labelWrite.id, labelWrite.label);
      await orders.put(sample.orderId, record);
    })());
  }
  await Promise.all(sampleWrites);
  // The prospect's own first order comes after the samples.
  while (taken.has(number)) number += 1;
  if (!counter || counter.next < number) await numbers.put("next", { next: number });
}
