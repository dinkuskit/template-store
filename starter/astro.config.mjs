import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { fileURLToPath } from "node:url";
import cloudflare from "@astrojs/cloudflare";
import { cacheCloudflare } from "@astrojs/cloudflare/cache";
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
import { pairedCommerceDescriptor, pairedCommerceRuntimeId, resolvePairedCommerceDir } from "./scripts/lib/paired-commerce.mjs";
import { PAIRED_REVIEWS_DIR_ENV, pairedReviewsDescriptor, resolvePairedReviewsDir } from "./scripts/lib/paired-reviews.mjs";
import { pairedCouponsDescriptor, resolvePairedCouponsDir } from "./scripts/lib/paired-coupons.mjs";
import { pairedHostPlugins } from "./scripts/lib/paired-host-plugins.mjs";
import { pairedTaxDescriptor, resolvePairedTaxDir } from "./scripts/lib/paired-tax.mjs";
import { loadStoreEnv } from "./scripts/lib/store-env.mjs";
import { commerceProfileDefine } from "./src/features/commerce-profile/profiles.mjs";
import { storeCloudflareEmail, storeEmailFrom } from "./src/features/store-email/sender.mjs";

loadStoreEnv(import.meta.dirname);

const isCloudflare =
  process.env.DINKUS_HOSTING_PROFILE === "cloudflare" ||
  process.env.ASTRO_ADAPTER === "cloudflare";

// The CI Node preview crawl checks routes, not the admin's web font.
const previewUsesSystemFonts = !isCloudflare && process.env.DINKUS_VERIFY_SYSTEM_FONTS === "1";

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
// The Node adapter stores sessions in Astro's cache, independently of Vite.
const laneSlot = artifactSlotMatch?.[1]?.match(/^(?:e2e(?:-shipping)?|built-unknown-fallback)-lane-[12]$/u)?.[0];

// The admin's browser code comes from the installed packages, which can be in a folder above the store. `astro dev`
// serves nothing outside the folders named here.
const packagesDir = realpathSync(fileURLToPath(import.meta.resolve("astro/package.json"))).split(`${sep}node_modules${sep}`)[0];

const siteUrl = process.env.EMDASH_SITE_URL?.trim() || undefined;
// A Cloudflare store sends from its own address through Cloudflare (store-email-sender-20261122); EmDash picks it on
// its own, and SMTP waits in Settings > Email. A Node store starts on SMTP.
const emailPlugins = isCloudflare ? [storeCloudflareEmail(storeEmailFrom(process.env, siteUrl))] : [];

// Commerce runs one build, the Registry (sandboxed) one, everywhere (template-one-build-registry-20261031).
// The native copy's development profile is gone with it.
if (process.env.DINKUS_CATALOG_PROFILE === "native-development") {
  throw new Error(
    "DINKUS_CATALOG_PROFILE=native-development is retired: the store runs Commerce's Registry build " +
    "(the npm release package.json pins, or DINKUS_PAIRED_COMMERCE_DIR for a Commerce checkout you are building). Unset it.",
  );
}
// Node and Cloudflare mount pinned npm plugins or named builds. Registry installs opt out via an empty DINKUS_PAIRED_COMMERCE_DIR.
const pairedCommerceDir = resolvePairedCommerceDir(process.env);
const pairedCommerce = pairedCommerceDir
  ? await pairedCommerceDescriptor(pairedCommerceDir, pairedCommerceRuntimeId(process.env))
  : undefined;
// Reviews normally installs from the Registry. Local proofs can name a paired build.
const pairedReviewsDir = pairedCommerce && !isCloudflare && process.env[PAIRED_REVIEWS_DIR_ENV]?.trim()
  ? resolvePairedReviewsDir(process.env)
  : null;
