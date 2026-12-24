import { hkdfSync } from "node:crypto";
import { inboxDoor } from "@dinkuskit/courier/doors";
import { definePlugin } from "emdash";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createStoreHost } from "../../src/index.ts";
import { createPlugin } from "../../src/mcp.ts";
import { syncHostProofKey } from "../../src/proof-key.ts";
import type { HostRuntime } from "../../src/call.ts";
import { CONTACT, HOME, newEncryptionKey, openStore, ORIGIN, outside, pinned } from "./store.mjs";

/*
 * The host against real EmDash 1.8.0, SQLite, workerd and the merged Commerce, Payments and Ship builds (store.mjs).
 * The first store is reached through EmDash's real `withEmDashRuntime`.
 */

type Store = Awaited<ReturnType<typeof openStore>>;
type StripeDouble = {
  requests: unknown[]; elsewhere: string[]; sessions: Map<string, Record<string, unknown>>; webhooks: Array<Record<string, unknown>>;
  pay(sessionId?: string): string; expire(sessionId?: string): void; count(method: string, path: string): number;
  before: undefined | ((request: { method: string; path: string }) => Response | undefined);
};
let store: Store, stripe: StripeDouble, doubles: Record<string, unknown> & { TEST_KEY: string };
let signStripe: (payload: string, secret: string) => Promise<string>, stripeEvent: (type: string, object: unknown) => unknown;
const quiet = ["error", "warn", "log"] as const;
const logged: string[] = [];
const news: string[] = [];

const host = createStoreHost({ emdashScheduled: () => {} });
const urls = { successUrl: "/checkout/success", cancelUrl: "/checkout" };
const jobs: Array<Promise<unknown>> = [];
const ctx = { waitUntil: (job: Promise<unknown>) => { jobs.push(job); } };
/** One minute of the store's timer; `minute` 1 asks Ship for nothing unless an order waits. */
const minute = (at = 1) => host.scheduled({ scheduledTime: at * 60_000, cron: "* * * * *" }, {}, ctx);

const WEBHOOK_SECRET = ["whsec", "pastedbyowner1"].join("_");
async function notify(type: string, object: unknown, { secret = WEBHOOK_SECRET }: { secret?: string } = {}) {
  const body = JSON.stringify(stripeEvent(type, object));
  const answer = await host.webhook(new Request(`${ORIGIN}/webhooks/payments/stripe`, {
    method: "POST", body, headers: { "stripe-signature": await signStripe(body, secret) },
  }), {}, ctx);
  await Promise.all(jobs.splice(0));
  return answer?.status;
}

vi.setConfig({ testTimeout: 60_000 });
beforeAll(async () => {
  for (const name of quiet) vi.spyOn(console, name).mockImplementation((...parts: unknown[]) => { logged.push(parts.map((part) => (part instanceof Error ? `${part.message}` : String(part))).join(" ")); });
  // A plugin that listens for paid orders, to see what the courier brings.
  const listener = definePlugin({
    id: "demo-listener", version: "1.0.0",
    routes: { "courier/inbox": inboxDoor({
      wants: [{ from: "dinkus-commerce", topic: "order.paid" }], deliver: async ({ items }) => { news.push(...items.map(({ id }) => id)); return items.length; },
    }) as never },
  });
  store = await openStore({ plugins: [createPlugin({ area: "catalog" }), createPlugin({ area: "orders" }), listener] });
  const fakes = await import(/* @vite-ignore */ `${pinned.payments.dir}/tests/helpers/fake-stripe.ts`);
  doubles = fakes;
  stripe = fakes.fakeStripe();
  signStripe = fakes.stripeSignature;
  stripeEvent = fakes.stripeEvent;
  outside.stripe = stripe as never;
  await store.product("mug");
  await store.product("guide", { fulfillment: "digital", price: "900" });
  await store.shipping();
}, 300_000);
afterAll(async () => { await store?.close(); });

