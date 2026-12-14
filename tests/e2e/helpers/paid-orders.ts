import { execFileSync } from "node:child_process";

import { COMMERCE_ID } from "./product-page";

// Paid orders as Commerce's paid-order receiver stores them ({ paidOrder, emailKey, number, revision }), written into
// the installed Commerce's own storage (its Registry runtime id), so a page reads them through the real route.
const DATABASE = ".artifacts/e2e/content.db";

export type PaidOrderLine = { catalogItemId: string; quantity: number; name: string; unitMinor: string };
export type PaidOrderSeed = { id: string; number: number; email: string; name: string; lines?: PaidOrderLine[] };

const RED_HATS: PaidOrderLine[] = [{ catalogItemId: "item-hat", quantity: 2, name: "Red hat", unitMinor: "1200" }];

const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`;
const sqlite = (statement: string) => execFileSync("sqlite3", ["-json", DATABASE, statement], { encoding: "utf8" });

/** Rows of the proof store's database, read with the sqlite3 CLI. */
function storeRows<T>(statement: string): T[] {
  const out = sqlite(statement).trim();
  return out ? JSON.parse(out) as T[] : [];
}

/** Rows of one of the installed Commerce's storage collections. */
export function commerceRows<T>(collection: string): T[] {
  return storeRows<{ data: string }>(`SELECT data FROM _plugin_storage WHERE plugin_id = ${sqlText(COMMERCE_ID)} AND collection = ${sqlText(collection)}`)
    .map((row) => JSON.parse(row.data) as T);
}

const usd = (minor: string) => ({ currency: "USD", minor });

function paidOrderRow(order: PaidOrderSeed) {
  const lines = order.lines ?? RED_HATS;
  const total = lines.reduce((sum, line) => sum + BigInt(line.unitMinor) * BigInt(line.quantity), 0n);
  return {
    number: order.number, revision: 1, emailKey: order.email.toLowerCase(),
    paidOrder: {
      schema: "dinkuskit.commerce.paid-order/v1", orderId: order.id, receiptId: `rcpt-${order.id}`, attemptId: `attempt-${order.id}`,
      paymentId: `pi_${order.id}`, paidAt: "2026-11-01T15:00:00.000Z", mode: "test",
      lines: lines.map((line) => ({ catalogItemId: line.catalogItemId, quantity: line.quantity, name: line.name, unitPrice: usd(line.unitMinor) })),
      total: usd(total.toString()),
      contactSnapshot: { schema: "dinkuskit.commerce.checkout-contact/v1", requirePhoneNumber: false, revision: null,
        contact: { email: order.email, phone: "555-0100", delivery: { name: order.name, line1: "1 Lookup Way", city: "Springfield", region: "IL", postalCode: "62701", country: "US" } } },
    },
  };
}

/**
 * Writes paid orders into the installed Commerce's storage; an order without `lines` holds two red hats.
 * Playwright global setup has already warmed the installed Commerce and seeded its catalog.
 */
export function seedPaidOrders(orders: PaidOrderSeed[]): void {
  const columns = storeRows<{ name: string }>("PRAGMA table_info(_plugin_storage)").map((column) => column.name);
  const now = new Date().toISOString();
  for (const order of orders) {
    const row: Record<string, string> = { plugin_id: COMMERCE_ID, collection: "orders", id: order.id,
      data: JSON.stringify(paidOrderRow(order)), created_at: now, updated_at: now,
      ...(columns.includes("revision") ? { revision: crypto.randomUUID() } : {}) };
    const keys = Object.keys(row).filter((key) => columns.includes(key));
    sqlite(`INSERT INTO _plugin_storage (${keys.join(",")}) VALUES (${keys.map((key) => sqlText(row[key]!)).join(",")})`);
  }
}
