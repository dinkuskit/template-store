import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": fileURLToPath(
        new URL("./tests/mocks/cloudflare-workers.ts", import.meta.url),
      ),
      "@dinkuskit/commerce/features/checkout": fileURLToPath(
        new URL("./.artifacts/source-deps/commerce/src/features/checkout/index.ts", import.meta.url),
      ),
      "@dinkuskit/commerce/features/structured-data": fileURLToPath(
        new URL("./.artifacts/source-deps/commerce/src/features/structured-data/index.ts", import.meta.url),
      ),
      "@dinkuskit/commerce/features/feeds": fileURLToPath(
        new URL("./.artifacts/source-deps/commerce/src/features/feeds/index.ts", import.meta.url),
      ),
      "@dinkuskit/commerce/features/store-policies": fileURLToPath(
        new URL("./.artifacts/source-deps/commerce/src/features/store-policies/index.ts", import.meta.url),
      ),
      "@dinkuskit/commerce/features/orders": fileURLToPath(
        new URL("./.artifacts/source-deps/commerce/src/features/orders/index.ts", import.meta.url),
      ),
      // The release the playground runs (package.json dinkuskit.playgroundPlugins.commerce).
      "@dinkuskit/playground-commerce/features/checkout": fileURLToPath(
        new URL("./.artifacts/source-deps/playground-commerce/src/features/checkout/index.ts", import.meta.url),
      ),
      "@dinkuskit/playground-commerce": fileURLToPath(
        new URL("./.artifacts/source-deps/playground-commerce/src/index.ts", import.meta.url),
      ),
      "@dinkuskit/commerce": fileURLToPath(
        new URL("./.artifacts/source-deps/commerce/src/index.ts", import.meta.url),
      ),
      "@dinkuskit/inventory": fileURLToPath(
        new URL("./node_modules/@dinkuskit/inventory/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    projects: [
      { extends: true, test: { name: "store", include: ["tests/unit/**/*.test.ts"] } },
      // After the store's own tests: the first run builds real plugins, which would slow those past their time limits.
      { extends: true, test: { name: "host", include: ["packages/host/tests/**/*.test.ts"], sequence: { groupOrder: 1 } } },
    ],
    server: {
      deps: {
        inline: ["@astrojs/cloudflare", "@emdash-cms/cloudflare", "@dinkuskit/courier"],
      },
    },
  },
});