describe("setting up", () => {
  test("a store without a payment account opens no checkout and locks nothing", async () => {
    const cartKey = await store.cart("mug");
    const started = await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls });
    expect(started).toEqual({ status: "closed", readiness: { state: "missing", checkoutOpen: false, code: "PAYMENTS_NOT_CONNECTED" } });
    expect((await store.readCart(cartKey)).checkout.attemptId).toBeNull();
    const health = await host.health();
    expect(health.warnings).toEqual(["timer_stale"]);
    expect(health.banners.map(({ level, code }) => [level, code])).toEqual([["error", "PAYMENTS_NOT_CONNECTED"], ["warning", "TIMER_STALE"]]);
  });

  test("both plugins hold the derived proof key, encrypted, and it is written again only when the store's key changes", async () => {
    const [rootKey] = process.env.EMDASH_ENCRYPTION_KEY!.split(",");
    const derive = (key: string) => Buffer.from(hkdfSync("sha256", Buffer.from(key.slice("emdash_enc_v1_".length), "base64url"), "dinkuskit/host-proof", "v1", 32)).toString("hex");
    const both = async () => [await store.secret("commerce", "host_proof_key"), await store.secret("payments", "host_proof_key")];
    const ring = (key: string) => JSON.stringify({ activeKid: "v1", keys: { v1: derive(key) } });
    const sync = () => store.run((runtime: HostRuntime) => syncHostProofKey(runtime));

    // The refused checkout above already set it up; from nothing it takes two writes.
    expect(await both()).toEqual([ring(rootKey!), ring(rootKey!)]);
    for (const plugin of ["commerce", "payments"] as const) await store.options.delete(`plugin:${{ commerce: "r_gshdrqaldna3r7sn", payments: "r_3brsc2on3bu673rn" }[plugin]}:settings:host_proof_key`);
    expect(await sync()).toEqual({ ready: true, kid: "v1", writes: 2 });
    const stored = [await store.raw("commerce", "host_proof_key"), await store.raw("payments", "host_proof_key")];
    expect(stored.every((row) => (row as { $emdash?: string }).$emdash === "plugin-setting")).toBe(true);
    expect(JSON.stringify(stored)).not.toContain(derive(rootKey!));
    expect(await sync()).toEqual({ ready: true, kid: "v1", writes: 0 });
    expect([await store.raw("commerce", "host_proof_key"), await store.raw("payments", "host_proof_key")]).toEqual(stored);

    // A new first key, with the old one kept behind it, as EmDash rotates keys.
    const next = newEncryptionKey();
    process.env.EMDASH_ENCRYPTION_KEY = `${next},${rootKey}`;
    expect(await sync()).toEqual({ ready: true, kid: "v1", writes: 2 });
    expect(await both()).toEqual([ring(next), ring(next)]);
    expect(await sync()).toEqual({ ready: true, kid: "v1", writes: 0 });
    // The old key dropped altogether: what it sealed can't be opened, and is simply made again.
    const last = newEncryptionKey();
    process.env.EMDASH_ENCRYPTION_KEY = last;
    expect(await sync()).toEqual({ ready: true, kid: "v1", writes: 2 });
    expect(await both()).toEqual([ring(last), ring(last)]);
  });

  test("with Stripe keys saved, Commerce is bound to Payments' own account and the store is healthy", async () => {
    await store.savePaymentKeys("save_stripe_key", { stripeKey: doubles.TEST_KEY, webhookSecret: WEBHOOK_SECRET });
    await minute();
    expect(await host.health()).toEqual({ state: "compatible", checkoutOpen: true, code: null, warnings: [], banners: [] });
    const bound = await store.options.get("plugin:r_gshdrqaldna3r7sn:settings:checkoutHost");
    expect(bound).toEqual({ provider: "stripe", mode: "test", merchantAccountId: doubles.ACCOUNT, storeId: expect.stringMatching(/^store_[0-9a-f-]{36}$/) });
  });
});

