import { fileURLToPath } from "node:url";

import cloudflare from "@astrojs/cloudflare";
import node from "@astrojs/node";
import react from "@astrojs/react";
import { dinkusMcp } from "@dinkuskit/host/mcp";
import { defineConfig } from "astro/config";
import emdash, { local } from "emdash/astro";
import { sqlite } from "emdash/db";
import { access, d1, r2, sandbox } from "@emdash-cms/cloudflare";
import { unstable_readConfig } from "wrangler";
import { selectedRegistryAccessOptions } from "./scripts/registry-access.mjs";
import { registrySandboxRunner, selectedRegistrySandboxRunner } from "./scripts/registry-sandbox.mjs";
import { pairedCommerceDescriptor, pairedCommercePin, pairedCommerceProfile, resolvePairedCommerceDir } from "./scripts/lib/paired-commerce.mjs";

import { PAIRED_REVIEWS_DIR_ENV, pairedReviewsDescriptor, resolvePairedReviewsDir } from "./scripts/lib/paired-reviews.mjs";
import { pairedCouponsDescriptor, resolvePairedCouponsDir } from "./scripts/lib/paired-coupons.mjs";
import { pairedHostPlugins } from "./scripts/lib/paired-host-plugins.mjs";
import { pairedTaxDescriptor, resolvePairedTaxDir } from "./scripts/lib/paired-tax.mjs";
import { commerceProfile, commerceProfileDefine } from "./src/features/commerce-profile/profiles.mjs";
import { storeCloudflareEmail, storeEmailFrom } from "./src/features/store-email/sender.mjs";

const isCloudflare =
  process.env.DINKUS_HOSTING_PROFILE === "cloudflare" ||
  process.env.ASTRO_ADAPTER === "cloudflare";

// The CI Node preview crawl checks routes, not the admin's web font.
const previewUsesSystemFonts = !isCloudflare && process.env.DINKUS_VERIFY_SYSTEM_FONTS === "1";

const commerceEntry = fileURLToPath(
  new URL("./.artifacts/source-deps/commerce/src/index.ts", import.meta.url),
);
const inventoryEntry = fileURLToPath(
  new URL("./node_modules/@dinkuskit/inventory/src/index.ts", import.meta.url),
);
const databaseUrl =
  process.env.DINKUS_TEMPLATE_DB_URL ?? "file:./.artifacts/dev/content.db";
const uploadsDirectory =
  process.env.DINKUS_TEMPLATE_UPLOADS_DIR ?? "./.artifacts/dev/uploads";
const artifactSlotMatch = databaseUrl.match(
  /^\.?\/?(?:file:\.?\/?)?\.artifacts\/([a-z0-9_-]+)\//iu,
);
const viteCacheDir = artifactSlotMatch
  ? `.artifacts/${artifactSlotMatch[1]}/vite-cache`
  : "node_modules/.vite";

const siteUrl = process.env.EMDASH_SITE_URL?.trim() || undefined;
// A Cloudflare store sends from its own address through Cloudflare (store-email-sender-20261122); EmDash picks it on
// its own, and SMTP waits in Settings > Email. A Node store starts on SMTP.
const emailPlugins = isCloudflare ? [storeCloudflareEmail(storeEmailFrom(process.env, siteUrl))] : [];

// Commerce runs one build, the Registry (sandboxed) one, everywhere (template-one-build-registry-20261031).
// The native copy's development profile is gone with it.
if (process.env.DINKUS_CATALOG_PROFILE === "native-development") {
  throw new Error(
    "DINKUS_CATALOG_PROFILE=native-development is retired: the store runs Commerce's Registry build " +
    "(pnpm prepare:commerce, or DINKUS_PAIRED_COMMERCE_DIR for a Commerce checkout you are building). Unset it.",
  );
}
// The Commerce this store mounts the way a Registry store installs it: the pin's Registry build, or the
// checkout a developer is building (scripts/lib/paired-commerce.mjs). A Registry store build mounts none;
// its owner installs Commerce from the Registry.
const pairedCommerceDir = resolvePairedCommerceDir(process.env);
// The build's package names the runtime id: a pre-release pin is the beta package, a release the stable one.
if (pairedCommerceDir && !process.env.DINKUS_COMMERCE_PROFILE) {
  process.env.DINKUS_COMMERCE_PROFILE = pairedCommerceProfile(pairedCommercePin());
}
const pairedCommerce = pairedCommerceDir
  ? await pairedCommerceDescriptor(pairedCommerceDir, commerceProfile(process.env.DINKUS_COMMERCE_PROFILE).runtimeId)
  : undefined;
