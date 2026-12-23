import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createStoreHost } from "../../src/index.ts";
import { CONTACT, openStore, ORIGIN, outside, pinned } from "./store.mjs";

/* A store with Authorize.net and without Ship: the same real parts as store.test.ts, in a process of its own. */

type Notice = Record<string, unknown>;
interface Doubles {
  LOGIN: string; TRANSACTION_KEY: string; SIGNATURE_KEY: string; OTHER_SIGNATURE_KEY: string;
  fakeAnet(): { tokens: unknown[]; transactions: Notice[]; requests: Array<{ name: string; body: { transId?: string } }>; pay(): Notice };
  anetNotice(event: string, tx: Notice): unknown;
  anetSignature(payload: string, key?: string): Promise<string>;
}
let store: Awaited<ReturnType<typeof openStore>>, doubles: Doubles, anet: ReturnType<Doubles["fakeAnet"]>;
const host = createStoreHost({ emdashScheduled: () => {} });
const urls = { successUrl: "/checkout/success", cancelUrl: "/checkout" };
const ctx = { waitUntil: () => {} };

vi.setConfig({ testTimeout: 60_000 });
beforeAll(async () => {
  for (const name of ["error", "warn", "log"] as const) vi.spyOn(console, name).mockImplementation(() => {});
  store = await openStore({ mounted: ["commerce", "payments"] });
  doubles = await import(/* @vite-ignore */ `${pinned.payments.dir}/tests/helpers/fake-anet.ts`);
  anet = doubles.fakeAnet();
  outside.anet = anet as never;
  await store.product("mug");
  await store.shipping();
  await connect(doubles.LOGIN, doubles.SIGNATURE_KEY);
}, 300_000);
const connect = (apiLoginId: string, signatureKey: string) =>
  store.savePaymentKeys("save_authorize_net", { mode: "test", merchantId: "", apiLoginId, transactionKey: doubles.TRANSACTION_KEY, signatureKey });
afterAll(async () => { await store?.close(); });

async function start() {
  const cartKey = await store.cart("mug");
  const started = await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, ...urls });
  if (started.status !== "form") throw new Error(JSON.stringify(started));
  return { cartKey, started };
}

test("the store's pay page gets the same form on every visit, and the schedule finds the payment", async () => {
  const { cartKey, started } = await start();
  expect(started).toEqual({
    status: "form", orderId: expect.stringMatching(/^order:/), payPage: `${ORIGIN}/checkout/pay`,
    hostedUrl: "https://test.authorize.net/payment/payment", formToken: expect.any(String),
  });
  expect(await host.startCheckout({ cartKey, ...urls })).toEqual(started);
  expect(anet.tokens).toHaveLength(1);
  // Commerce sends the shopper to the store's own page, which posts the form.
  expect((await store.readCart(cartKey)).checkout.redirectUrl).toBe(`${ORIGIN}/checkout/pay`);
  anet.pay();
  await host.scheduled({ scheduledTime: 60_000 }, {}, ctx);
  // Recorded by the schedule alone: nobody came back.
  expect((await store.orders()).map((order) => order.paidOrder.orderId)).toEqual([started.orderId]);
  expect(await host.settleCheckout({ cartKey })).toMatchObject({ status: "paid", orderId: started.orderId });
  // Without Ship the minute is the same, less Ship.
  expect((await host.health()).state).toBe("compatible");
});

test("a signed notice at Authorize.net's own address records the payment; at Stripe's it is refused", async () => {
  const { cartKey } = await start();
  const body = JSON.stringify(doubles.anetNotice("authcapture.created", anet.pay()));
  const send = async (path: string, signature: string) => (await host.webhook(new Request(`${ORIGIN}${path}`, { method: "POST", body, headers: { "x-anet-signature": signature } })))?.status;
  const signature = await doubles.anetSignature(body);
  expect(await send("/webhooks/payments/stripe", signature)).toBe(400);
  expect(await send("/webhooks/payments/authorize-net", signature.replace(/.$/, (last) => (last === "0" ? "1" : "0")))).toBe(400);
  expect(await store.orders()).toHaveLength(1);
  expect(await send("/webhooks/payments/authorize-net", signature)).toBe(200);
  expect(await store.orders()).toHaveLength(2);
  expect(await host.settleCheckout({ cartKey })).toMatchObject({ status: "paid" });
});