describe("when the plugins and the store's code don't fit", () => {
  const during = async (route: string, answer: unknown, work: () => Promise<void>) => {
    const real = store.runtime.handlePluginApiRoute;
    store.runtime.handlePluginApiRoute = async function (this: unknown, ...sent: Parameters<typeof real>) {
      return sent[2] === route ? answer : real.apply(store.runtime, sent);
    } as typeof real;
    try { await work(); } finally { store.runtime.handlePluginApiRoute = real; }
  };

  test("another contract, no usable key and another key each close new checkouts, and none stops settling", async () => {
    const cartKey = await store.cart("mug");
    for (const [data, state, code] of [
      [{ contract: 2, ready: true, kid: "v1" }, "incompatible", "COMMERCE_INCOMPATIBLE"], [{ contract: 1, ready: false }, "incompatible", "COMMERCE_INCOMPATIBLE"],
      [{ contract: 1, ready: true, kid: "v9" }, "kid_mismatch", "PROOF_KEY_MISMATCH"],
    ] as const) {
      const open = await host.startCheckout({ cartKey: await store.cart("mug"), checkout: { contact: CONTACT }, ...urls });
      if (open.status !== "redirect") throw new Error(JSON.stringify(open));
      stripe.pay();
      const paid = async () => (await store.orders()).some((order) => order.paidOrder.orderId === open.orderId);
      expect(await paid()).toBe(false);
      await during("checkout/host", { success: true, data }, async () => {
        const readiness = { state, checkoutOpen: false, code };
        expect(await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls })).toEqual({ status: "closed", readiness });
        expect(await host.health()).toMatchObject({ ...readiness, banners: [{ level: "error", code, message: expect.stringContaining("Checkout is closed") }] });
        await minute();
      });
      expect(await paid(), JSON.stringify(data)).toBe(true);
    }
    expect((await store.readCart(cartKey)).checkout.attemptId).toBeNull();
  });

  test("keys that don't belong to the account beside them close checkout, and Commerce never hears of that account", async () => {
    const good = (await store.secret("payments", "provider_keys"))!;
    const bound = () => store.options.get("plugin:r_gshdrqaldna3r7sn:settings:checkoutHost");
    const before = await bound(), cartKey = await store.cart("mug");
    await store.setSecret("payments", "provider_keys", JSON.stringify({ ...JSON.parse(good), accountId: "acct_changedbyhand" }));
    try {
      expect(await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls })).toEqual({ status: "closed", readiness: { state: "missing", checkoutOpen: false, code: "PAYMENTS_KEYS_UNREADABLE" } });
      expect(await bound()).toEqual(before);
      expect((await store.readCart(cartKey)).checkout.attemptId).toBeNull();
    } finally { await store.setSecret("payments", "provider_keys", good); }
    expect((await host.health()).checkoutOpen).toBe(true);
  });

  test("a plugin turned off in another isolate is noticed by this one", async () => {
    await store.turnElsewhere("payments", "inactive");
    expect(await host.health()).toMatchObject({ checkoutOpen: false, code: "PAYMENTS_MISSING" });
    await store.turnElsewhere("payments", "active");
    expect(await host.health()).toMatchObject({ checkoutOpen: true, code: null });
    // Not knowing is not the same as nothing having changed.
    const real = store.runtime.refreshPluginState, cartKey = await store.cart("mug"), pages = stripe.sessions.size;
    store.runtime.refreshPluginState = async () => { throw new Error("no database"); };
    try {
      expect(await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls })).toEqual({ status: "pending", orderId: null, code: "STORE_UNAVAILABLE" });
      expect(await host.settleCheckout({ cartKey })).toEqual({ status: "pending", orderId: null, code: "STORE_UNAVAILABLE" });
      expect(await host.health()).toMatchObject({ checkoutOpen: false, code: "HOST_CHECK_FAILED", banners: [{ level: "error" }] });
      expect(await notify("checkout.session.completed", {})).toBe(503);
    } finally { store.runtime.refreshPluginState = real; }
    expect(stripe.sessions.size).toBe(pages);
  });

  test("the proof key is repaired for payments already taken, even when new checkouts can't open", async () => {
    const open = await host.startCheckout({ cartKey: await store.cart("mug"), checkout: { contact: CONTACT }, ...urls });
    stripe.pay();
    await store.options.delete("plugin:r_gshdrqaldna3r7sn:settings:host_proof_key");
    const real = store.runtime.getPluginRouteMeta;
    store.runtime.getPluginRouteMeta = (plugin: string, path: string) => (path === "checkout/addons/start" ? { public: false } : real.call(store.runtime, plugin, path));
    try {
      expect(await host.health()).toMatchObject({ checkoutOpen: false, code: "COMMERCE_INCOMPATIBLE" });
      await store.options.delete("plugin:r_gshdrqaldna3r7sn:settings:host_proof_key");
      await minute();
    } finally { store.runtime.getPluginRouteMeta = real; }
    expect((await store.orders()).map((order) => order.paidOrder.orderId)).toContain((open as { orderId: string }).orderId);
  });

  test("keys replaced while Payments looks at them aren't taken as looked at", async () => {
    const good = (await store.secret("payments", "provider_keys"))!, bound = () => store.options.get("plugin:r_gshdrqaldna3r7sn:settings:checkoutHost"), before = await bound();
    await store.setSecret("payments", "provider_keys", JSON.stringify({ ...JSON.parse(good), accountId: "acct_notwhatpaymentssaw" }));
    const real = store.runtime.handlePluginApiRoute;
    store.runtime.handlePluginApiRoute = async function (this: unknown, ...sent: Parameters<typeof real>) {
      if (sent[2] === "settlement/verify") await store.setSecret("payments", "provider_keys", good);
      return real.apply(store.runtime, sent);
    } as typeof real;
    try { expect(await host.health()).toMatchObject({ checkoutOpen: false, code: "HOST_CHECK_FAILED" }); } finally { store.runtime.handlePluginApiRoute = real; }
    expect(await bound()).toEqual(before);
    expect((await host.health()).checkoutOpen).toBe(true);
  });

  test("an account that can't take payments yet is not bound, so Commerce locks nothing for it either", async () => {
    const good = (await store.secret("payments", "provider_keys"))!, bound = () => store.options.get("plugin:r_gshdrqaldna3r7sn:settings:checkoutHost"), before = await bound();
    await store.setSecret("payments", "provider_keys", JSON.stringify({ ...JSON.parse(good), mode: "live", ready: false }));
    try { expect(await host.health()).toMatchObject({ checkoutOpen: false, code: "PAYMENTS_ACCOUNT_NOT_READY" }); } finally { await store.setSecret("payments", "provider_keys", good); }
    expect(await bound()).toEqual(before);
  });

  test("a turned-off plugin closes checkout; a stopped timer only warns", async () => {
    const real = store.runtime.getPluginRouteMeta;
    for (const [id, code] of [["r_gshdrqaldna3r7sn", "COMMERCE_MISSING"], ["r_3brsc2on3bu673rn", "PAYMENTS_MISSING"]] as const) {
      store.runtime.getPluginRouteMeta = (plugin: string, path: string) => (plugin === id ? null : real.call(store.runtime, plugin, path));
      try { expect(await host.health()).toMatchObject({ state: "missing", checkoutOpen: false, code }); } finally { store.runtime.getPluginRouteMeta = real; }
    }
    // An older plugin without these doors: EmDash knows no methods for them.
    store.runtime.getPluginRouteMeta = (plugin: string, path: string) => (path.startsWith("settlement/") ? { public: false } : real.call(store.runtime, plugin, path));
    try { expect(await host.health()).toMatchObject({ state: "incompatible", code: "PAYMENTS_INCOMPATIBLE" }); } finally { store.runtime.getPluginRouteMeta = real; }
    await store.options.set("dinkuskit:host:last_run", new Date(Date.now() - 11 * 60_000).toISOString());
    expect(await host.health()).toMatchObject({ state: "compatible", checkoutOpen: true, warnings: ["timer_stale"], banners: [{ level: "warning", code: "TIMER_STALE" }] });
    await minute();
    expect((await host.health()).warnings).toEqual([]);
  });
});

