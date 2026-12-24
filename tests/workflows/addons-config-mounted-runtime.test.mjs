// Tax and Coupons mounted by the store's own config under their Registry ids, in EmDash's real runtime and sandbox
// (helpers/addons-store.mjs): a populated checkout is discounted and taxed, a cart Commerce refuses changes nothing in
// Coupons, and a mount whose `_plugin_state` row is not the config's own active one is sent nothing.
import assert from "node:assert/strict";
import test, { after, before, beforeEach } from "node:test";

import { CART_COOKIE, CODE, COUPONS, couponsPlugin, HOLD_COOKIE, openStore, REAL_ADDONS, TAX, taxPlugin } from "./helpers/addons-store.mjs";

let store;
before(async () => { store = await openStore({ mounts: [taxPlugin, couponsPlugin] }); });
after(() => store?.close());
beforeEach(() => store.forget());
const usd = (minor) => ({ currency: "USD", minor });
const mountsOn = async () => { for (const id of [TAX, COUPONS]) await store.setRow(id, { source: "config", status: "active", registry_slug: null }); };

test("a populated checkout is discounted by the mounted Coupons and taxed by the mounted Tax", async () => {
  for (const id of [TAX, COUPONS]) assert.deepEqual(await store.row(id), { plugin_id: id, source: "config", status: "active" }, "EmDash's own row for a config mount");
  assert.equal(await store.couponBoxOn(), true);

  const ctx = await store.shopper();
  const { started, pricing } = await store.pay(ctx);
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.match(started.location, /^https:\/\/checkout\.stripe\.com\//u);
  // $80 + 2 x $15 = $110.00; 10% off is $11.00; 7.25% of the $99.00 left is $7.18; shipping is a flat $5.00, untaxed.
  const { merchandiseSubtotal, couponDiscount, tax, finalTotal } = pricing;
  assert.deepEqual({ merchandiseSubtotal, couponDiscount, tax, finalTotal },
    { merchandiseSubtotal: usd("11000"), couponDiscount: usd("1100"), tax: usd("718"), finalTotal: usd("11118") });
  assert.deepEqual(store.charged, [usd("11118")], "what Stripe was asked to charge");
  assert.deepEqual(store.addonRan(), ["tax answer", "coupons hold"]);
  assert.equal(await store.holds(), 1);

  await store.release(ctx);
  assert.deepEqual(store.addonRan(), ["tax answer", "coupons hold", "coupons release"]);
  assert.equal(await store.holds(), 0);
  console.log("config-mounted proof", JSON.stringify({ realAddons: REAL_ADDONS, charged: "$111.18", tax: "$7.18", discount: "$11.00", ran: store.addonRan() }));
});

test("a refused or revoked cart changes nothing in Coupons", async () => {
  const owner = await store.shopper();
  assert.equal((await store.holdCodes(owner, [CODE])).ok, true, "the same calls hold a use for a cart Commerce accepts");
  assert.equal(await store.holds(), 1);
  const key = owner.cookies.get(CART_COOKIE).value, hold = owner.cookies.get(HOLD_COOKIE).value;
  const kept = await store.addonRows();

  const zeroCouponCalls = async (ctx, why) => {
    store.forget();
    assert.equal((await store.pay(ctx)).started, null, why);
    // Past Tax too: it would hold a use, and give back the hold the owner's browser remembers.
    assert.equal((await store.holdCodes(ctx, [CODE])).ok, false, why);
    await store.giveBack(ctx);
    assert.deepEqual(store.addonRan(), [], why);
    assert.deepEqual(store.charged, [], why);
    assert.deepEqual(await store.addonRows(), kept, why);
  };
  await zeroCouponCalls(store.visitor(`${key.split(".")[0]}.${"0".repeat(64)}`, hold), "the owner's cart and hold with a wrong secret");
  await zeroCouponCalls(store.visitor("no-such-cart.secret", "no-such-cart.hold"), "a key Commerce never made");
  await store.expireCart(owner);
  await zeroCouponCalls(owner, "the owner's own key, once Commerce ends it");
});

test("a mount whose row is off, or belongs to a deactivated Registry install, is sent nothing", async () => {
  const ctx = await store.shopper();
  assert.equal((await store.holdCodes(ctx, [CODE])).ok, true);
  const kept = await store.addonRows();
  for (const row of [
    { source: "config", status: "inactive" },
    { source: "registry", status: "inactive" },
  ]) {
    const why = JSON.stringify(row);
    await store.setRow(TAX, { ...row, registry_slug: row.source === "registry" ? "dinkus-tax" : null });
    await store.setRow(COUPONS, { ...row, registry_slug: row.source === "registry" ? "dinkus-coupons" : null });
    store.forget();
    for (const id of [TAX, COUPONS]) assert.equal(store.wouldRun(id), true, "this server still has it loaded and on");
    assert.equal(await store.couponBoxOn(), false, why);
    const { tax, started } = await store.pay(ctx);
    assert.deepEqual([tax, started], [{ kind: "unavailable" }, null], "the config says the store charges tax, so checkout waits");
    assert.equal((await store.holdCodes(ctx, [CODE])).ok, false, why);
    await store.giveBack(ctx);
    assert.deepEqual(store.addonRan(), [], why);
    assert.deepEqual(store.charged, [], why);
    assert.deepEqual(await store.addonRows(), kept, why);
  }
  await mountsOn();
  assert.equal((await store.pay(ctx)).started.ok, true, "and works again once its row is back");
  assert.deepEqual(store.addonRan(), ["coupons release", "tax answer", "coupons hold"], "first giving back what no payment came of");
});
