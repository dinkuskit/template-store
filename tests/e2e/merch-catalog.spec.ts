import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const proofRoot = resolve("runs/merch-catalog-20260925/browser");

test("products are visible in the canonical category catalog", async ({ page, request }, testInfo) => {
  test.setTimeout(120_000);
  const root = resolve(proofRoot, testInfo.project.name);
  await mkdir(root, { recursive: true });
  expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);

  for (const missing of ["/products/not-published", "/categories/not-published"]) {
    const response = await page.goto(missing);
    expect(response?.status()).toBe(404);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("not found");
  }

  await page.goto("/proof");
  await expect(page.locator("[data-merch-catalog]")).toBeVisible();
  await expect(page.locator("[data-merch-catalog]")).not.toContainText(/catalog is unavailable/i);
  await expect(page.locator("[data-merch-item]")).not.toHaveCount(0);
  await expect(page.locator("[data-merch-item=everyday-tee] h4")).toHaveText("Everyday Tee");
  await expect(page.locator("[data-merch-item=canvas-cap] h4")).toHaveText("Canvas Cap");
  await expect(page.locator("[data-merch-source=preview]")).toHaveCount(3);
  await expect(page.locator("[data-merch-source=preview] [data-product-price]")).toHaveCount(0);
  await expect(page.locator("[data-merch-item=everyday-tee] [data-regular-price]")).toHaveText("$12.00");
  await expect(page.locator("[data-merch-item=canvas-cap] [data-sale-price]")).toHaveText("$10.00");
  await expect(page.locator("[data-merch-item=dinkus-template-unpriced-product]")).toHaveCount(0);
  await expect(page.locator("[data-merch-item=everyday-tee]")).toHaveAttribute("data-merch-source", "managed");
  await expect(page.locator("[data-merch-item=canvas-cap]")).toHaveAttribute("data-merch-source", "unmanaged");
  // Previously published Query Cards still address these files directly. Fresh
  // product entries must instead resolve their own Media Library references.
  for (const file of ["cap", "tee", "hoodie", "beanie"]) {
    const legacy = await request.get(`/merch/${file}.svg`, { maxRedirects: 0 });
    expect(legacy.status()).toBe(200);
    expect(legacy.headers()["content-type"]).toMatch(/^image\/svg\+xml/);
    expect(await legacy.text()).toContain("<svg");
  }
  const illustrations = page.locator("[data-merch-catalog] img[data-commerce-image][data-placeholder=false]");
  await expect(illustrations).toHaveCount(5);
  for (const image of await illustrations.all()) {
    await expect(image).toHaveAttribute("src", /^\/_emdash\/api\/media\/file\//);
    await image.scrollIntoViewIfNeeded();
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
  }
  await expect(page.locator("[data-merch-source=preview] a")).toHaveCount(3);
  await page.getByRole("navigation", { name: "Product categories" }).getByRole("link", { name: "Tees" }).click();
  await expect(page.locator("h1")).toHaveText("Tees");
  await expect(page.locator("[data-merch-item]")).toHaveCount(2);
  await expect(page.locator("[data-merch-catalog] h2")).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
  await page.screenshot({ path: resolve(root, "public-collection.png"), fullPage: true });
  await page.getByRole("link", { name: "View Everyday Tee details" }).click();
  await expect(page.locator("[data-product-page=everyday-tee] h1")).toHaveText("Everyday Tee");
  await expect(page.locator("[data-product-status]")).toHaveText("8 available");
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
  await expect(page.locator("[data-product-page] a[href*='checkout'], [data-product-page] a[href*='cart']")).toHaveCount(0);
  await page.screenshot({ path: resolve(root, "public-product.png"), fullPage: true });
  await page.getByRole("link", { name: "Back to Tees" }).click();
  await expect(page.locator("h1")).toHaveText("Tees");
  await page.getByRole("link", { name: "Catalog" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator("[data-integration-demos]")).toHaveCount(0);
  await page.goto("/proof");
  await expect(page.locator("[data-merch-catalog]")).toBeVisible();
  await page.getByRole("link", { name: "View Boxy Tee details" }).click();
  await expect(page.locator("[data-product-status]")).toHaveText("Preview only · not purchasable");
  await expect(page.locator("[data-product-page] a[href*='checkout'], [data-product-page] a[href*='cart']")).toHaveCount(0);
  await page.getByRole("link", { name: "Catalog" }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/proof");
  await page.getByRole("link", { name: "View Canvas Cap details" }).click();
  await expect(page.locator("[data-product-page=canvas-cap]")).toHaveAttribute("data-product-source", "unmanaged");
  await expect(page.locator("[data-product-status]")).toHaveText("In stock");
  await expect(page.locator("[data-product-page] [data-stock-value]")).toHaveCount(0);
  await page.screenshot({ path: resolve(root, "public-cap-product.png"), fullPage: true });
  await page.getByRole("link", { name: "Catalog" }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/proof");
  await page.getByRole("link", { name: "View availability for Everyday Tee" }).click();
  await expect(page).toHaveURL(/\/proof#managed-product$/);
  await expect(page.locator("#managed-product")).toBeFocused();
  await expect(page.locator("#managed-product h2")).toHaveText("Everyday Tee");
  await expect(page.locator("#managed-product [data-stock-value]")).toHaveText("8");
  const managedDetails = page.locator("#managed-product details");
  await expect(managedDetails).not.toHaveAttribute("open", "");
  await managedDetails.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(managedDetails).toHaveAttribute("open", "");
  await expect(page.locator("[data-inventory-sku]")).toHaveText("dinkus-inventory-sku-demo");
  await expect(page.locator("#managed-product .managed-product__provenance")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(managedDetails).not.toHaveAttribute("open", "");
  await page.getByRole("link", { name: "View availability for Canvas Cap" }).click();
  await expect(page).toHaveURL(/\/proof#unmanaged-product$/);
  await expect(page.locator("#unmanaged-product")).toBeFocused();
  await expect(page.locator("#unmanaged-product h2")).toHaveText("Canvas Cap");
  await expect(page.locator("[data-availability-label]")).toHaveText("In stock");
  const unmanagedDetails = page.locator("#unmanaged-product details");
  await expect(unmanagedDetails).not.toHaveAttribute("open", "");
  await unmanagedDetails.locator("summary").focus();
  await page.keyboard.press(" ");
  await expect(unmanagedDetails).toHaveAttribute("open", "");
  await expect(page.locator("[data-quantity-shown]")).toHaveText("never");
  await expect(page.locator("#unmanaged-product [data-stock-value]")).toHaveCount(0);
  await expect(page.locator("#unmanaged-product .unmanaged-product__provenance")).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(overflow).toBe(false);
  await page.screenshot({ path: resolve(root, "public-catalog.png"), fullPage: true });
  await writeFile(resolve(root, "assertions.json"), `${JSON.stringify({ project: testInfo.project.name, adminPath: "/_emdash/admin/content/products/everyday-tee", collections: ["Hats", "Hoodies", "Tees"], previewCount: 3, horizontalOverflow: overflow }, null, 2)}\n`);
});