test("another Authorize.net account neither takes up nor settles this one's checkout, even when it sees the payment", async () => {
  const { cartKey, started } = await start();
  const attemptId = started.orderId.slice("order:".length), attempt = () => store.rows("attempts", "payments").get(attemptId) as Promise<Notice>;
  await store.savePaymentKeys("disconnect_authorize_net_anyway", {});
  await connect("demo-other", doubles.OTHER_SIGNATURE_KEY);
  expect(await host.health()).toMatchObject({ checkoutOpen: true });
  expect(await store.options.get("plugin:r_gshdrqaldna3r7sn:settings:checkoutHost")).toMatchObject({ merchantAccountId: "100002" });
  const before = await attempt(), orders = (await store.orders()).length, asked = anet.requests.length;
  const refused = { status: "pending", orderId: started.orderId, code: "ACCOUNT_MISMATCH" };
  expect(await host.startCheckout({ cartKey, ...urls })).toEqual(refused);
  expect(await host.settleCheckout({ cartKey })).toEqual(refused);
  expect(anet.requests).toHaveLength(asked);

  // The stand-in shows every account the same transactions, so the new one's lookup does show this payment.
  const paid = anet.pay(), body = JSON.stringify(doubles.anetNotice("authcapture.created", paid)), signature = await doubles.anetSignature(body, doubles.OTHER_SIGNATURE_KEY);
  const send = async () => (await host.webhook(new Request(`${ORIGIN}/webhooks/payments/authorize-net`, { method: "POST", body, headers: { "x-anet-signature": signature } })))?.status;
  expect([await send(), await send()]).toEqual([503, 503]);
  expect(anet.requests.slice(asked).map(({ name }) => name)).toEqual(["getTransactionDetailsRequest", "getTransactionDetailsRequest"]);
  expect(await attempt()).toEqual(before);
  /** Two minutes with the old account's checkout due. */
  const minutes = async () => {
    await store.rows("attempts", "payments").put(attemptId, { ...await attempt(), dueAt: new Date(Date.now() - 60_000).toISOString() });
    const from = anet.requests.length;
    await host.scheduled({ scheduledTime: 60_000 }, {}, ctx);
    await host.scheduled({ scheduledTime: 60_000 }, {}, ctx);
    return anet.requests.slice(from);
  };
  // As it is at Authorize.net, where an account's lists never show another account's payment: nobody asks about it.
  const all = anet.transactions.splice(0);
  const asDue = await minutes();
  expect(asDue.map(({ name }) => name)).toContain("getUnsettledTransactionListRequest");
  expect(asDue.filter(({ name }) => name === "getTransactionDetailsRequest")).toEqual([]);
  // Even if a list did show it, Payments reads it once, sees whose checkout it names and records nothing.
  anet.transactions.push(...all);
  expect((await minutes()).filter(({ body: { transId } }) => transId === paid.transId)).toHaveLength(1);
  expect(await attempt()).toMatchObject({ status: "open", paymentId: null, attempts: Number(before.attempts) + 2 });
  expect((await store.ledger()).filter(({ orderId }) => orderId === started.orderId)).toEqual([]);
  expect(await store.orders()).toHaveLength(orders);

  await store.savePaymentKeys("disconnect_authorize_net_anyway", {});
  await connect(doubles.LOGIN, doubles.SIGNATURE_KEY);
  expect(await host.settleCheckout({ cartKey })).toMatchObject({ status: "paid", orderId: started.orderId });
  expect(await store.orders()).toHaveLength(orders + 1);
});
