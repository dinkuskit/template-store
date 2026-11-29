// The regular browser shard has a shared catalog but no Payments. Keep this proof's
// installed settings, catalog, receipts and transport in a new store on every run.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pairedCommercePin, pairedCommerceProfile, resolvePairedCommerceDir } from "./lib/paired-commerce.mjs";
import { commerceProfile } from "../src/features/commerce-profile/profiles.mjs";

const root = resolve(import.meta.dirname, "..");
const build = resolvePairedCommerceDir({}, root);
if (!build) throw new Error("Run pnpm prepare:commerce first");
const profile = pairedCommerceProfile(pairedCommercePin(root));
const port = process.env.DINKUS_PAIRED_PORT ?? "4651";
if (!/^\d{4,5}$/u.test(port) || Number(port) > 65_535) throw new Error("Invalid paired checkout port");
const project = process.argv[2] ?? "desktop";
if (!["desktop", "phone"].includes(project) || process.argv.length > 3) throw new Error("Expected desktop or phone");
const artifacts = resolve(root, ".artifacts");
mkdirSync(artifacts, { recursive: true });
const dir = mkdtempSync(resolve(artifacts, "paired-checkout-"));
const db = resolve(dir, "content.db"), uploads = resolve(dir, "uploads");
try {
  mkdirSync(uploads);
  const env = {};
  for (const name of ["CI", "HOME", "LANG", "PATH", "PNPM_HOME", "TMPDIR", "TZ", "PLAYWRIGHT_BROWSERS_PATH", "DINKUS_CHROMIUM_PATH"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  const result = spawnSync("pnpm", ["exec", "playwright", "test", "-c", "tests/paired/playwright.config.ts", `--project=${project}`], {
    cwd: root, stdio: "inherit", env: {
      ...env, ASTRO_TELEMETRY_DISABLED: "1",
      NODE_OPTIONS: `--import=${JSON.stringify(resolve(root, "tests/paired/helpers/dinkuskit-stand-in.mjs"))}`,
      DINKUS_PAIRED_LARGE_CHECKOUT: "1", DINKUS_PAIRED_PORT: port,
      DINKUS_PAIRED_COMMERCE_DIR: build, DINKUS_COMMERCE_PROFILE: profile,
      DINKUS_PAIRED_RUNTIME_ID: commerceProfile(profile).runtimeId,
      DINKUS_PAIRED_DB: db, DINKUS_TEMPLATE_DB_URL: `file:${db}`,
      DINKUS_TEMPLATE_UPLOADS_DIR: uploads, DINKUS_PAIRED_STAND_IN_STATE: resolve(dir, "payments.json"),
      EMDASH_SITE_URL: `http://127.0.0.1:${port}`,
      EMDASH_ENCRYPTION_KEY: `emdash_enc_v1_${randomBytes(32).toString("base64url")}`,
    },
  });
  if (result.status !== 0) throw result.error ?? new Error(`Paired checkout failed (${result.signal ?? result.status})`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
