// A one-use code whose checkout never gets a payment page (template-store#282), in the store of the add-ons proofs
// (helpers/addons-store.mjs): the real Commerce, Payments and @dinkuskit/host decide what became of each checkout, and
// the next shopper's Pay shows whether the code is free. DINKUS_PAIRED_COUPONS_DIR runs it with Coupons' own build.
import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";

import { ABROAD, CODE, couponsPlugin, ONE_USE, openStore } from "./helpers/addons-store.mjs";

let store;
let shoppers = [];
before(async () => { store = await openStore({ mounts: [couponsPlugin] }); });
after(() => store?.close());
// The code is free again for the next test, whatever this one left behind.
afterEach(async () => {
  store.stripe.before = undefined;
  for (const ctx of shoppers) await store.release(ctx);
  shoppers = [];
});

const STRIPE = /^https:\/\/checkout\.stripe\.com\//u;
const NOT_PAID = "/checkout?cart_error=NOT_PAID";
const answerSessions = (status, error) => {
  store.stripe.before = ({ method, path }) => method === "POST" && path === "/v1/checkout/sessions" ? store.stripe.fail(status, error) : undefined;
};
/** The one answer of Stripe's that proves it made no page. Any other failure leaves that unknown. */
const refuseSessions = () => answerSessions(400, { type: "invalid_request_error", code: "amount_too_small" });

const shopper = async () => {
  const ctx = await store.shopper();
  shoppers.push(ctx);
  return ctx;
};
/** Pay with the one-use code: where the shopper goes, or why the code or the checkout was refused. */
const pay = async (ctx, options) => {
  const { coupons, started } = await store.pay(ctx, [ONE_USE], options);
  return started ? started.location ?? started.error.code : coupons.box.results.find(({ ok }) => !ok)?.reason;
};
/** Another shopper pays with the code, and gives it back. */
const nextShopperPays = async () => {
  store.stripe.before = undefined;
  const next = await shopper();
  assert.match(await pay(next), STRIPE, "the code is free");
  await store.release(next);
};
const nextShopperIsRefused = async () => assert.equal(await pay(await shopper()), "used_up", "the code is held");

test("an address Commerce refuses, before there is an attempt, leaves the code to the next shopper", async () => {
  const ctx = await shopper();
  assert.equal(await pay(ctx, { contact: ABROAD }), "INVALID_CART");
  assert.equal(await store.holds(), 0);
  await nextShopperPays();
  assert.match(await pay(ctx), STRIPE, "with the address put right, the first shopper gets the discount after all");
});

test("a payment page that was certainly never made leaves the code to the next shopper", async () => {
  refuseSessions();
  assert.equal(await pay(await shopper()), NOT_PAID);
  assert.equal(await store.holds(), 0);
  await nextShopperPays();
});

test("an unknown outcome keeps the code, until Payments knows that no page was made", async () => {
  const ctx = await shopper();
  answerSessions(503, { type: "api_error" });
  assert.equal(await pay(ctx), "/checkout/success");
  assert.equal((await store.comeBack(ctx)).kind, "confirming");
  assert.equal(await store.holds(), 1);
  await nextShopperIsRefused();

  refuseSessions();
  assert.deepEqual(await store.comeBack(ctx), { kind: "not-paid", redirect: NOT_PAID });
  assert.equal(await store.holds(), 0);
  await nextShopperPays();
});

test("a cart that changes while Pay is under way starts nothing, and leaves the code to the next shopper", async () => {
  const ctx = await shopper(), { reviewToken } = await store.look(ctx), pages = store.stripe.sessions.size;
  assert.equal((await store.setQuantity(ctx, "mug", 3)).ok, true);
  // Commerce is asked with the cart the shopper was shown (template-store#287).
  assert.equal(await pay(ctx, { reviewToken }), "REVIEWED_CART_MISMATCH");
  assert.equal(await store.holds(), 0);
  assert.equal(store.stripe.sessions.size, pages);
  await nextShopperPays();
  assert.match(await pay(ctx), STRIPE, "after another look, the first shopper goes on");
});

test("an open payment keeps the code, whatever else is tried with its cart", async () => {
  const ctx = await shopper();
  assert.match(await pay(ctx), STRIPE);
  // The same cart in another tab: a form from before, a changed quantity, and coming back without having paid.
  assert.equal(await pay(ctx, { reviewToken: `review:${"0".repeat(64)}:2` }), "used_up");
  assert.equal((await store.setQuantity(ctx, "mug", 3)).error.code, "CHECKOUT_FROZEN");
  assert.equal((await store.comeBack(ctx)).kind, "unpaid");
  assert.equal(await store.holds(), 1);
  await nextShopperIsRefused();
});

test("another cart's refusal never touches the code this cart holds", async () => {
  assert.match(await pay(await shopper()), STRIPE);
  const { started } = await store.pay(await shopper(), [], { contact: ABROAD });
  assert.equal(started.ok, false);
  assert.equal(await store.holds(), 1);
  await nextShopperIsRefused();
});

