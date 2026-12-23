// Tax and Coupons installed from the Registry only, in EmDash's real runtime and sandbox (helpers/addons-store.mjs).
// Once the owner turns them off, a server that still has them loaded sends them no answer, hold or release call.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";

import { CODE, COUPONS, COUPONS_SLUG, couponsPlugin, openStore, REAL_ADDONS, TAX, TAX_SLUG, taxPlugin } from "./helpers/addons-store.mjs";

let store;
before(async () => { store = await openStore({ installs: [[taxPlugin, TAX_SLUG], [couponsPlugin, COUPONS_SLUG]] }); });
after(() => store?.close());
const usd = (minor) => ({ currency: "USD", minor });

test("a deactivated Registry install is sent nothing, even while still loaded", async () => {
  assert.deepEqual(store.runtime.sandboxedPluginEntries, [], "the store's config mounts neither");
  const ctx = await store.shopper();
  assert.equal((await store.pay(ctx)).started.ok, true, "while on, both are asked");
  assert.deepEqual(store.addonRan(), ["tax answer", "coupons hold"]);
  assert.deepEqual(store.charged, [usd("11118")]);
  assert.equal(await store.holds(), 1);
  const kept = await store.addonRows();

  for (const id of [TAX, COUPONS]) await store.setRow(id, { status: "inactive" });
  store.forget();
  for (const id of [TAX, COUPONS]) {
    assert.deepEqual(await store.row(id), { plugin_id: id, source: "registry", status: "inactive" });
    assert.ok(store.inMemory().includes(id), "still in this server's memory");
    assert.equal(store.wouldRun(id), true, "and EmDash here would still run it");
  }
  assert.equal(await store.couponBoxOn(), false);
  await store.release(ctx);
  const next = await store.shopper();
  assert.equal((await store.holdCodes(next, [CODE])).ok, false);
  // Starting the checkout itself reads what is on again, and drops them.
  for (const id of [TAX, COUPONS]) assert.ok(store.inMemory().includes(id), "loaded until checkout starts");
  const { tax, started } = await store.pay(next, []);
  assert.deepEqual(tax, { kind: "none" }, "a Registry Tax the owner turned off means no tax");
  assert.equal(started.ok, true);
  assert.deepEqual(store.charged, [usd("11500")], "$110.00 and $5.00 shipping");
  assert.deepEqual(store.addonRan(), [], "no answer, hold or release call");
  assert.deepEqual(await store.addonRows(), kept, "and nothing of theirs changed");
  console.log("deactivated Registry proof", JSON.stringify({ realAddons: REAL_ADDONS, stillLoaded: true, answer: 0, hold: 0, release: 0 }));
});
