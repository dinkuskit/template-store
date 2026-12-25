// Proves the store's publish check (starter/src/features/product-on-sale) against a real Commerce Registry build:
// the @dinkuskit/commerce npm release every store this template makes runs, checked here against the recorded
// digests, then this store started on a fresh database with that bundle mounted under Commerce's Registry
// runtime id, running tests/paired. DINKUS_PAIRED_COMMERCE_DIR uses an already-built Commerce checkout, which
// must hold the same version and files.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pairedCommerceRuntimeId, resolvePairedCommerceDir } from "../starter/scripts/lib/paired-commerce.mjs";

// The Commerce that holds each page's product (dinkuskit/commerce#208, template-no-commerce-box-20261029):
// the first beta carrying it, 0.7.0-beta.3, here the release the store pins, run on EmDash 1.8.0, where every product is made
// for its page (dinkuskit/commerce#241), variant options use the `option` op (#244) and the cart is held by
// Commerce (#272), which also tells the cart's holder the order status (#278). The pin itself lives in
// package.json; this records the exact bytes it must hold.
const COMMERCE = Object.freeze({
  version: "0.10.0-beta.2",
  // Whether this Commerce saves the page title sent as `name` (dinkuskit/commerce#188); 0.6.0 ignores it.
  names: true,
  files: {
    "dist/sandbox/plugin.mjs": "008aa89d97e219404d311496a96c8b2f7f8ff71ce644004d49bef98954a05c11",
    "dist/sandbox/index.mjs": "14ca81ce8023c919cef945c44cdda42a5782f59f67158e1d459cf0b7a75f9b44",
  },
});

const root = resolve(import.meta.dirname, "..");
const readVersion = (dir, name) => { const manifest = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8")); return name ? manifest.dependencies[name] : manifest.version; };
const pinned = readVersion(root, "@dinkuskit/commerce");
if (pinned !== COMMERCE.version) throw new Error(`package.json pins Commerce ${pinned}; this proof records ${COMMERCE.version}. Record the new release's digests here.`);
const run = (command, args, cwd, env = process.env) => {
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed with status ${result.status ?? "unknown"}`);
};
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
/** The version and built files are exactly the release's, or why not. */
function mismatch(dir) {
  if (readVersion(dir) !== COMMERCE.version) return `Commerce in ${dir} is not ${COMMERCE.version}`;
  for (const [file, digest] of Object.entries(COMMERCE.files)) {
    const path = resolve(dir, file);
    if (!existsSync(path)) return `${path} is missing`;
    if (sha256(path) !== digest) return `${path} does not match the recorded ${COMMERCE.version}`;
  }
  return null;
}

const commerceDir = resolvePairedCommerceDir();
if (!commerceDir) throw new Error("The paired proof needs Commerce; do not set DINKUS_PAIRED_COMMERCE_DIR empty.");
const wrong = mismatch(commerceDir);
if (wrong) throw new Error(wrong);
console.log(`paired proof: Commerce ${COMMERCE.version}, plugin.mjs ${COMMERCE.files["dist/sandbox/plugin.mjs"].slice(0, 12)} verified`);

const artifactDir = resolve(root, ".artifacts/paired");
const evidence = resolve(root, "test-results/paired-product-on-sale");
rmSync(artifactDir, { recursive: true, force: true });
mkdirSync(resolve(artifactDir, "uploads"), { recursive: true });
mkdirSync(evidence, { recursive: true });
const port = process.env.DINKUS_PAIRED_PORT ?? "4651";
run("pnpm", ["exec", "playwright", "test", "-c", "tests/paired/playwright.config.ts"], root, {
  ...process.env,
  DINKUS_PAIRED_COMMERCE_DIR: commerceDir,
  // The spec reads Commerce's storage under the id the store mounts it by.
  DINKUS_PAIRED_RUNTIME_ID: pairedCommerceRuntimeId(),
  DINKUS_PAIRED_DB: resolve(artifactDir, "content.db"),
  DINKUS_PAIRED_ARTIFACTS: evidence,
  DINKUS_PAIRED_PORT: port,
  DINKUS_PAIRED_COMMERCE_NAMES: COMMERCE.names ? "1" : "0",
  DINKUS_TEMPLATE_DB_URL: "file:./.artifacts/paired/content.db",
  DINKUS_TEMPLATE_UPLOADS_DIR: "./.artifacts/paired/uploads",
  EMDASH_SITE_URL: `http://127.0.0.1:${port}`,
  // Not a developer's own .env: the proof storefront would seed its demo catalog here.
  DINKUS_STOREFRONT_PROFILE: process.env.DINKUS_STOREFRONT_PROFILE ?? "shipping",
});
