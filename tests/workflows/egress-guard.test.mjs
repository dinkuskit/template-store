import assert from "node:assert/strict";
import test from "node:test";

import { assertNoDinkusKitEgress, isDinkusKitUrl } from "../../tests/lib/egress-guard.mjs";

test("egress guard rejects direct, apex, subdomain, HTTP, and HTTPS targets", () => {
  for (const url of [
    "https://dinkuskit.com/",
    "http://DINKUSKIT.COM/path",
    "https://api.dinkuskit.com/path",
    "http://PAYMENTS.DINKUSKIT.COM/path",
  ]) {
    assert.equal(isDinkusKitUrl(url), true, url);
    assert.throws(() => assertNoDinkusKitEgress(url), /zero-dinkuskit-egress/u, url);
  }
  assert.equal(isDinkusKitUrl("https://example.com/https://dinkuskit.com"), false);
});