describe("paying with Stripe", () => {
  const start = async (item = "mug") => {
    const cartKey = await store.cart(item);
    const started = await host.startCheckout({ cartKey, checkout: { contact: item === "mug" ? CONTACT : { email: CONTACT.email, billing: CONTACT.billing } }, ...urls });
    if (started.status !== "redirect") throw new Error(JSON.stringify(started));
    return { cartKey, ...started, sessionId: started.url.split("/").at(-1)! };
  };
  const paidOrder = async (orderId: string) => (await store.orders()).filter((order) => order.paidOrder.orderId === orderId);

  test("the shopper goes to one page however often checkout starts, and its signed notice makes one order", async () => {
    const before = stripe.sessions.size;
    const { cartKey, orderId, url, sessionId } = await start();
    expect(url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect((await store.readCart(cartKey)).checkout.redirectUrl).toBe(url);
    expect(await host.startCheckout({ cartKey, ...urls })).toEqual({ status: "redirect", orderId, url });
    expect(stripe.sessions.size).toBe(before + 1);
    expect(await host.settleCheckout({ cartKey })).toEqual({ status: "unpaid", orderId });

    stripe.pay(sessionId);
    const session = stripe.sessions.get(sessionId);
    expect(await notify("checkout.session.completed", session)).toBe(200);
    expect(await notify("checkout.session.completed", session)).toBe(200);
    expect(await paidOrder(orderId)).toHaveLength(1);
    expect(await host.settleCheckout({ cartKey })).toMatchObject({ status: "paid", orderId });
    expect(await host.startCheckout({ cartKey, ...urls })).toMatchObject({ status: "paid", orderId });
    expect((await store.ledger()).filter((row) => row.orderId === orderId).map((row) => [row.operationType, row.ackedAt !== null])).toEqual([["capture", true]]);
  });

  test("a returning shopper's payment is recorded without any notice", async () => {
    const { cartKey, orderId, sessionId } = await start();
    stripe.pay(sessionId);
    expect(await host.settleCheckout({ cartKey })).toMatchObject({ status: "paid", orderId });
    expect(await paidOrder(orderId)).toHaveLength(1);
  });

  test("with the notice lost and the tab closed, the next minute records the payment", async () => {
    const { orderId, sessionId } = await start();
    stripe.pay(sessionId);
    await minute();
    expect(await paidOrder(orderId)).toHaveLength(1);
  });

  test("a notice Payments saved is answered 200 while Commerce is down, and the next minute finishes it", async () => {
    const { orderId, sessionId } = await start();
    stripe.pay(sessionId);
    const real = store.runtime.handlePluginApiRoute;
    store.runtime.handlePluginApiRoute = async function (this: unknown, ...sent: Parameters<typeof real>) {
      return sent[2] === "checkout/financial-event" ? { success: false, error: { code: "ROUTE_ERROR", message: "BUSY: Try again." } } : real.apply(store.runtime, sent);
    } as typeof real;
    try {
      expect(await notify("checkout.session.completed", stripe.sessions.get(sessionId))).toBe(200);
      expect(await paidOrder(orderId)).toHaveLength(0);
      expect((await store.ledger()).filter((row) => row.orderId === orderId).map((row) => row.ackedAt)).toEqual([null]);
    } finally { store.runtime.handlePluginApiRoute = real; }
    await minute();
    expect(await paidOrder(orderId)).toHaveLength(1);
  });

  test("a notice with a wrong signature is 400, and nothing it says is recorded", async () => {
    const { orderId, sessionId } = await start();
    const session = { ...stripe.sessions.get(sessionId), status: "complete", payment_status: "paid" };
    expect(await notify("checkout.session.completed", session, { secret: ["whsec", "someoneelse"].join("_") })).toBe(400);
    expect(await paidOrder(orderId)).toHaveLength(0);
    // Even a rightly signed one only says when to look: Stripe says nobody paid.
    expect(await notify("checkout.session.completed", session)).toBe(200);
    expect(await paidOrder(orderId)).toHaveLength(0);
  });

  test("an event Commerce can't verify is never acknowledged and pays nothing", async () => {
    const { orderId, sessionId } = await start();
    const good = await store.secret("commerce", "host_proof_key");
    stripe.pay(sessionId);
    const real = store.runtime.handlePluginApiRoute;
    // Commerce holds another key while the proof arrives.
    store.runtime.handlePluginApiRoute = async function (this: unknown, ...sent: Parameters<typeof real>) {
      if (sent[2] === "checkout/financial-event") await store.setting("commerce", "host_proof_key", JSON.stringify({ activeKid: "v1", keys: { v1: "42".repeat(32) } }));
      return real.apply(store.runtime, sent);
    } as typeof real;
    try { await notify("checkout.session.completed", stripe.sessions.get(sessionId)); } finally { store.runtime.handlePluginApiRoute = real; }
    expect(await paidOrder(orderId)).toHaveLength(0);
    expect((await store.ledger()).filter((row) => row.orderId === orderId).map((row) => row.ackedAt)).toEqual([null]);
    // The minute puts the right key back first, so the same event is then proven.
    await minute();
    expect(await store.secret("commerce", "host_proof_key")).toBe(good);
    expect(await paidOrder(orderId)).toHaveLength(1);
  });

  test("when Stripe's answer is lost, no second page is opened and the same one is found again", async () => {
    const cartKey = await store.cart("guide"), before = stripe.sessions.size;
    const doubled = stripe as StripeDouble & { after?: (request: { method: string; path: string }) => void };
    doubled.after = ({ method, path }) => { if (method === "POST" && path === "/v1/checkout/sessions") throw new Error("connection lost"); };
    const checkout = { contact: { email: CONTACT.email, billing: CONTACT.billing } };
    const unclear = await host.startCheckout({ cartKey, checkout, ...urls });
    doubled.after = undefined;
    expect(unclear.status).toBe("pending");
    expect(stripe.sessions.size).toBe(before + 1);
    expect((await store.readCart(cartKey)).checkout.state).not.toBe("released-retry");
    const again = await host.startCheckout({ cartKey, checkout, ...urls });
    expect(again.status).toBe("redirect");
    expect(stripe.sessions.size).toBe(before + 1);
  });

  test("when Commerce misses the session, the payment is still settled by its order id and lock version", async () => {
    const cartKey = await store.cart("mug");
    const real = store.runtime.handlePluginApiRoute;
    store.runtime.handlePluginApiRoute = async function (this: unknown, ...sent: Parameters<typeof real>) {
      return sent[2] === "checkout/session" ? { success: false, error: { code: "ROUTE_ERROR", message: "the sandbox went away" } } : real.apply(store.runtime, sent);
    } as typeof real;
    let started;
    try { started = await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls }); } finally { store.runtime.handlePluginApiRoute = real; }
    expect(started).toMatchObject({ status: "pending", code: "SESSION_NOT_ATTACHED" });
    stripe.pay();
    await minute();
    expect(await paidOrder((started as { orderId: string }).orderId)).toHaveLength(1);
    expect(await host.settleCheckout({ cartKey })).toMatchObject({ status: "paid" });
  });

  test("a cart frozen by a start that died goes on to one page", async () => {
    const real = store.runtime.handlePluginApiRoute;
    for (const died of ["settlement/start", "checkout/session"]) {
      const cartKey = await store.cart("mug"), before = stripe.sessions.size;
      store.runtime.handlePluginApiRoute = async function (this: unknown, ...sent: Parameters<typeof real>) {
        if (sent[2] === died) throw new Error("the isolate went away");
        return real.apply(store.runtime, sent);
      } as typeof real;
      try { expect(await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls })).toMatchObject({ status: "pending" }); } finally { store.runtime.handlePluginApiRoute = real; }
      expect(await host.settleCheckout({ cartKey }), died).toMatchObject({ status: "unpaid" });
      expect(await host.startCheckout({ cartKey, ...urls }), died).toMatchObject({ status: "redirect" });
      expect(stripe.sessions.size, died).toBe(before + 1);
    }
  });

  test("an ending Commerce misses is told again by the next minute", async () => {
    const { cartKey, sessionId } = await start();
    stripe.expire(sessionId);
    const real = store.runtime.handlePluginApiRoute;
    store.runtime.handlePluginApiRoute = async function (this: unknown, ...sent: Parameters<typeof real>) {
      return sent[2] === "checkout/session" ? { success: false, error: { code: "ROUTE_ERROR", message: "no database" } } : real.apply(store.runtime, sent);
    } as typeof real;
    try { await minute(); } finally { store.runtime.handlePluginApiRoute = real; }
    expect((await store.readCart(cartKey)).checkout.state).not.toBe("released-retry");
    await minute();
    expect((await store.readCart(cartKey)).checkout.state).toBe("released-retry");
  });

  test("a notice of a page that ran out, sent again after Commerce missed it, still frees the cart", async () => {
    const { cartKey, sessionId } = await start();
    stripe.expire(sessionId);
    const real = store.runtime.handlePluginApiRoute;
    store.runtime.handlePluginApiRoute = async function (this: unknown, ...sent: Parameters<typeof real>) {
      return sent[2] === "checkout/session" ? { success: false, error: { code: "ROUTE_ERROR", message: "no database" } } : real.apply(store.runtime, sent);
    } as typeof real;
    try { expect(await notify("checkout.session.expired", stripe.sessions.get(sessionId))).toBe(503); } finally { store.runtime.handlePluginApiRoute = real; }
    expect((await store.readCart(cartKey)).checkout.state).not.toBe("released-retry");
    expect(await notify("checkout.session.expired", stripe.sessions.get(sessionId))).toBe(200);
    expect((await store.readCart(cartKey)).checkout.state).toBe("released-retry");
  });

  test("a page that ran out frees the cart: by the schedule, by its notice, and by the shopper's next visit", async () => {
    const ends = {
      schedule: async () => { await minute(); },
      notice: async (sessionId: string) => { expect(await notify("checkout.session.expired", stripe.sessions.get(sessionId))).toBe(200); },
      visit: async (_: string, cartKey: string) => { expect(await host.settleCheckout({ cartKey })).toMatchObject({ status: "ended" }); },
    };
    for (const [name, end] of Object.entries(ends)) {
      const { cartKey, orderId, sessionId } = await start();
      stripe.expire(sessionId);
      await end(sessionId, cartKey);
      expect((await store.readCart(cartKey)).checkout.state, name).toBe("released-retry");
      expect(await host.settleCheckout({ cartKey }), name).toEqual({ status: "ended", orderId: null });
      const next = await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls });
      expect(next.status, name).toBe("redirect");
      expect("orderId" in next && next.orderId, name).not.toBe(orderId);
    }
  });

  test("an order with nothing to pay is complete at once, and Stripe is never asked", async () => {
    await store.product("sample", { price: "0", fulfillment: "digital" });
    const cartKey = await store.cart("sample"), asked = stripe.requests.length;
    const started = await host.startCheckout({ cartKey, checkout: { contact: { email: CONTACT.email, billing: CONTACT.billing } }, ...urls });
    expect(started).toMatchObject({ status: "paid", orderId: expect.stringMatching(/^order:/) });
    expect(stripe.requests).toHaveLength(asked);
    expect(await store.ledger().then((rows) => rows.filter((row) => "orderId" in started && row.orderId === started.orderId))).toEqual([]);
  });

  test("a cart that changed since the shopper was shown it buys nothing, not even for $0, until they are shown it again", async () => {
    const price = (id: string, minor: string) => store.product(id, { price: minor, fulfillment: "digital" });
    for (const [id, minor] of [["east-map", "0"], ["west-map", "0"], ["route-guide", "900"]] as const) await price(id, minor);
    type Save = (...items: string[]) => Promise<unknown>;
    const changes: Array<[string, string[], (save: Save) => Promise<unknown>, string[]]> = [
      ["another tab removes the only paid item", ["east-map", "route-guide"], (save) => save("east-map"), ["east-map"]],
      ["another tab swaps one free item for another", ["east-map"], (save) => save("west-map"), ["west-map"]],
      ["the store makes the item free", ["route-guide"], () => price("route-guide", "0"), ["route-guide"]],
    ];
    for (const [name, shown, change, bought] of changes) {
      const cartKey = await store.cart(shown[0]!), read = () => store.readCart(cartKey);
      const save: Save = async (...items) => store.post("commerce", "checkout/guest/cart",
        { version: (await read()).cart.version, lines: items.map((catalogItemId) => ({ catalogItemId, quantity: 1 })) }, { headers: { "x-commerce-guest-capability": cartKey } });
      const pay = (reviewToken: string) => host.startCheckout({ cartKey, checkout: { contact: { email: CONTACT.email, billing: CONTACT.billing }, reviewToken }, ...urls });
      const made = async () => [(await store.orders()).length, stripe.sessions.size];

      await save(...shown);
      const { reviewToken } = await read(), [orders, pages] = await made();
      await change(save);
      expect(await pay(reviewToken), name).toMatchObject({ status: "refused", code: "REVIEWED_CART_MISMATCH" });
      expect((await read()).checkout.attemptId, name).toBeNull();
      expect(await made(), name).toEqual([orders, pages]);

      expect(await pay((await read()).reviewToken), name).toMatchObject({ status: "paid", checkout: { order: { lines: bought.map((catalogItemId) => ({ catalogItemId })) } } });
      expect(await made(), name).toEqual([orders! + 1, pages]);
    }
  });

  test("a cart Commerce refuses comes back with its words for the shopper", async () => {
    const cartKey = await store.cart("mug");
    expect(await host.startCheckout({ cartKey, checkout: { contact: { email: "not an address" } }, ...urls })).toMatchObject({ status: "refused", code: "INVALID_CART" });
    expect(await host.settleCheckout({ cartKey })).toEqual({ status: "ended", orderId: null });
  });
});

