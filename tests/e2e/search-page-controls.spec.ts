import { expect, test, type Locator } from "@playwright/test";
import { addPageProduct, sellProduct } from "./helpers/product-page";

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

// Published, unpriced product pages can rank ahead of a product that's on sale.
// The native form should still find that product without a browser script.
test("search looks past an entire page of published products that are off the shop", async ({ request, browser, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  const headers = { "X-EmDash-Request": "1" };
  const suffix = testInfo.project.name.includes("mobile") ? "mobile" : "desktop";
  const term = `saddlebag${suffix}`;
  const ids: string[] = [];
  const context = await browser.newContext({ baseURL, javaScriptEnabled: false });
  try {
    expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
    const targetSlug = `canvas-pouch-${suffix}`;
    const target = await sellProduct(request, {
      title: "Canvas pouch", sku: targetSlug.toUpperCase(), slug: targetSlug, regular: "29",
      data: { description: `Fits a ${term} with the included strap.` },
    });
    ids.push(target.pageId);
    for (let i = 1; i <= 20; i++) {
      const slug = `${term}-${i}`;
      const title = `${term} ${i}`;
      const created = await request.post("/_emdash/api/content/products", {
        headers, data: { slug, status: "draft", data: { title } },
      });
      expect(created.status(), await created.text()).toBe(201);
      const { id } = (await created.json()).data.item as { id: string };
      ids.push(id);
      await addPageProduct(request, id, { name: title, sku: slug.toUpperCase() });
      const published = await request.post(`/_emdash/api/content/products/${id}/publish`, { headers });
      expect(published.ok(), await published.text()).toBe(true);
    }
    const page = await context.newPage();
    await page.goto("/search");
    await page.locator("[data-search-form]").getByRole("searchbox").fill(term);
    await page.locator("[data-search-form]").getByRole("button").click();
    // With D13 look-ahead off on Option A, follow EmDash's Next results cursor past filtered-empty pages.
    for (let hop = 0; hop < 5; hop++) {
      if ((await page.locator("[data-search-result]").count()) > 0) break;
      const nextLink = page.getByRole("link", { name: "Next results" });
      if ((await nextLink.count()) === 0) break;
      await nextLink.click();
    }
    await expect(page.locator("[data-search-results-count]")).toHaveText("1 match");
    const result = page.locator("[data-search-result]");
    await expect(result).toHaveCount(1);
    const link = result.getByRole("link", { name: /Canvas pouch/ });
    await expect(link).toHaveAttribute("href", `/products/${targetSlug}`);
    await link.click();
    await expect(page.getByRole("heading", { name: "Canvas pouch", level: 1 })).toBeVisible();
    await expect(page.locator("[data-variant-price]")).toHaveText("$29.00");
  } finally {
    for (const id of ids.reverse()) await request.delete(`/_emdash/api/content/products/${id}`, { headers });
    await context.close();
  }
});