// DinkusKit Reviews runs only where DINKUS_PAIRED_REVIEWS_DIR names its build, which the browser tests' proof
// store sets (scripts/lib/offline-e2e-environment.mjs). Local dev and every store build mount none: a store's
// owner installs Reviews from the Registry.
const pairedReviewsDir = pairedCommerce && !isCloudflare && process.env[PAIRED_REVIEWS_DIR_ENV]?.trim()
  ? resolvePairedReviewsDir(process.env)
  : null;
const pairedReviews = pairedReviewsDir ? await pairedReviewsDescriptor(pairedReviewsDir) : undefined;
// DinkusKit Coupons runs only where DINKUS_PAIRED_COUPONS_DIR names a built checkout (scripts/lib/paired-coupons.mjs).
const pairedCouponsDir = pairedCommerce && !isCloudflare ? resolvePairedCouponsDir(process.env) : null;
const pairedCoupons = pairedCouponsDir ? await pairedCouponsDescriptor(pairedCouponsDir) : undefined;
// DinkusKit Tax the same way, where DINKUS_PAIRED_TAX_DIR names a built checkout (scripts/lib/paired-tax.mjs).
const pairedTaxDir = pairedCommerce && !isCloudflare ? resolvePairedTaxDir(process.env) : null;
const pairedTax = pairedTaxDir ? await pairedTaxDescriptor(pairedTaxDir) : undefined;
// DinkusKit Payments and Ship the same way, on Cloudflare too, where DINKUS_PAIRED_PAYMENTS_DIR and
// DINKUS_PAIRED_SHIP_DIR name built plugins (scripts/lib/paired-host-plugins.mjs).
const pairedHost = pairedCommerce ? await pairedHostPlugins(process.env) : [];
const accessOptions = selectedRegistryAccessOptions(process.env);

// The store has no default Wrangler file: the demo Worker's wrangler.jsonc was retired with the hosted demo
// (hosted-demo-retired-20261031). A Cloudflare build names its config, which pnpm run build:registry writes;
// the playground builds from astro.playground.config.mjs.
const wranglerConfig = process.env.DINKUS_WRANGLER_CONFIG?.trim() || undefined;
if (isCloudflare && !wranglerConfig) {
  throw new Error(
    "A Cloudflare build needs DINKUS_WRANGLER_CONFIG; use pnpm run build:registry " +
    "(docs/implementation/registry-git-build.md). The demo Worker's wrangler.jsonc is retired.",
  );
}

// EmDash 1.7.1's sandbox() still only reads the default Wrangler file. Keep a
// dedicated deployment's runner aligned with the adapter's selected config, and
// refuse to build a Worker that mounts Commerce without the Worker Loader it needs.
function cloudflareSandbox() {
  const configPath = wranglerConfig;
  const config = unstable_readConfig({
    config: configPath,
    ...(process.env.CLOUDFLARE_ENV ? { env: process.env.CLOUDFLARE_ENV } : {}),
  }, { hideWarnings: true });
  if (!config.worker_loaders?.some(({ binding }) => binding === "LOADER")) {
    if (pairedCommerce) throw new Error(`${configPath} must bind LOADER (worker_loaders) to run the paired Commerce Registry build.`);
    throw new Error("The selected Cloudflare config must provide LOADER for Registry plugins.");
  }
  // Every Cloudflare host of the installed Commerce gets the Registry profile's subrequest budget
  // (registry-sandbox-budget-002), including one that mounts the paired build.
  return selectedRegistrySandboxRunner(process.env) ?? (pairedCommerce ? registrySandboxRunner() : sandbox());
}