describe("Ship", () => {
  test("paid orders reach Ship without the shopper's email, and its label completes the order", async () => {
    // Orders from before Ship was connected wait; an order for a file never does.
    outside.ship.orders.length = 0;
    await minute();
    expect(outside.ship.orders).toHaveLength(0);
    await store.setting("ship", "connection", JSON.stringify({ siteId: "site_demo", storeKey: `dk_store_${"d".repeat(43)}` }));
    await minute();
    const sent = outside.ship.orders as Array<{ orderId: string; version: number; email: null }>;
    expect(sent.length).toBeGreaterThan(0);
    expect(JSON.stringify(sent)).not.toContain(CONTACT.email);
    const [first] = sent;
    outside.ship.labels.push({ eventId: "label.1", orderId: first!.orderId, version: first!.version, carrier: "USPS", tracking: "demo-tracking" } as never);
    // Nothing waits now, so the label is seen at the next fifth minute.
    for (let left = 1; left < 5; left += 1) await minute(left);
    const polls = outside.ship.polls;
    await minute(6);
    expect(outside.ship.polls).toBe(polls);
    await minute(10);
    expect(outside.ship.polls).toBe(polls + 1);
    expect(outside.ship.acked).toEqual(["label.1"]);
    expect((await store.orders()).find((order) => order.paidOrder.orderId === first!.orderId)?.completed).toMatchObject({ carrier: "USPS" });
  });

  test("Ship being down holds up neither payments nor the courier", async () => {
    outside.ship.up = false;
    const cartKey = await store.cart("mug");
    const started = await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls });
    if (started.status !== "redirect") throw new Error(JSON.stringify(started));
    stripe.pay();
    await minute(5);
    expect((await store.orders()).filter((order) => order.paidOrder.orderId === started.orderId)).toHaveLength(1);
    await store.ageOrder(started.orderId);
    expect(news.join()).not.toContain(started.orderId);
    await minute(5);
    expect(news.join()).toContain(started.orderId);
    outside.ship.up = true;
    expect(logged.join("\n")).not.toContain("SENDER_");
    const before = outside.ship.orders.length;
    await minute(6);
    expect(outside.ship.orders.length).toBeGreaterThan(before);
  });
});

