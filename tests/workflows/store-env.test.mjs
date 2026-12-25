import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadStoreEnv, STORE_ENV_NAMES } from "../../starter/scripts/lib/store-env.mjs";

test("a store's .env fills in only its named settings, and never over one that is already set", () => {
  const root = mkdtempSync(join(tmpdir(), "store-env-"));
  try {
    const env = { DINKUS_EMAIL_FROM: "" };
    loadStoreEnv(root, env);
    assert.deepEqual(env, { DINKUS_EMAIL_FROM: "" }, "no .env, no change");

    writeFileSync(join(root, ".env"), [
      "EMDASH_ENCRYPTION_KEY=synthetic-key", "STRIPE_SECRET_KEY=synthetic-secret", "DINKUS_BOOTSTRAP_TOKEN=synthetic-token",
      "DINKUS_PAIRED_COMMERCE_DIR=../commerce", "DINKUS_PROOF_MODE=1", "DINKUS_HOSTING_PROFILE=cloudflare",
      'DINKUS_STOREFRONT_PROFILE="proof" # the demo', "EMDASH_SITE_URL=http://127.0.0.1:4321", "DINKUS_EMAIL_FROM=shop@example.test",
    ].join("\n"));
    loadStoreEnv(root, env);
    assert.deepEqual(env, { DINKUS_STOREFRONT_PROFILE: "proof", EMDASH_SITE_URL: "http://127.0.0.1:4321", DINKUS_EMAIL_FROM: "" });

    // What `pnpm run deploy` or the shell sets wins.
    const live = { DINKUS_STOREFRONT_PROFILE: "shipping", EMDASH_SITE_URL: "https://shop.example.test" };
    loadStoreEnv(root, live);
    assert.deepEqual(live, { DINKUS_STOREFRONT_PROFILE: "shipping", EMDASH_SITE_URL: "https://shop.example.test", DINKUS_EMAIL_FROM: "shop@example.test" });
    assert.ok(STORE_ENV_NAMES.every((name) => !/KEY|TOKEN|SECRET|PASSWORD/u.test(name)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