/** The owner's health check, among EmDash's API routes so that EmDash's own sign-in guards it. */
const storeHealthRoute = {
  name: "dinkus-store-health",
  hooks: {
    "astro:config:setup": ({ injectRoute }) => injectRoute({
      pattern: "/_emdash/api/dinkus/health", entrypoint: "./src/features/store-host/health.ts", prerender: false,
    }),
  },
};

export default defineConfig({
  output: "server",
  trailingSlash: "never",
  adapter: isCloudflare
    ? cloudflare({ configPath: wranglerConfig })
    : node({ mode: "standalone" }),
  integrations: [
    react(),
    storeHealthRoute,
    emdash({
      database: isCloudflare
        ? d1({ binding: "DB" })
        : sqlite({ url: databaseUrl }),
      storage: isCloudflare
        ? r2({ binding: "MEDIA" })
        : local({
            directory: uploadsDirectory,
            baseUrl: "/_emdash/api/media/file",
          }),
      ...(siteUrl ? { siteUrl } : {}),
      ...(previewUsesSystemFonts ? { fonts: false } : {}),
      // The host's read-only tools for agents, on EmDash's own MCP endpoint. Host code, not Registry plugins; each stays
      // off until an Administrator turns its tools on under Plugins (packages/host/README.md).
      plugins: [...emailPlugins, ...dinkusMcp()],
      ...(accessOptions ? { auth: access(accessOptions) } : {}),
      // On Cloudflare the Worker Loader runs the installed plugins; on Node the workerd runner does, and
      // astro dev hands them to Miniflare (EmDash's documented loop: build the plugin, run the site).
      ...(isCloudflare ? { sandboxRunner: cloudflareSandbox() } : pairedCommerce ? { sandboxRunner: "@emdash-cms/sandbox-workerd/sandbox" } : {}),
      ...(pairedCommerce ? { sandboxed: [pairedCommerce, ...pairedHost, ...(pairedReviews ? [pairedReviews] : []), ...(pairedCoupons ? [pairedCoupons] : []), ...(pairedTax ? [pairedTax] : [])] } : {}),
    }),
  ],
  vite: {
    cacheDir: viteCacheDir,
    define: commerceProfileDefine(process.env),
    optimizeDeps: {
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
      ],
    },
    server: {
      watch: {
        ignored: [
          "**/.artifacts/**",
          "**/.astro/**",
          "**/dist/**",
          "**/runs/**",
          "**/test-results/**",
        ],
      },
    },
    resolve: {
      alias: {
        "@dinkuskit/commerce/features/checkout": fileURLToPath(
          new URL(
            "./.artifacts/source-deps/commerce/src/features/checkout/index.ts",
            import.meta.url,
          ),
        ),
        "@dinkuskit/commerce/features/orders": fileURLToPath(
          new URL(
            "./.artifacts/source-deps/commerce/src/features/orders/index.ts",
            import.meta.url,
          ),
        ),
        "@dinkuskit/commerce/features/structured-data": fileURLToPath(
          new URL(
            "./.artifacts/source-deps/commerce/src/features/structured-data/index.ts",
            import.meta.url,
          ),
        ),
        "@dinkuskit/commerce/features/feeds": fileURLToPath(
          new URL(
            "./.artifacts/source-deps/commerce/src/features/feeds/index.ts",
            import.meta.url,
          ),
        ),
        "@dinkuskit/commerce/features/store-policies": fileURLToPath(
          new URL(
            "./.artifacts/source-deps/commerce/src/features/store-policies/index.ts",
            import.meta.url,
          ),
        ),
        "@dinkuskit/commerce/admin": fileURLToPath(
          new URL(
            "./.artifacts/source-deps/commerce/src/admin/native.ts",
            import.meta.url,
          ),
        ),
        "@dinkuskit/commerce": commerceEntry,
        "@dinkuskit/inventory": inventoryEntry,
      },
    },
  },
  devToolbar: { enabled: false },
});