describe("agents", () => {
  type Rpc = { status: number; text: string; body: { result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean }; error?: unknown } };
  const NAMES = [
    "dinkus-host-catalog__dinkus_catalog_list", "dinkus-host-catalog__dinkus_catalog_show",
    "dinkus-host-orders__dinkus_orders_list", "dinkus-host-orders__dinkus_orders_show",
  ] as const;
  const CATALOG = "mcp:tools:dinkus-host-catalog", ORDERS = "mcp:tools:dinkus-host-orders";
  const PRIVATE = [CONTACT.email, CONTACT.phone, CONTACT.delivery.name, CONTACT.delivery.line1, CONTACT.delivery.postalCode, "demo-tracking", "acct_", "pi_demo", "cs_test"];
  let admin: Record<string, string>;
  let dispatched: string[];
  const token = async (scopes: string[], extra: Record<string, unknown> = {}, to = store, who = admin) => {
    const made = await to.http("POST", "/_emdash/api/admin/api-tokens", { name: "agent", scopes, ...extra }, { ...who, "x-emdash-request": "1" });
    if (made.status !== 201) throw new Error(made.text);
    return { id: made.body.data.info?.id ?? made.body.data.id, headers: { authorization: `Bearer ${made.body.data.token}` } };
  };
  const rpc = (method: string, params: unknown, headers: Record<string, string>) =>
    store.http("POST", "/_emdash/api/mcp", { jsonrpc: "2.0", id: 1, method, params }, { ...headers, "mcp-protocol-version": "2025-06-18" }) as Promise<Rpc>;
  const callTool = (name: string, input: unknown, headers: Record<string, string>) => rpc("tools/call", { name, arguments: input }, headers);

  beforeAll(async () => {
    admin = await store.signIn("owner@example.test", 50);
    const real = store.runtime.handlePluginApiRoute;
    dispatched = [];
    store.runtime.handlePluginApiRoute = async function (this: unknown, ...sent: Parameters<typeof real>) {
      dispatched.push(`${sent[0]} ${sent[1]} ${sent[2]}`);
      return real.apply(store.runtime, sent);
    } as typeof real;
  });
  /** What reached Commerce since the last look. */
  const reached = () => dispatched.splice(0).filter((line) => line.startsWith("r_gshdrqaldna3r7sn"));

  test("the tools stay off until the owner turns each plugin's on, and then there are exactly four", async () => {
    const { headers } = await token([CATALOG, ORDERS]);
    const ours = async () => (await rpc("tools/list", {}, headers)).body.result!.tools!.map(({ name }) => name).filter((name) => name.includes("dinkus"));
    expect(await ours()).toEqual([]);
    for (const [id, count] of [["dinkus-host-catalog", 2], ["dinkus-host-orders", 4]] as const) {
      const on = await store.http("PUT", `/_emdash/api/admin/plugins/${id}/mcp`, { enabled: true }, { ...admin, "x-emdash-request": "1" });
      expect(on.status, on.text).toBe(200);
      expect(await ours()).toHaveLength(count);
    }
    expect((await ours()).toSorted()).toEqual([...NAMES]);
  });

  test("both catalog tools answer from Commerce's public catalog", async () => {
    const { headers } = await token([CATALOG]);
    const listed = await callTool(NAMES[0], {}, headers);
    const { products, nextCursor } = listed.body.result!.structuredContent as { products: Array<Record<string, unknown>>; nextCursor: null };
    expect(nextCursor).toBeNull();
    expect(products.find(({ id }) => id === "mug")).toEqual({
      id: "mug", name: "Demo mug", sku: "MUG", price: { currency: "USD", minor: "2500" }, onSale: false, availability: expect.any(String), sellable: true,
    });
    const shown = await callTool(NAMES[1], { id: "guide" }, headers);
    expect(shown.body.result!.structuredContent).toMatchObject({ id: "guide", price: { currency: "USD", minor: "900" }, choices: [] });
    expect(reached()).toEqual(["r_gshdrqaldna3r7sn GET catalog/public", "r_gshdrqaldna3r7sn GET catalog/public/item"]);
  });

  test("a catalog grant opens neither orders tool, and an orders grant neither catalog tool", async () => {
    const orderId = (await store.orders())[0]!.paidOrder.orderId;
    const catalog = await token([CATALOG]), orders = await token([ORDERS]);
    reached();
    for (const [name, input, { headers }] of [
      [NAMES[2], {}, catalog], [NAMES[3], { id: orderId }, catalog], [NAMES[0], {}, orders], [NAMES[1], { id: "mug" }, orders],
    ] as const) {
      const denied = await callTool(name, input, headers);
      expect(denied.body.result?.isError, name).toBe(true);
      expect(denied.body.result?.content?.[0]?.text).toContain("INSUFFICIENT_SCOPE");
    }
    expect(dispatched.splice(0)).toEqual([]);
  });

  test("the tools' routes over plain HTTP open to no agent grant", async () => {
    const orders = await token([ORDERS, "content:read", "content:write"]);
    dispatched.length = 0;
    for (const route of ["dinkus-host-orders/list", "dinkus-host-catalog/list"]) {
      expect((await store.http("POST", `/_emdash/api/plugins/${route}`, {}, orders.headers)).status, route).toBe(403);
      expect((await store.http("POST", `/_emdash/api/plugins/${route}`, {})).status, route).toBe(401);
    }
    expect(dispatched).toEqual([]);
  });

  test("orders come with what an operator needs and nothing about the shopper or the payment", async () => {
    const { headers } = await token([ORDERS]);
    const listed = await callTool(NAMES[2], {}, headers);
    const { orders } = listed.body.result!.structuredContent as { orders: Array<Record<string, unknown>> };
    const kept = await store.orders();
    expect(orders.map(({ id }) => id).toSorted()).toEqual(kept.map((order) => order.paidOrder.orderId).toSorted());
    for (const order of orders) expect(Object.keys(order).toSorted()).toEqual(["id", "number", "paidAt", "status", "test", "total"]);
    const done = kept.find((order) => order.completed)!;
    const shown = await callTool(NAMES[3], { id: done.paidOrder.orderId }, headers);
    expect(shown.body.result!.structuredContent).toEqual({
      id: done.paidOrder.orderId, number: done.number, status: "completed", test: true, paidAt: done.paidOrder.paidAt, total: { currency: "USD", minor: "2500" },
      version: done.revision, completedAt: done.completed!.at, lines: [{ itemId: "mug", name: "Demo mug", quantity: 1, unitPrice: { currency: "USD", minor: "2500" } }],
    });
    for (const text of [listed.text, shown.text]) for (const word of PRIVATE) expect(text).not.toContain(word);
    expect(reached()).toEqual(["r_gshdrqaldna3r7sn POST orders", "r_gshdrqaldna3r7sn POST orders"]);
  });

  test("an id the store doesn't have is said to be missing", async () => {
    const { headers } = await token([CATALOG, ORDERS]);
    for (const name of [NAMES[1], NAMES[3]]) {
      const missing = await callTool(name, { id: "order:nobody" }, headers);
      expect(missing.body.result).toMatchObject({ isError: true });
      expect(missing.body.result!.content![0]!.text).toMatch(/^\[NOT_FOUND\]/);
    }
  });

  test("a missing, expired, revoked or other store's token, a session, and a person without the role reach nothing", async () => {
    const revoked = await token([ORDERS]);
    expect((await store.http("DELETE", `/_emdash/api/admin/api-tokens/${revoked.id}`, undefined, { ...admin, "x-emdash-request": "1" })).status).toBeLessThan(300);
    const expired = await token([ORDERS], { expiresAt: new Date(Date.now() - 60_000).toISOString() });
    const elsewhere = await openStore({ mounted: [] });
    let foreign;
    try { foreign = await token([ORDERS, CATALOG], {}, elsewhere, await elsewhere.signIn("owner@example.test", 50)); } finally { await elsewhere.close({ sandbox: false }); }
    dispatched.length = 0;
    for (const [name, headers] of Object.entries({ missing: {}, session: { ...admin, "x-emdash-request": "1" }, revoked: revoked.headers, expired: expired.headers, foreign: foreign.headers })) {
      for (const tool of NAMES) expect((await callTool(tool, {}, headers as Record<string, string>)).status, `${name} ${tool}`).toBe(401);
    }
    // The token outlives the role: someone made an Author keeps an Editor's grant and still reads nothing.
    const owner = await store.users.getUserByEmail("owner@example.test");
    const demoted = await token([ORDERS, CATALOG]);
    await store.users.updateUser(owner!.id, { role: 30 });
    try {
      for (const tool of NAMES) expect((await callTool(tool, tool.endsWith("show") ? { id: "mug" } : {}, demoted.headers)).body.result, tool).toMatchObject({ isError: true });
    } finally { await store.users.updateUser(owner!.id, { role: 50 }); }
    expect(dispatched).toEqual([]);
  });

  test("no tool takes a write, a route or a field of its own", async () => {
    const { headers } = await token(["mcp:tools"]);
    const before = JSON.stringify(await store.orders());
    for (const input of [{ action: "complete", orderId: "x", version: 1 }, { op: "create" }, { route: "settlement/reverse" }]) {
      for (const tool of NAMES) expect((await callTool(tool, input, headers)).body.result?.isError ?? true, tool).toBe(true);
    }
    expect(dispatched).toEqual([]);
    expect(JSON.stringify(await store.orders())).toBe(before);
  });
});

test("the store asked nobody but its providers and Ship, and logged nothing private", async () => {
  expect(outside.elsewhere).toEqual([]);
  expect(stripe.elsewhere).toEqual([]);
  const everything = logged.join("\n");
  const ring = JSON.parse((await store.secret("commerce", "host_proof_key"))!) as { keys: { v1: string } };
  for (const secret of [CONTACT.email, CONTACT.phone, CONTACT.delivery.line1, CONTACT.delivery.name, ring.keys.v1, process.env.EMDASH_ENCRYPTION_KEY!, doubles.TEST_KEY, WEBHOOK_SECRET]) {
    expect(everything).not.toContain(secret);
  }
  // Commerce itself reaches nobody. Ship's own plugin alone speaks to the company's host.
  expect(pinned.commerce.code).not.toMatch(new RegExp(`${HOME.replace(".", "\\.")}\\b`, "i"));
});
