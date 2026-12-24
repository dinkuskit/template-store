import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import store from "../../starter/astro.config.mjs";
import { overlayFolders, storeOverlay } from "../overlay.mjs";

// The merchant's store (starter/) as this repository's tests run it: with /proof, which shows its Commerce catalog beside
// @dinkuskit/inventory, and the routes a test changes that stock through. A merchant's store has neither, and no
// @dinkuskit/inventory, which npm doesn't have yet.
//
// Run it from the repository root. A folder the store's config names is kept there, one per test server.
const repository = resolve(import.meta.dirname, "../..");

export default {
  ...store,
  ...overlayFolders,
  // A test server of its own keeps its own sessions; the Node adapter stores them in Astro's cache.
  ...(store.cacheDir ? { cacheDir: join(repository, store.cacheDir) } : {}),
  integrations: [
    ...store.integrations,
    storeOverlay({ name: "dinkus-proof", dir: import.meta.dirname, middleware: "src/store-middleware.ts" }),
  ],
  vite: {
    ...store.vite,
    cacheDir: join(repository, store.vite.cacheDir),
    resolve: {
      alias: { "@dinkuskit/inventory": fileURLToPath(new URL("../../node_modules/@dinkuskit/inventory/src/index.ts", import.meta.url)) },
    },
  },
};
