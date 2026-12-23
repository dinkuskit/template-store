/**
 * Proves checkout on the store as Cloudflare runs it: this checkout's real Cloudflare build with the pinned Commerce,
 * Payments and Ship (package.json dinkuskit.sourcePins) mounted under their Registry ids, in workerd on D1, driven by a
 * browser (tests/host-checkout). Stripe, Authorize.net and hosted Ship are stand-ins and every other address is
 * refused; nothing is deployed and no real account is used.
 *
 * Usage: node scripts/verify-host-checkout.mjs [--no-build] [Playwright arguments, such as --project=desktop]
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pinnedPlugin } from "../packages/host/tests/integration/plugins.mjs";
import { registryBuildEnv, registryConfig } from "./build-registry.mjs";
import { registryConfigPath } from "./registry-access.mjs";

const root = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2).filter((arg) => arg !== "--no-build");
const run = (command, argv, env) => {
  const { status, signal } = spawnSync(command, argv, { cwd: root, stdio: "inherit", env });
  if (status !== 0) throw new Error(`${command} ${argv.join(" ")} failed (${signal ?? status})`);
};
const [commerce, payments, ship] = await Promise.all(["commerce", "payments", "ship"].map((name) => pinnedPlugin(name)));

if (args.length === process.argv.length - 2) {
  const config = registryConfig({
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), DINKUS_WORKER_NAME: "host-checkout-proof", DINKUS_D1_DATABASE_NAME: "host-checkout-content",
    DINKUS_D1_DATABASE_ID: "11111111-1111-1111-1111-111111111111", DINKUS_R2_BUCKET_NAME: "host-checkout-media",
    DINKUS_SESSION_KV_ID: "b".repeat(32), DINKUS_RATE_LIMIT_NAMESPACE_ID: "12345", EMDASH_SITE_URL: "https://shop.example",
    DINKUS_EMDASH_ADMIN_ENABLED: "1",
  });
  mkdirSync(dirname(resolve(root, registryConfigPath)), { recursive: true });
  writeFileSync(resolve(root, registryConfigPath), `${JSON.stringify(config, null, 2)}\n`);
  run("pnpm", ["exec", "astro", "build"], {
    ...registryBuildEnv(process.env, config), DINKUS_PAIRED_COMMERCE_DIR: commerce.dir,
    DINKUS_PAIRED_PAYMENTS_DIR: join(payments.dir, ".host-build"), DINKUS_PAIRED_SHIP_DIR: join(ship.dir, ".host-build"),
  });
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
