import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createStoreHost } from "../../src/index.ts";
import { CONTACT, openStore, outside, pinned } from "./store.mjs";

/*
 * Proof/demo storefronts promise "No live purchases" and pass `requiredMode: "test"` into `host.startCheckout`.
 * This exercises the real EmDash 1.8.0 + SQLite + workerd + Commerce + Payments stack to prove that switching
 * payment keys from test to live between admission and execution — or resuming a pre-existing live lock — never
 * issues a single live provider request, while an unchanged test account still completes checkout normally.
 */

type Row = Record<string, unknown>;
interface Stripe {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  sessions: Map<string, Row>;
}
interface Sent { account: string; call: string }

let store: Awaited<ReturnType<typeof openStore>>, stripe: Stripe, TEST_KEY: string, LIVE_KEY: string;
const host = createStoreHost({ emdashScheduled: () => {} });
const urls = { successUrl: "/checkout/success", cancelUrl: "/cart" };
const sent: Sent[] = [];

async function disconnectStripe() {
  const warned = JSON.stringify(await store.savePaymentKeys("disconnect_stripe", {}));
  if (/aren't finished/.test(warned)) await store.savePaymentKeys("disconnect_stripe_anyway", {});
}

vi.setConfig({ testTimeout: 60_000 });
beforeAll(async () => {
  for (const level of ["error", "warn", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  store = await openStore({ mounted: ["commerce", "payments"] });
  const doubles = await import(/* @vite-ignore */ `${pinned.payments.dir}/tests/helpers/fake-stripe.ts`) as {
    fakeStripe(): Stripe; TEST_KEY: string; LIVE_KEY: string;
  };
  stripe = doubles.fakeStripe();
  TEST_KEY = doubles.TEST_KEY;
  LIVE_KEY = doubles.LIVE_KEY;
  const names = new Map([[TEST_KEY, "test"], [LIVE_KEY, "live"]]);
  outside.stripe = {
    async fetch(input: string | URL | Request, init?: RequestInit) {
      const request = new Request(input, init);
      const key = String(request.headers.get("authorization") ?? "").replace(/^Bearer\s+/, "");
      sent.push({ account: names.get(key) ?? "unknown", call: `${request.method} ${new URL(request.url).pathname}` });
      return stripe.fetch(request, init);
    },
  } as never;
  await store.product("mug");
  await store.shipping();
}, 300_000);
afterAll(async () => { await store?.close(); });

test("a test-only storefront opens test checkouts, and refuses live keys swapped in after admission with zero live provider I/O", async () => {
  // 1. Control: test keys active — admission passes and checkout opens on the test account.
  await store.savePaymentKeys("save_stripe_key", { stripeKey: TEST_KEY });
  expect((await host.health()).checkoutOpen).toBe(true);
  sent.length = 0;

  const testCart = await store.cart("mug");
  const ok = await host.startCheckout({ cartKey: testCart, checkout: { contact: CONTACT }, ...urls, requiredMode: "test" });
  expect(ok.status).toBe("redirect");
  expect(sent.filter((c) => c.account === "test" && c.call === "POST /v1/checkout/sessions")).toHaveLength(1);
  expect(sent.filter((c) => c.account === "live")).toEqual([]);

  // 2. Interleaving: test admission already passed, then the owner disconnects test and saves LIVE keys before startCheckout runs.
  const racedCart = await store.cart("mug");
  await disconnectStripe();
  await store.savePaymentKeys("save_stripe_key", { stripeKey: LIVE_KEY });
  sent.length = 0;

  const blocked = await host.startCheckout({ cartKey: racedCart, checkout: { contact: CONTACT }, ...urls, requiredMode: "test" });
  expect(blocked).toEqual({
    status: "closed",
    readiness: { state: "incompatible", checkoutOpen: false, code: "LIVE_PAYMENTS_DISALLOWED" },
  });
  expect(sent.filter((c) => c.account === "live")).toEqual([]);

  // 3. Final lock boundary: even when a cart was already locked under live mode (via a non-test-restricted call),
  // resuming it with requiredMode="test" refuses before settlement/start with zero new live provider I/O.
  const liveCart = await store.cart("mug");
  const liveOpened = await host.startCheckout({ cartKey: liveCart, checkout: { contact: CONTACT }, ...urls });
  expect(liveOpened.status).toBe("redirect");
  sent.length = 0;

  const blockedResume = await host.startCheckout({ cartKey: liveCart, ...urls, requiredMode: "test" });
  expect(blockedResume).toEqual({
    status: "closed",
    readiness: { state: "incompatible", checkoutOpen: false, code: "LIVE_PAYMENTS_DISALLOWED" },
  });
  expect(sent.filter((c) => c.account === "live")).toEqual([]);

  // 4. Authoritative lock boundary even after switching back to test keys: the cart's persisted lock is still `live`,
  // so ensureHostReady passes in test mode, then startCheckout refuses the live lock before settlement/start with zero provider I/O.
  await disconnectStripe();
  await store.savePaymentKeys("save_stripe_key", { stripeKey: TEST_KEY });
  sent.length = 0;

  const blockedStaleLiveLock = await host.startCheckout({ cartKey: liveCart, ...urls, requiredMode: "test" });
  expect(blockedStaleLiveLock).toEqual({
    status: "closed",
    readiness: { state: "incompatible", checkoutOpen: false, code: "LIVE_PAYMENTS_DISALLOWED" },
  });
  expect(sent).toEqual([]);

  // 5. A fresh cart under the restored test account still opens a test checkout cleanly.
  const freshTestCart = await store.cart("mug");
  const okAgain = await host.startCheckout({ cartKey: freshTestCart, checkout: { contact: CONTACT }, ...urls, requiredMode: "test" });
  expect(okAgain.status).toBe("redirect");
  expect(sent.filter((c) => c.account === "test" && c.call === "POST /v1/checkout/sessions")).toHaveLength(1);
  expect(sent.filter((c) => c.account === "live")).toEqual([]);
  expect(outside.elsewhere).toEqual([]);
});