/** The first Pay of a cart comes to nothing. Right before its release runs, a second one goes all the way to Stripe. */
const overtake = async (codes, first) => {
  const ctx = await shopper();
  let second;
  store.forget();
  store.before.set("release", async () => { second = await store.pay(ctx, codes); });
  const { started } = await first(ctx, codes);
  return { ctx, first: started?.error.code ?? null, second: second.started?.location ?? second.coupons.box.results[0].reason, holds: await store.holds(), ran: store.addonRan() };
};
const refusedAddress = (ctx, codes) => store.pay(ctx, codes, { contact: ABROAD });
/** Coupons holds the use, and its answer never reaches the store. */
const lostAnswer = (ctx, codes) => {
  store.before.set("hold", async () => () => { throw new Error("the sandbox went away"); });
  return store.pay(ctx, codes);
};

for (const [name, first, code] of [["whose address Commerce refused", refusedAddress, "INVALID_CART"], ["sent as the very same form, whose answer from Coupons got lost", lostAnswer, null]]) {
  test(`an open payment keeps its hold when an overlapping Pay for its cart comes to nothing: one ${name}`, async () => {
    const many = await overtake([CODE], first);
    assert.deepEqual([many.first, STRIPE.test(many.second), many.holds], [code, true, 1]);
    assert.deepEqual(many.ran, ["coupons hold", "coupons hold", "coupons release"], "the release runs last");
    console.log("overlapping Pay proof", JSON.stringify({ first: name, ran: many.ran, second: "at Stripe", holds: many.holds }));
    await store.release(many.ctx);

    // A code's last use is never promised twice: the second Pay is told so, and works as soon as the first has let go.
    const last = await overtake([ONE_USE], first);
    assert.deepEqual([last.first, last.second, last.holds], [code, "used_up", 0]);
    assert.match(await pay(last.ctx), STRIPE);
    await nextShopperIsRefused();
  });
}

test("a use Coupons held goes back when its answer never reaches the store", async () => {
  assert.equal((await lostAnswer(await shopper(), [ONE_USE])).started, null);
  assert.equal(await store.holds(), 0);
  await nextShopperPays();
});

test("the same form sent twice at once opens one payment page", async () => {
  const ctx = await shopper(), pages = store.stripe.sessions.size;
  const sent = await Promise.all([store.pay(ctx, [CODE]), store.pay(ctx, [CODE])]);
  try {
    const page = store.stripe.session().url;
    assert.match(page, STRIPE);
    assert.ok(sent.some(({ started }) => started.location === page), "one Pay goes straight to Stripe");
    for (const { started } of sent) {
      // The other Pay can finish while Stripe is still opening the page. Follow Continue to payment from the return page.
      if (started.location === "/checkout/success") {
        assert.equal((await store.comeBack(ctx)).kind, "unpaid");
        assert.equal((await store.continuePayment(ctx)).location, page);
      } else assert.equal(started.location, page);
    }
    assert.equal(store.stripe.sessions.size, pages + 1);
  } finally {
    // The browser remembers only one of these two holds.
    for (const { coupons } of sent) await store.giveBackAs(coupons.held);
  }

  // A code's last use is the first one's. The next form this shopper sends finds that payment open.
  const last = await shopper();
  let first;
  store.before.set("hold", async () => { first = await pay(last); });
  assert.equal(await pay(last), "used_up");
  assert.match(first, STRIPE);
  assert.equal((await store.look(last)).continuePayment, true);
});

test("a shopper whose payment page ran out while they were away can use their code again", async () => {
  const ctx = await shopper();
  assert.match(await pay(ctx), STRIPE);
  store.stripe.expire();
  // The timer frees the cart in Commerce. Nothing tells it which hold that was, so the code waits for them or for the hour.
  await store.minute();
  assert.equal((await store.look(ctx)).paymentHeld, false);
  await nextShopperIsRefused();
  assert.match(await pay(ctx), STRIPE);
  assert.equal(await store.holds(), 1);
});

test("a hold from the store's version before this keeps its code for its hour, whoever asks", async () => {
  const ctx = await shopper();
  assert.match((await store.payAsBefore(ctx, [ONE_USE])).location, STRIPE);
  await nextShopperIsRefused();
  store.stripe.expire();
  assert.equal((await store.comeBack(ctx)).kind, "not-paid");
  assert.equal(await store.holds(), 1, "nothing names it, so nothing gives it back early");
  assert.equal(await pay(ctx), "used_up");
  await store.lapse();
  assert.match(await pay(ctx), STRIPE);
});

test("a payment page that ran out gives the code back, and a payment that still comes in keeps its discount", async () => {
  const ctx = await shopper();
  assert.match(await pay(ctx), STRIPE);
  const { id, amount_total: charged } = [...store.stripe.sessions.values()].at(-1);
  store.stripe.expire(id);
  // The change finds out that the page ran out.
  assert.equal((await store.setQuantity(ctx, "mug", 3)).ok, true);
  assert.equal(await store.holds(), 0);

  // The next shopper holds the code now. Asking about the ended checkout again takes nothing from them.
  assert.match(await pay(await shopper()), STRIPE);
  await store.comeBack(ctx);
  assert.equal(await store.holds(), 1);

  // Commerce's own rule for a late payment is as it was (commerce-late-payment-makes-order-20261123).
  store.stripe.pay(id);
  await store.minute();
  assert.deepEqual((await store.orders()).map(({ total }) => total.minor), [String(charged)]);
});
