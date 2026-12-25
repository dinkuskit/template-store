/**
 * Proves checkout on the store as Cloudflare runs it: the real Cloudflare build `pnpm run deploy` makes, with the npm
 * Commerce, Payments and Email a store mounts, and the pinned Ship beside them, in workerd on D1, driven by a browser
 * (tests/host-checkout). Stripe, Authorize.net and hosted Ship are stand-ins and every other address is
 * refused; nothing is deployed and no real account is used.
 *
 * Usage: node scripts/verify-host-checkout.mjs [--no-build] [Playwright arguments, such as --project=desktop]
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pinnedPlugin } from "../packages/host/tests/integration/plugins.mjs";
import { registryBuildEnv, registryConfig } from "../starter/scripts/build-registry.mjs";
import { registryConfigPath } from "../starter/scripts/registry-access.mjs";

const root = resolve(import.meta.dirname, "..");
const store = resolve(root, "starter");
const args = process.argv.slice(2).filter((arg) => arg !== "--no-build");
const run = (command, argv, env, cwd = root) => {
  const { status, signal } = spawnSync(command, argv, { cwd, stdio: "inherit", env });
  if (status !== 0) throw new Error(`${command} ${argv.join(" ")} failed (${signal ?? status})`);
};
// Payments for its provider stand-ins; the store itself runs the npm package.
const [payments, ship] = await Promise.all(["payments", "ship"].map((name) => pinnedPlugin(name)));

if (args.length === process.argv.length - 2) {
  const config = registryConfig({
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), DINKUS_WORKER_NAME: "host-checkout-proof", DINKUS_D1_DATABASE_NAME: "host-checkout-content",
    DINKUS_D1_DATABASE_ID: "11111111-1111-1111-1111-111111111111", DINKUS_R2_BUCKET_NAME: "host-checkout-media",
    DINKUS_SESSION_KV_ID: "b".repeat(32), DINKUS_RATE_LIMIT_NAMESPACE_ID: "12345", EMDASH_SITE_URL: "https://shop.example",
    DINKUS_EMDASH_ADMIN_ENABLED: "1",
  });
  mkdirSync(dirname(resolve(store, registryConfigPath)), { recursive: true });
  writeFileSync(resolve(store, registryConfigPath), `${JSON.stringify(config, null, 2)}\n`);
  run(process.execPath, [resolve(root, "node_modules/astro/bin/astro.mjs"), "build"], {
    ...registryBuildEnv(process.env, config, { starter: true }), DINKUS_PAIRED_SHIP_DIR: join(ship.dir, ".host-build"),
  }, store);
}
mkdirSync(resolve(root, ".artifacts"), { recursive: true });
const state = mkdtempSync(resolve(root, ".artifacts/host-checkout-"));
try {
  run("pnpm", ["exec", "playwright", "test", "-c", "tests/host-checkout/playwright.config.ts", ...args], {
    ...process.env, HOST_CHECKOUT_STATE: state, HOST_CHECKOUT_PAYMENTS: payments.dir, CI: process.env.CI ?? "",
  });
} finally {
  rmSync(state, { recursive: true, force: true });
}
