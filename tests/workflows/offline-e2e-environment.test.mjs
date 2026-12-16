import assert from "node:assert/strict";
import test from "node:test";

import {
  buildOfflineE2EEnvironment,
  validateOfflineE2EOptions,
} from "../../scripts/lib/offline-e2e-environment.mjs";

const root = "/workspace/template-store";
// The paired Commerce Registry build the proof store mounts (template-one-build-registry-20261031); the
// resolver is injected so the test needs no built Commerce.
const pairedCommerce = (env) => env.DINKUS_PAIRED_COMMERCE_DIR === undefined ? "/workspace/commerce-build" : env.DINKUS_PAIRED_COMMERCE_DIR || null;
// The paired Reviews build, injected the same way (template-product-rating-20261122).
const pairedReviews = (env) => env.DINKUS_PAIRED_REVIEWS_DIR === undefined ? "/workspace/reviews-build" : env.DINKUS_PAIRED_REVIEWS_DIR || null;

test("builds a shipping child environment from disposable paths and loopback origin", () => {
  const env = buildOfflineE2EEnvironment({
    PATH: "/bin",
    HOME: "/tmp/home",
    HOSTILE_CHECKOUT_TOKEN: "must-not-forward",
    PAYMENT_API_KEY: "must-not-forward",
    EMDASH_SITE_URL: "https://hostile.example.invalid",
    DINKUS_TEMPLATE_DB_URL: "file:./production.db",
    DINKUS_TEMPLATE_UPLOADS_DIR: "/production/uploads",
    DINKUS_CATALOG_PROFILE: "native-development",
    DINKUS_HOSTING_PROFILE: "cloudflare",
    DINKUS_WRANGLER_CONFIG: "/production/wrangler.json",
    NODE_OPTIONS: "--import=./untrusted.mjs",
  }, {
    root,
    profile: "shipping",
    port: "4638",
  }, pairedCommerce, pairedReviews);

  assert.equal(env.DINKUS_STOREFRONT_PROFILE, "shipping");
  // The shipping store mounts no Commerce: its installed catalog path fails closed.
  assert.equal(env.DINKUS_PAIRED_COMMERCE_DIR, "");
  // Nor Reviews: it runs as a store whose owner has not installed it.
  assert.equal(env.DINKUS_PAIRED_REVIEWS_DIR, "");
  assert.equal(env.DINKUS_TEMPLATE_DB_URL, "file:./.artifacts/e2e-shipping/content.db");
  assert.equal(env.DINKUS_TEMPLATE_UPLOADS_DIR, "./.artifacts/e2e-shipping/uploads");
  assert.equal(env.EMDASH_SITE_URL, "http://127.0.0.1:4638");
  assert.equal(env.PATH, "/bin");
  // The bulk pieces' store settings are the proof store's alone.
  assert.equal("DINKUS_FREE_SHIPPING_OVER_MINOR" in env, false);
  assert.equal("DINKUS_WHOLESALE_QUOTE_URL" in env, false);
  for (const key of ["DINKUS_CATALOG_PROFILE", "DINKUS_HOSTING_PROFILE", "DINKUS_WRANGLER_CONFIG", "NODE_OPTIONS"]) {
    assert.equal(key in env, false);
  }
  assert.equal("HOSTILE_CHECKOUT_TOKEN" in env, false);
  assert.equal("PAYMENT_API_KEY" in env, false);
  assert.equal("DINKUS_TEMPLATE_DB_URL" in env && env.DINKUS_TEMPLATE_DB_URL.includes("production"), false);
});

test("validates profile and port before a disposable reset can be attempted", () => {
  assert.throws(
    () => validateOfflineE2EOptions({ root, profile: "production", port: 4638 }),
    /unknown profile/,
  );
  assert.throws(
    () => validateOfflineE2EOptions({ root, profile: "proof", port: "not-a-port" }),
    /invalid port/,
  );
  assert.throws(
    () => validateOfflineE2EOptions({ root, profile: "proof", port: 65_536 }),
    /invalid port/,
  );
});

test("pins proof to its own disposable database and upload root, on the paired Commerce Registry build", () => {
  const env = buildOfflineE2EEnvironment({}, {
    root,
    profile: "proof",
    port: 4637,
  }, pairedCommerce, pairedReviews);

  assert.equal("DINKUS_CATALOG_PROFILE" in env, false);
  assert.equal(env.DINKUS_PAIRED_COMMERCE_DIR, "/workspace/commerce-build");
  // The proof store sets the bulk pieces' free-shipping amount ($75.00) and quote address itself; an inherited
  // value never replaces them.
  assert.equal(env.DINKUS_FREE_SHIPPING_OVER_MINOR, "7500");
  assert.equal(env.DINKUS_WHOLESALE_QUOTE_URL, "mailto:wholesale@example.test");
  assert.equal(buildOfflineE2EEnvironment({ DINKUS_FREE_SHIPPING_OVER_MINOR: "1" }, { root, profile: "proof", port: 4637 }, pairedCommerce, pairedReviews).DINKUS_FREE_SHIPPING_OVER_MINOR, "7500");
  // A developer's own Commerce checkout is honored; a missing build stops the proof store before it starts.
  assert.equal(buildOfflineE2EEnvironment({ DINKUS_PAIRED_COMMERCE_DIR: "/workspace/my-commerce" }, { root, profile: "proof", port: 4637 }, pairedCommerce, pairedReviews).DINKUS_PAIRED_COMMERCE_DIR, "/workspace/my-commerce");
  assert.throws(() => buildOfflineE2EEnvironment({}, { root, profile: "proof", port: 4637 }, () => null, pairedReviews), /pnpm prepare:commerce/);
  // The proof store runs the paired Reviews when it is built, a developer's own build when named, and none
  // otherwise: a store that has not installed Reviews.
  assert.equal(env.DINKUS_PAIRED_REVIEWS_DIR, "/workspace/reviews-build");
  assert.equal(buildOfflineE2EEnvironment({ DINKUS_PAIRED_REVIEWS_DIR: "/workspace/my-reviews" }, { root, profile: "proof", port: 4637 }, pairedCommerce, pairedReviews).DINKUS_PAIRED_REVIEWS_DIR, "/workspace/my-reviews");
  assert.equal(buildOfflineE2EEnvironment({}, { root, profile: "proof", port: 4637 }, pairedCommerce, () => null).DINKUS_PAIRED_REVIEWS_DIR, "");
  assert.deepEqual(
    {
      db: env.DINKUS_TEMPLATE_DB_URL,
      uploads: env.DINKUS_TEMPLATE_UPLOADS_DIR,
      site: env.EMDASH_SITE_URL,
    },
    {
      db: "file:./.artifacts/e2e/content.db",
      uploads: "./.artifacts/e2e/uploads",
      site: "http://127.0.0.1:4637",
    },
  );
});

test("launcher validated options compose with the environment builder for both profiles", () => {
  for (const profile of ["proof", "shipping"]) {
    const options = validateOfflineE2EOptions({ root, profile, port: 4637 });
    const env = buildOfflineE2EEnvironment({}, options, pairedCommerce, pairedReviews);
    assert.equal(options.root, root);
    assert.equal(env.DINKUS_TEMPLATE_DB_URL, `file:./${options.relativeDir}/content.db`);
    assert.equal(env.EMDASH_SITE_URL, options.siteOrigin);
  }
});
