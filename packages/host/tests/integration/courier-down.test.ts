import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createStoreHost } from "../../src/index.ts";
import { CONTACT, openStore, outside, pinned } from "./store.mjs";

/* The store's minute while the courier always fails: the same real parts as store.test.ts, in a process of its own. */
const courier = vi.hoisted(() => ({ runs: 0 }));
vi.mock("@dinkuskit/courier/store", () => ({
  courierScheduled: () => { courier.runs += 1; throw new Error("the courier is broken"); },
}));

type Stripe = { pay(sessionId?: string): string; sessions: Map<string, unknown> };
let store: Awaited<ReturnType<typeof openStore>>, stripe: Stripe;
const said: string[] = [];
const host = createStoreHost({ emdashScheduled: () => { throw new Error("EmDash's schedule is broken too"); } });

vi.setConfig({ testTimeout: 60_000 });
beforeAll(async () => {
  for (const level of ["error", "warn", "log"] as const) vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => { said.push(parts.join(" ")); });
  store = await openStore({ mounted: ["commerce", "payments"] });
  const doubles = await import(/* @vite-ignore */ `${pinned.payments.dir}/tests/helpers/fake-stripe.ts`) as { fakeStripe(): Stripe; TEST_KEY: string };
  stripe = doubles.fakeStripe();
  outside.stripe = stripe as never;
  await store.product("mug");
  await store.shipping();
  await store.savePaymentKeys("save_stripe_key", { stripeKey: doubles.TEST_KEY });
}, 300_000);
afterAll(async () => { await store?.close(); });

test("a paid checkout whose shopper closed the tab, with its notice lost, becomes an order all the same", async () => {
  const cartKey = await store.cart("mug");
  const started = await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, successUrl: "/checkout/success", cancelUrl: "/cart" });
  expect(started.status).toBe("redirect");
  stripe.pay();
  expect(await store.orders()).toEqual([]);

  await host.scheduled({ scheduledTime: 60_000 }, {}, { waitUntil: () => {} });
  expect((await store.orders()).map(({ paidOrder }) => paidOrder.orderId)).toEqual([(started as { orderId: string }).orderId]);
  expect(courier.runs).toBe(1);
  expect(said).toEqual(expect.arrayContaining(["[dinkus-host] the courier failed; the next minute tries again", "[dinkus-host] EmDash's own schedule failed"]));
  await host.scheduled({ scheduledTime: 120_000 }, {}, { waitUntil: () => {} });
  expect(await store.orders()).toHaveLength(1);
  expect(outside.elsewhere).toEqual([]);
});
