import { expect, test, type Locator } from "@playwright/test";

async function expectTarget(control: Locator) {
  const box = await control.boundingBox();
  expect(box).not.toBeNull();
  expect.soft(box!.width).toBeGreaterThanOrEqual(44);
  expect.soft(box!.height).toBeGreaterThanOrEqual(44);
}

async function expectFocusRing(control: Locator) {
  await expect(control).toBeFocused();
  await expect.soft(control).toHaveCSS("outline-style", "solid");
  await expect.soft(control).toHaveCSS("outline-width", "3px");
}

for (const theme of ["light", "dark"]) {
  test(`search controls are reachable and visibly focused (${theme})`, async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "dinkus_theme", value: theme, url: baseURL! }]);
    await page.goto("/search?q=Everyday");
    await expect(page.locator("html")).toHaveCSS("color-scheme", theme);
    await expect(page.locator('[data-search-result="everyday-tee"]')).toBeVisible();
    const form = page.locator("[data-search-form]");
    const input = form.getByRole("searchbox");
    const submit = form.getByRole("button");
    const live = page.locator("emdash-live-search");
    const liveInput = live.getByRole("searchbox");
    for (const control of [input, submit, liveInput]) await expectTarget(control);

    await submit.focus();
    await page.keyboard.press("Shift+Tab");
    await expectFocusRing(input);
    await page.keyboard.press("Tab");
    await expectFocusRing(submit);
    await page.keyboard.press("Tab");
    await expectFocusRing(liveInput);

    // The default SDK searches the seeded storefront and hands focus to its
    // real result links. The template only styles those links, not the keys.
    await liveInput.fill("tee");
    const results = live.locator(".emdash-live-search-result");
    await expect(live.locator('a[href="/products/everyday-tee"]')).toBeVisible();
    await expect.poll(() => results.count()).toBeGreaterThan(1);
    await page.keyboard.press("ArrowDown");
    await expectFocusRing(results.nth(0));
    await page.keyboard.press("ArrowDown");
    await expectFocusRing(results.nth(1));
    await expectTarget(results.nth(1));
    await page.keyboard.press("Escape");
    await expect(liveInput).toBeFocused();
    await expect(results.first()).toBeHidden();
  });
}

test("native search still shows results without script and fits a long no-match query", async ({ browser, baseURL, page: originalPage }) => {
  const context = await browser.newContext({ baseURL, viewport: originalPage.viewportSize()!, javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    await page.goto("/search");
    const input = page.locator("[data-search-form]").getByRole("searchbox");
    await input.fill("Everyday");
    await input.press("Enter");
    await expect(page).toHaveURL(/\/search\?q=Everyday$/);
    await expect(page.locator('[data-search-result="everyday-tee"]')).toBeVisible();
    const longQuery = "unbroken".repeat(15);
    await input.fill(longQuery);
    await input.press("Enter");
    await expect(page.locator("[data-search-empty]")).toContainText(longQuery);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  } finally {
    await context.close();
  }
});
