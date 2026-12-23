import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createStoreHost } from "../../src/index.ts";
import type { RunWithRuntime } from "../../src/call.ts";
import { createPlugin } from "../../src/mcp.ts";
import { CONTACT, openStore, outside, pinned, releasedStore } from "./store.mjs";

/*
 * A store with orders, carts and encrypted settings from the last stable releases (Commerce 0.9.0, Payments 0.6.1) gets
 * the current plugins and the host, and is then started again with money on its way. Real EmDash 1.7.1, SQLite and workerd.
 */

type Store = Awaited<ReturnType<typeof openStore>>;
type Saved = Awaited<ReturnType<Store["saved"]>>;
const COMMERCE = "plugin:r_gshdrqaldna3r7sn:settings:", PAYMENTS = "plugin:r_3brsc2on3bu673rn:settings:";
const PROOF_KEYS = [`${PAYMENTS}host_proof_key`, `${COMMERCE}host_proof_key`];
const urls = { successUrl: "/checkout/success", cancelUrl: "/checkout" };
/** The host as it is on the store that is open now. */
const hostOf = (store: Store) => createStoreHost({ emdashScheduled: () => {}, withEmDashRuntime: store.run });
const minute = (store: Store) => hostOf(store).scheduled({ scheduledTime: 60_000 }, {}, { waitUntil: () => {} });

let old: Awaited<ReturnType<typeof releasedStore>>, store: Store, installed: Saved;
/** The agents' tools reach the store that is open now, also after a restart. */
const onStore = ((work) => store.run(work)) as RunWithRuntime;
const current = () => openStore({ dir: old.dir, origin: old.origin, plugins: [createPlugin({ area: "catalog" }, onStore), createPlugin({ area: "orders" }, onStore)] });
let fakes: Record<string, string> & { fakeStripe(): { requests: unknown[]; sessions: Map<string, unknown>; pay(id?: string): string; fetch: unknown } };
let stripe: ReturnType<typeof fakes.fakeStripe>;

vi.setConfig({ testTimeout: 60_000 });
beforeAll(async () => {
  for (const name of ["error", "warn", "log"] as const) vi.spyOn(console, name).mockImplementation(() => {});
  fakes = await import(/* @vite-ignore */ `${pinned.payments.dir}/tests/helpers/fake-stripe.ts`);
  stripe = fakes.fakeStripe();
  outside.stripe = stripe as never;
  old = await releasedStore();
  store = await current();
  // As the old releases left it, before anything new was started on it.
  installed = old.saved;
}, 300_000);
afterAll(async () => { await store?.close(); });

