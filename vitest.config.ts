import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const deployProofs = [
  "tests/unit/deploy-build.test.ts",
  "tests/unit/deploy-first-admin.test.ts",
  "tests/unit/deploy-wrangler.test.ts",
];

export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": fileURLToPath(
        new URL("./tests/mocks/cloudflare-workers.ts", import.meta.url),
      ),
      // The release the playground runs (package.json dinkuskit.playgroundPlugins.commerce).
      "@dinkuskit/playground-commerce/features/checkout": fileURLToPath(
        new URL("./.artifacts/source-deps/playground-commerce/src/features/checkout/index.ts", import.meta.url),
      ),
      "@dinkuskit/playground-commerce": fileURLToPath(
        new URL("./.artifacts/source-deps/playground-commerce/src/index.ts", import.meta.url),
      ),
      "@dinkuskit/inventory": fileURLToPath(
        new URL("./node_modules/@dinkuskit/inventory/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    // Too many simultaneous EmDash imports can starve the short SQLite and loader tests.
    maxWorkers: Math.min(8, Math.max(1, availableParallelism() - 1)),
    projects: [
      {
        extends: true,
        test: { name: "store", include: ["tests/unit/**/*.test.ts"], exclude: deployProofs },
      },
      {
        extends: true,
        test: { name: "host-unit", include: ["packages/host/tests/unit/**/*.test.ts"] },
      },
      {
        extends: true,
        test: {
          name: "runtime",
          include: [...deployProofs, "packages/host/tests/integration/**/*.test.ts"],
          // A cold plugin build can push the fast tests past their time limits in an unfiltered run.
          sequence: { groupOrder: 1 },
        },
      },
    ],
    server: {
      deps: {
        inline: ["@astrojs/cloudflare", "@emdash-cms/cloudflare", "@dinkuskit/courier"],
      },
    },
  },
});
