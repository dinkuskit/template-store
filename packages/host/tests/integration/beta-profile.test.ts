import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { HostRuntime } from "../../src/call.ts";
import { createStoreHost } from "../../src/index.ts";
import { syncHostProofKey } from "../../src/proof-key.ts";
import { CONTACT, IDS, openStore, outside, pinned } from "./store.mjs";

/*
 * A store built with DINKUS_COMMERCE_PROFILE=beta: Commerce, Payments and Ship installed from their `-beta` Registry
 * listings, so under their beta ids, with the same real parts as store.test.ts, in a process of its own. Before the host
 * knew the beta ids, this store's checkout stayed closed with COMMERCE_MISSING.
 */
const BETA = { commerce: "r_fjzjvld3ssb4j63o", payments: "r_sffx6l4z6mpqliki", ship: "r_nhb4yqdnowdmkxyu" };
const STABLE = { commerce: "r_gshdrqaldna3r7sn", payments: "r_3brsc2on3bu673rn", ship: "r_ehdlg5cxkb3ffqvr" };
vi.hoisted(() => { vi.stubEnv("DINKUS_COMMERCE_PROFILE", "beta"); });
const courier = vi.hoisted(() => ({ senders: [] as unknown[] }));
vi.mock("@dinkuskit/courier/store", () => ({
  courierScheduled: ({ senders }: { senders: unknown }) => async () => { courier.senders.push(senders); },
}));

type Stripe = { pay(sessionId?: string): string; sessions: Map<string, unknown> };
let store: Awaited<ReturnType<typeof openStore>>, stripe: Stripe, account: string;
const host = createStoreHost({ emdashScheduled: () => {} });
const minute = (at: number) => host.scheduled({ scheduledTime: at * 60_000 }, {}, { waitUntil: () => {} });

vi.setConfig({ testTimeout: 60_000 });
beforeAll(async () => {
  for (const level of ["error", "warn", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  expect({ ...IDS }).toEqual(BETA);
  store = await openStore({ mounted: ["commerce", "payments", "ship"] });
  const doubles = await import(/* @vite-ignore */ `${pinned.payments.dir}/tests/helpers/fake-stripe.ts`) as { fakeStripe(): Stripe; TEST_KEY: string; ACCOUNT: string };
  stripe = doubles.fakeStripe();
  account = doubles.ACCOUNT;
  outside.stripe = stripe as never;
  await store.product("mug");
  await store.shipping();
  await store.savePaymentKeys("save_stripe_key", { stripeKey: doubles.TEST_KEY });
}, 300_000);
afterAll(async () => {
  await store?.close();
  vi.unstubAllEnvs();
});

test("the plugins run under the beta ids and nothing runs under the stable ones", async () => {
  const states = await store.runtime.db.selectFrom("_plugin_state").select("plugin_id").execute();
  const ids = states.map(({ plugin_id: id }: { plugin_id: string }) => id);
  expect(ids).toEqual(expect.arrayContaining(Object.values(BETA)));
  for (const id of Object.values(STABLE)) expect(ids).not.toContain(id);
});

test("the proof key goes into the beta Commerce and Payments", async () => {
  for (const plugin of ["commerce", "payments"] as const) await store.options.delete(`plugin:${BETA[plugin]}:settings:host_proof_key`);
  expect(await store.run((runtime: HostRuntime) => syncHostProofKey(runtime))).toEqual({ ready: true, kid: "v1", writes: 2 });
  const [commerce, payments] = [await store.secret("commerce", "host_proof_key"), await store.secret("payments", "host_proof_key")];
  expect(commerce).toEqual(payments);
  expect(JSON.parse(commerce!)).toMatchObject({ activeKid: "v1" });
  for (const id of [STABLE.commerce, STABLE.payments]) expect(await store.options.get(`plugin:${id}:settings:host_proof_key`)).toBeNull();
});

test("checkout opens, takes a payment and becomes an order, with the courier told of the beta Commerce", async () => {
  await minute(1);
  expect(await host.health()).toMatchObject({ state: "compatible", checkoutOpen: true, code: null });
  expect(await store.options.get(`plugin:${BETA.commerce}:settings:checkoutHost`)).toMatchObject({ provider: "stripe", mode: "test", merchantAccountId: account });
  expect(await store.options.get(`plugin:${STABLE.commerce}:settings:checkoutHost`)).toBeNull();

  const cartKey = await store.cart("mug");
  const started = await host.startCheckout({ cartKey, checkout: { contact: CONTACT }, successUrl: "/checkout/success", cancelUrl: "/cart" });
  expect(started.status).toBe("redirect");
  stripe.pay();
  await minute(2);
  expect((await store.orders()).map(({ paidOrder }) => paidOrder.orderId)).toEqual([(started as { orderId: string }).orderId]);
  expect(courier.senders.length).toBeGreaterThan(0);
  for (const senders of courier.senders) expect(senders).toEqual({ "dinkus-commerce": BETA.commerce });
  expect(outside.elsewhere).toEqual([]);
});
