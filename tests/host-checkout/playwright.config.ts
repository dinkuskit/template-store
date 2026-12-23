import { defineConfig, devices } from "@playwright/test";

// Started by scripts/verify-host-checkout.mjs, which builds the store. Each file and size opens its own store.
export default defineConfig({
  testDir: ".",
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  reporter: process.env.CI ? [["github"], ["line"]] : [["line"]],
  outputDir: "../../test-results/host-checkout",
  use: { screenshot: "only-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "phone", use: { ...devices["Pixel 7"] } },
  ],
});
