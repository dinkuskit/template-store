import { expect, test } from "@playwright/test";

import { installBrowserEgressGuard, isDinkusKitUrl } from "../lib/egress-guard.mjs";

test("browser egress guard matches apex and subdomains case-insensitively", ({}, testInfo) => {
  expect(isDinkusKitUrl("https://dinkuskit.com/path")).toBe(true);
  expect(isDinkusKitUrl("http://API.DINKUSKIT.COM/path")).toBe(true);
  expect(isDinkusKitUrl("https://example.com/dinkuskit.com")).toBe(false);
  expect(testInfo.project.name).toMatch(/^chromium-/u);
});

test("merchant storefront visits trigger zero dinkuskit.com browser requests", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL });
  const guard = installBrowserEgressGuard(context);
  const page = await context.newPage();
  try {
    await page.goto("/");
    await expect(page.locator("body")).toBeVisible();
    const firstProduct = page.locator('a[href^="/products/"]').first();
    if (await firstProduct.count()) {
      await firstProduct.click();
      await page.waitForURL(/\/products\//u);
    }
    guard.assertClean();
  } finally {
    await context.close();
  }
});

test("browser egress guard catches direct fetch, redirect, and failed requests", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL });
  const guard = installBrowserEgressGuard(context);
  const page = await context.newPage();
  try {
    await page.goto("data:text/html,<body>egress negative control</body>");
    await context.route("https://dinkuskit.com/direct", (route) => route.abort("failed").catch(() => undefined));
    await page.evaluate(async () => {
      await fetch("https://dinkuskit.com/direct").catch(() => undefined);
    }).catch(() => undefined);
    await context.route("https://dinkuskit.com/redirect", (route) =>
      route.fulfill({ status: 302, headers: { location: "https://api.dinkuskit.com/landing" }, body: "" }));
    await context.route("https://api.dinkuskit.com/**", (route) => route.abort("failed").catch(() => undefined));
    await page.goto("https://dinkuskit.com/redirect").catch(() => undefined);
    await page.goto("https://api.dinkuskit.com/failed").catch(() => undefined);
    await context.unrouteAll({ behavior: "ignoreErrors" });

    expect(guard.violations.some((v) => v.includes("https://dinkuskit.com/direct"))).toBe(true);
    expect(guard.violations.some((v) => v.includes("https://api.dinkuskit.com/landing"))).toBe(true);
    expect(guard.violations.some((v) => v.startsWith("requestfailed:") && v.includes("https://api.dinkuskit.com/failed"))).toBe(true);
    expect(() => guard.assertClean()).toThrow(/zero-dinkuskit-egress/u);
  } finally {
    await context.close();
  }
});