const pairedReviews = pairedReviewsDir ? await pairedReviewsDescriptor(pairedReviewsDir) : undefined;
// Local proofs may also supply paired Coupons and Tax builds.
const pairedCouponsDir = pairedCommerce && !isCloudflare ? resolvePairedCouponsDir(process.env) : null;
const pairedCoupons = pairedCouponsDir ? await pairedCouponsDescriptor(pairedCouponsDir) : undefined;
const pairedTaxDir = pairedCommerce && !isCloudflare ? resolvePairedTaxDir(process.env) : null;
const pairedTax = pairedTaxDir ? await pairedTaxDescriptor(pairedTaxDir) : undefined;
// Commerce includes Payments and Email, plus Ship when paired.
const pairedHost = pairedCommerce ? await pairedHostPlugins(process.env) : [];
const accessOptions = selectedRegistryAccessOptions(process.env);

// The store has no default Wrangler file: the demo Worker's wrangler.jsonc was retired with the hosted demo
// (hosted-demo-retired-20261031). A Cloudflare build names its config, which pnpm run build:registry writes.
const wranglerConfig = process.env.DINKUS_WRANGLER_CONFIG?.trim() || undefined;
if (isCloudflare && !wranglerConfig) {
  throw new Error(
    "A Cloudflare build needs DINKUS_WRANGLER_CONFIG; use pnpm run build:registry " +
    "(docs/registry-git-build.md). The demo Worker's wrangler.jsonc is retired.",
  );
}

// EmDash 1.8.0's sandbox() still only reads the default Wrangler file. Keep a
// dedicated deployment's runner aligned with the adapter's selected config, and
// refuse to build a Worker that mounts plugins without the Worker Loader it needs.
function cloudflareSandbox() {
  const configPath = wranglerConfig;
  const config = unstable_readConfig({
    config: configPath,
    ...(process.env.CLOUDFLARE_ENV ? { env: process.env.CLOUDFLARE_ENV } : {}),
  }, { hideWarnings: true });
  if (!config.worker_loaders?.some(({ binding }) => binding === "LOADER")) {
    if (pairedCommerce) throw new Error(`${configPath} must bind LOADER (worker_loaders) to run the store's plugins.`);
    throw new Error("The selected Cloudflare config must provide LOADER for Registry plugins.");
  }
  // Every Cloudflare host of the installed Commerce gets the Registry profile's subrequest budget
  // (registry-sandbox-budget-002), including one that mounts the paired build.
  return selectedRegistrySandboxRunner(process.env) ?? (pairedCommerce ? registrySandboxRunner() : sandbox());
}

/** The owner's health check and authenticated inventory workbench, among EmDash's admin routes so EmDash signs the person in. */
const storeHealthRoute = {
  name: "dinkus-store-health",
  hooks: {
    "astro:config:setup": ({ injectRoute }) => {
      injectRoute({
        pattern: "/_emdash/api/dinkus/health",
        entrypoint: "./src/features/store-host/health.ts",
        prerender: false,
      });
      injectRoute({
        pattern: "/_emdash/admin/inventory",
        entrypoint: "./src/admin/inventory/page.astro",
        prerender: false,
      });
      injectRoute({
        pattern: "/_emdash/api/dinkus/inventory/[...path]",
        entrypoint: "./src/admin/inventory/api.ts",
        prerender: false,
      });
    },
  },
};

export default defineConfig({
  ...(laneSlot ? { cacheDir: `.artifacts/${laneSlot}/astro-cache` } : {}),
  output: "server",
  trailingSlash: "never",
  adapter: isCloudflare
    ? cloudflare({ configPath: wranglerConfig })
    : node({ mode: "standalone" }),
  // Cloudflare keeps the pages src/features/page-caching shares, and EmDash clears them when their content is published.
  // The adapter turns the Worker's cache on for it; "cache": { "enabled": false } in the Wrangler config keeps it off.
  ...(isCloudflare ? { cache: { provider: cacheCloudflare() } } : {}),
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
      // off until an Administrator turns its tools on under Plugins (the @dinkuskit/host README).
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
        // Prebundle EmDash's inline editor imports together so ProseMirror has one plugin registry.
        ...[
          "core", "extension-code-block-lowlight", "extension-placeholder", "extension-typography",
          "pm/commands", "pm/model", "pm/schema-list", "pm/state", "pm/transform",
          "react", "react/menus", "suggestion",
        ].map(name => `emdash > @tiptap/${name}`),
      ],
    },
    server: {
      fs: { allow: [import.meta.dirname, packagesDir] },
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
  },
  devToolbar: { enabled: false },
});
