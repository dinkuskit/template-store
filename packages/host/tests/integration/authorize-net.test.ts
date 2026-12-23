import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createStoreHost } from "../../src/index.ts";
import { CONTACT, openStore, ORIGIN, outside, pinned } from "./store.mjs";

/* A store with Authorize.net and without Ship: the same real parts as store.test.ts, in a process of its own. */

type Notice = Record<string, unknown>;
interface Doubles {
  LOGIN: string; TRANSACTION_KEY: string; SIGNATURE_KEY: string;
  fakeAnet(): { tokens: unknown[]; pay(): Notice };
  anetNotice(event: string, tx: Notice): unknown;
  anetSignature(payload: string): Promise<string>;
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
  await store.savePaymentKeys("save_authorize_net", {
    mode: "test", merchantId: "", apiLoginId: doubles.LOGIN, transactionKey: doubles.TRANSACTION_KEY, signatureKey: doubles.SIGNATURE_KEY,
  });
}, 300_000);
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
