import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import { playgroundDatabase } from "@emdash-cms/cloudflare";
import { defineConfig } from "astro/config";
import emdash from "emdash/astro";
import { overlayFolders, storeOverlay } from "../overlay.mjs";
import { pairedCommerceProfile, playgroundCommercePin } from "../../scripts/lib/playground-commerce.mjs";
import { commerceProfileDefine } from "../../starter/src/features/commerce-profile/profiles.mjs";
import { playgroundPluginManifest, playgroundRegistryPlugins } from "./src/features/playground-plugins/registry-plugins.mjs";

// The playground is the merchant's store (starter/) with this folder's pages, middleware and files on top of it
// (../overlay.mjs), one store for every visitor.
//
// The playground runs a released Commerce's Registry build, the one build Commerce keeps
// (template-one-build-registry-20261031), inside each visitor's store beside
// Payments and Ship (package.json dinkuskit.playgroundPlugins), and seeds the synthetic demo catalog through Commerce's own
// routes. Its pretend DinkusKit connects Commerce and hands it the playground's
// checkout settings; sandbox checkout stays closed unless DINKUS_CHECKOUT_ENABLED="1"
// and the Payments env and the trusted return origin (EMDASH_SITE_URL) are present.

// The Commerce package the pin is (a release is the stable package), as the store's own config chooses it.
process.env.DINKUS_COMMERCE_PROFILE ??= pairedCommerceProfile(playgroundCommercePin());

/** The source of that release, as `pnpm prepare:sources` fetched it. */
const commerceSource = (file) => fileURLToPath(new URL(`../../.artifacts/source-deps/playground-commerce/src/${file}`, import.meta.url));
const tourEntry = fileURLToPath(
  new URL("./src/features/playground-tour/tour-plugin.ts", import.meta.url),
);
const mailEntry = fileURLToPath(
  new URL("./src/features/playground-plugins/mail-plugin.ts", import.meta.url),
);

export default defineConfig({
  ...overlayFolders,
  output: "server",
  trailingSlash: "never",
  adapter: cloudflare({
    configPath: resolve(import.meta.dirname, process.env.DINKUS_PLAYGROUND_WRANGLER_CONFIG ?? "wrangler.playground.jsonc"),
  }),
  integrations: [
    react(),
    emdash({
      database: playgroundDatabase({ binding: "PLAYGROUND_DB" }),
      storage: {
        entrypoint: fileURLToPath(new URL("./src/features/playground/storage.ts", import.meta.url)),
        config: {},
      },
      // EmDash creates one SQLite-backed DO and anonymous admin per visitor.
      playground: {
        middlewareEntrypoint: fileURLToPath(new URL("./src/playground-middleware.ts", import.meta.url)),
      },
      plugins: [
        // Playground-only tour: a card on the admin dashboard and its own admin page.
        {
          id: "dinkus-playground-tour",
          version: "1.0.0",
          entrypoint: tourEntry,
          adminWidgets: [{ id: "tour", size: "full", title: "Playground tour" }],
          adminPages: [{ path: "/tour", label: "Playground tour", icon: "compass" }],
        },
        // The playground's email provider: Commerce emails a shopper's sign-in code through it.
        { id: "dinkus-playground-mail", version: "1.0.0", entrypoint: mailEntry },
        // Commerce, Payments and Ship: their Registry bundles, run inside the
        // visitor's own store. EmDash's sandbox saves plugin data only to a
        // regular store database, never to a playground visitor's store.
        ...playgroundRegistryPlugins(),
      ],
    }),
    // After emdash(), so that the visitor's database is open by the time this overlay's middleware runs.
    storeOverlay({
      name: "dinkus-playground",
      dir: import.meta.dirname,
      middleware: "src/store-middleware.ts",
      // The tour's card, where the shop's header has a place for a demo's guide (store-shell/StoreHeader.astro).
      slots: { "src/features/store-shell/DemoGuide.astro": "src/features/playground-tour/PlaygroundGuide.astro" },
    }),
  ],
  vite: {
    cacheDir: resolve(import.meta.dirname, "../../node_modules/.vite"),
    define: {
      ...commerceProfileDefine(process.env),
      // The seed builds the installed Commerce's storage indexes from its own Registry manifest.
      __PLAYGROUND_COMMERCE_STORAGE__: JSON.stringify(playgroundPluginManifest("commerce").storage ?? {}),
    },
    resolve: {
      alias: {
        "@dinkuskit/commerce/features/checkout": commerceSource("features/checkout/index.ts"),
        "@dinkuskit/commerce/features/orders": commerceSource("features/orders/index.ts"),
        "@dinkuskit/commerce/features/structured-data": commerceSource("features/structured-data/index.ts"),
        "@dinkuskit/commerce/features/feeds": commerceSource("features/feeds/index.ts"),
        "@dinkuskit/commerce/features/store-policies": commerceSource("features/store-policies/index.ts"),
        "@dinkuskit/commerce/admin": commerceSource("admin/native.ts"),
        "@dinkuskit/commerce": commerceSource("index.ts"),
      },
    },
  },
  devToolbar: { enabled: false },
});