/** What an agent with both grants reads. */
async function ask(tool: string, input: unknown) {
  const admin = await store.signIn("owner@example.test", 50), confirmed = { ...admin, "x-emdash-request": "1" };
  for (const id of ["dinkus-host-catalog", "dinkus-host-orders"]) expect((await store.http("PUT", `/_emdash/api/admin/plugins/${id}/mcp`, { enabled: true }, confirmed)).status).toBe(200);
  const made = await store.http("POST", "/_emdash/api/admin/api-tokens", { name: "agent", scopes: ["mcp:tools:dinkus-host-catalog", "mcp:tools:dinkus-host-orders"] }, confirmed);
  const answer = await store.http("POST", "/_emdash/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: input } }, { authorization: `Bearer ${made.body.data.token}`, "mcp-protocol-version": "2025-06-18" });
  return answer.body.result.structuredContent;
}
const optionsBut = ({ options }: Saved, names: string[]) => options.filter(({ name }) => !names.includes(name));
/** The options the released store had, but for EmDash's own count of plugin changes, which goes up as plugins are installed. */
const oldOptions = ({ options }: Saved) => options.filter(({ name }) => name !== "emdash:plugins:generation" && installed.options.some((had) => had.name === name));
const secrets = async () => [await store.secret("commerce", "connection"), await store.secret("payments", "registry_session")];
const paidCopies = async () => (await store.orders()).map(({ number, paidOrder }) => ({ number, paidOrder })).filter(({ number }) => number! <= 1006);
let history: Awaited<ReturnType<typeof paidCopies>>;

test("the released store is really populated, and starting the new plugins on it changes none of it", async () => {
  const count = (name: string) => installed.rows.filter(({ collection }) => collection === name).length;
  expect([count("catalog_items"), count("orders"), count("checkout_carts")]).toEqual([2, 6, 10]);
  expect(installed.options.map(({ name }) => name)).toEqual(expect.arrayContaining([
    `${COMMERCE}connection`, `${COMMERCE}installedCheckout`, `${COMMERCE}merchantStoreSettings`, `${PAYMENTS}registry_session`, "plugin:r_3brsc2on3bu673rn:state:registry-v2-control",
  ]));
  expect(installed.options.filter(({ name }) => PROOF_KEYS.includes(name) || name.startsWith("dinkuskit:host:"))).toEqual([]);
  const started = await store.saved();
  expect(started.rows).toEqual(installed.rows);
  expect(oldOptions(started)).toEqual(oldOptions(installed));
  expect(await secrets()).toEqual([old.secrets.connection, old.secrets.registry_session]);
  history = await paidCopies();
  expect(history.map(({ number }) => number).toSorted()).toEqual([1001, 1002, 1003, 1004, 1005, 1006]);
});

/** An order without `shipKey`, by which Commerce itself notes, the first time it is asked what waits for Ship, which orders do. */
const unnoted = ({ data, revision: _revision, updated_at: _at, ...row }: Saved["rows"][number] & { updated_at?: string }) => {
  const { shipKey: _key, ...order } = JSON.parse(data) as Record<string, unknown>;
  return { ...row, order };
};

test("the host's first look and first minutes add their own options and lose nothing that was there", async () => {
  const host = hostOf(store);
  expect(await host.health()).toMatchObject({ state: "missing", checkoutOpen: false, code: "PAYMENTS_NOT_CONNECTED" });
  expect((await store.saved()).rows).toEqual(installed.rows);
  await minute(store);
  await minute(store);
  const after = await store.saved(), had = new Set(installed.options.map(({ name }) => name));
  // Every row and every option there was, to the byte and the revision, the encrypted ones included. Orders alone gain Commerce's note.
  const orders = (saved: Saved) => saved.rows.filter(({ collection }) => collection === "orders").map(unnoted), others = (saved: Saved) => saved.rows.filter(({ collection }) => collection !== "orders");
  expect(others(after)).toEqual(others(installed));
  expect(orders(after)).toEqual(orders(installed));
  expect(oldOptions(after)).toEqual(oldOptions(installed));
  const added = after.options.filter(({ name }) => !had.has(name));
  expect(added.map(({ name }) => name).filter((name) => name.startsWith("plugin:r_"))).toEqual(PROOF_KEYS);
  for (const { name, value } of added.filter(({ name }) => PROOF_KEYS.includes(name))) expect(JSON.parse(value), name).toMatchObject({ $emdash: "plugin-setting" });
  expect(await secrets()).toEqual([old.secrets.connection, old.secrets.registry_session]);
  expect(stripe.requests).toEqual([]);
  console.info(`[upgrade] Commerce 0.9.0 + Payments 0.6.1 store: ${oldOptions(after).length} options and ${others(after).length} rows unchanged after health and 2 minutes, ${orders(after).length} orders the same but for Commerce's shipKey; added ${added.map(({ name }) => name).join(", ")}`);
});

test("agents read the old products and orders, without the shoppers", async () => {
  const { products } = await ask("dinkus-host-catalog__dinkus_catalog_list", {});
  expect(products.map(({ id, price }: Record<string, unknown>) => [id, price]).toSorted()).toEqual([["ebook", { currency: "USD", minor: "250" }], ["hat", { currency: "USD", minor: "250" }]]);
  const listed = await ask("dinkus-host-orders__dinkus_orders_list", {});
  const names = Object.fromEntries(Object.entries(old.orders).map(([name, id]) => [id, name]));
  expect(listed.orders.map(({ id, number, status }: Record<string, string>) => [names[id!], number, status]).toSorted((a: unknown[], b: unknown[]) => Number(a[1]) - Number(b[1]))).toEqual([
    ["sent", 1001, "processing"], ["labeled", 1002, "completed"], ["completed-unsent", 1003, "completed"], ["processing", 1004, "processing"], ["digital", 1005, "processing"], ["completed", 1006, "completed"],
  ]);
  const shown = await ask("dinkus-host-orders__dinkus_orders_show", { id: old.orders.labeled });
  expect(shown).toMatchObject({ number: 1002, total: { currency: "USD", minor: "500" }, lines: [{ itemId: "hat", name: "Hat", quantity: 2 }] });
  expect(JSON.stringify([listed, shown])).not.toMatch(/example\.test|Fixture Shopper|Bill Payer|SYNTHETIC/);
});

test("Ship is offered the two old orders it never had as they are now, once", async () => {
  await store.setting("ship", "connection", JSON.stringify({ siteId: "site_demo", storeKey: `dk_store_${"d".repeat(43)}` }));
  await minute(store);
  await minute(store);
  // 1001 and 1002 went to Ship under 0.9.0, and 1005 is a file. 1006 was completed before Ship heard of it.
  expect((outside.ship.orders as Array<{ orderId: string; version: number; status: string }>).map(({ orderId, version, status }) => [orderId, version, status]).toSorted())
    .toEqual([[old.orders["completed-unsent"], 2, "completed"], [old.orders.processing, 1, "processing"]].toSorted());
  expect(await paidCopies()).toEqual(history);
});

test("an old checkout keeps its page, an old order stays paid, and an old cart buys order 1007", async () => {
  await store.savePaymentKeys("save_stripe_key", { stripeKey: fakes.TEST_KEY });
  await store.setting("commerce", "shippingRate", { configurationId: "store-rate", revision: 1, mode: "free", name: "Shipping" });
  const host = hostOf(store), asked = stripe.sessions.size, { paying, processing, browsing } = old.shoppers as Record<string, string>;
  // Opened through the old relay: Payments never had it, so it is neither asked about nor opened a second time.
  const [{ attemptId }] = (JSON.parse(installed.rows.find(({ id }) => id === old.carts.paying)!.data) as { attempts: [{ attemptId: string }] }).attempts;
  const orderId = `order:${attemptId}`;
  expect(await host.startCheckout({ cartKey: paying!, ...urls })).toEqual({ status: "redirect", orderId, url: "https://pay.example.test/synthetic" });
  // Someone who came back from that page is not sent off to it again unasked.
  expect(await host.settleCheckout({ cartKey: paying! })).toEqual({ status: "unpaid", orderId });
  expect(await host.settleCheckout({ cartKey: processing! })).toMatchObject({ status: "paid", orderId: old.orders.processing });
  expect(stripe.sessions.size).toBe(asked);

  const started = await host.startCheckout({ cartKey: browsing!, checkout: { contact: CONTACT }, ...urls });
  expect(started.status, JSON.stringify(started)).toBe("redirect");
  stripe.pay();
  await minute(store);
  expect((await store.orders()).find(({ paidOrder }) => "orderId" in started && paidOrder.orderId === started.orderId)).toMatchObject({
    number: 1007, paidOrder: { lines: [{ catalogItemId: "hat", quantity: 2 }], total: { currency: "USD", minor: "500" } },
  });
  expect(await paidCopies()).toEqual(history);
});

test("started again without its proof key, the store keeps its payment keys, an open page and a payment Commerce hasn't heard of", async () => {
  await store.product("mug");
  const start = async () => {
    const cartKey = await store.cart("mug"), started = await hostOf(store).startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls });
    if (started.status !== "redirect") throw new Error(JSON.stringify(started));
    return { cartKey, ...started, sessionId: started.url.split("/").at(-1)! };
  };
  const waiting = await start(), owed = await start();
  stripe.pay(owed.sessionId);
  const real = store.runtime.handlePluginApiRoute;
  store.runtime.handlePluginApiRoute = async function (this: unknown, ...sent: Parameters<typeof real>) {
    return sent[2] === "checkout/financial-event" ? { success: false, error: { code: "ROUTE_ERROR", message: "BUSY: Try again." } } : real.apply(store.runtime, sent);
  } as typeof real;
  await hostOf(store).settleCheckout({ cartKey: owed.cartKey });
  store.runtime.handlePluginApiRoute = real;
  const unheard = async () => (await store.ledger()).filter(({ orderId }) => orderId === owed.orderId).map(({ ackedAt }) => ackedAt !== null);
  expect(await unheard()).toEqual([false]);
  // As the host finds a store whose Payments already works, on its first day there.
  for (const name of PROOF_KEYS) await store.options.delete(name);
  const before = await store.saved(), pages = stripe.sessions.size;
  await store.close({ keep: true });

  store = await current();
  expect((await store.saved()).rows).toEqual(before.rows);
  expect(await hostOf(store).health()).toMatchObject({ state: "compatible", checkoutOpen: true });
  const after = await store.saved();
  expect(before.options.map(({ name }) => name)).toContain(`${PAYMENTS}provider_keys`);
  expect(optionsBut(after, PROOF_KEYS)).toEqual(before.options);
  expect(after.rows).toEqual(before.rows);
  expect(after.options.filter(({ name }) => PROOF_KEYS.includes(name))).toHaveLength(2);

  await minute(store);
  expect(await unheard()).toEqual([true]);
  expect((await store.orders()).filter(({ paidOrder }) => paidOrder.orderId === owed.orderId)).toHaveLength(1);
  expect(await hostOf(store).startCheckout({ cartKey: waiting.cartKey, ...urls })).toEqual({ status: "redirect", orderId: waiting.orderId, url: waiting.url });
  expect(stripe.sessions.size).toBe(pages);
  expect(await secrets()).toEqual([old.secrets.connection, old.secrets.registry_session]);
  expect(await paidCopies()).toEqual(history);
  expect(await ask("dinkus-host-orders__dinkus_orders_show", { id: old.orders.labeled })).toMatchObject({ number: 1002, status: "completed" });
  expect(outside.elsewhere).toEqual([]);
  console.info(`[upgrade] restarted without host_proof_key: ${before.rows.length} rows and ${before.options.length} options unchanged, provider_keys included; the unheard payment became one order, the open page is the same`);
});
