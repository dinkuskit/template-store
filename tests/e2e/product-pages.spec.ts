import { expect, test } from "@playwright/test";
import { COMMERCE_ID } from "./helpers/product-page";

// Demo profile: seeded Commerce items get published product entries, Media Library
// images, and whole-card links from the home page.
test("clicking a home card lands on its product page with a Commerce price", async ({ page, request }) => {
  test.setTimeout(180_000);
  expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  await page.goto("/");
  const shirt = page.locator("a[data-product-link]", { hasText: "Dinkus Demo Heavyweight T-Shirt" });
  await expect.poll(async () => { await page.reload(); return shirt.count(); }, { timeout: 60_000 }).toBe(1);

  await expect(shirt.locator("[data-commerce-availability]")).toHaveText("In stock");
  await expect(page.locator('a[href="/products/demo-socks"] [data-commerce-availability]')).toHaveText("Out of stock");
  await expect(page.locator('a[href="/products/demo-hoodie"] [data-commerce-availability]')).toHaveText("In stock");
  await expect(page.locator('a[href="/products/demo-hoodie"] [data-commerce-availability]')).toHaveAttribute("data-commerce-availability", "in-stock");

  for (const card of await page.locator("a[data-product-link]").all()) {
    await expect(card).toHaveAttribute("href", /^\/products\/[a-z0-9-]+$/);
    await expect(card.locator("[data-add-to-cart]")).toHaveCount(0);
  }
  const demoCards = page.locator('a[data-product-link][href^="/products/demo-"]');
  await expect(demoCards).not.toHaveCount(0);
  for (const card of await demoCards.all()) {
    const image = card.locator("img[data-commerce-image][data-placeholder=false]");
    await expect(image).toHaveAttribute("src", /^\/_emdash\/api\/media\/file\//);
    await image.scrollIntoViewIfNeeded();
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await expect(card.locator("[data-commerce-image-placeholder]")).toHaveCount(0);
  }

  await shirt.click();
  await expect(page).toHaveURL(/\/products\/demo-shirt$/);
  await expect(page.locator("[data-product-page]")).toBeVisible();
  await expect(page.locator("[data-product-page] h1")).toHaveText("Dinkus Demo Heavyweight T-Shirt");
  await expect(page.locator("[data-product-price]")).toHaveText("$32.00");
  await expect(page.locator("[data-product-status]")).toHaveText("In stock");
  await expect(page.locator("[data-product-sku]")).toHaveText("SKU DEMO-HOSTED-SHIRT");
  await expect(page.locator(".product-detail img[data-commerce-image][data-placeholder=false]")).toBeVisible();
  await expect(page.locator('script[type="application/ld+json"]')).toHaveCount(1);
  const shirtJsonLd = JSON.parse(await page.locator('script[type="application/ld+json"]').textContent() ?? "");
  expect(shirtJsonLd["@type"]).toBe("Product");
  expect(shirtJsonLd.sku).toBe("DEMO-HOSTED-SHIRT");
  expect(shirtJsonLd.offers.price).toBe("32.00");
  expect(shirtJsonLd.offers.priceCurrency).toBe("USD");
  expect(shirtJsonLd.offers.availability).toBe("https://schema.org/InStock");

  // Sale price, sold-out state, and the size picker on their own pages.
  await page.goto("/products/demo-cap");
  await expect(page.locator("[data-product-price]")).toContainText("$24.00");
  await page.goto("/products/demo-socks");
  await expect(page.locator("[data-product-status]")).toHaveText("Out of stock");
  await expect(page.locator("[data-add-to-cart]")).toHaveCount(0);
  await page.goto("/products/demo-hoodie");
  // One Color picker, one Size picker and one Add to cart; the sold-out Black Large stays visible.
  await expect(page.locator("[data-product-from-price]")).toHaveCount(0);
  await expect(page.locator("[data-product-variants]")).toHaveCount(2);
  await expect(page.locator("[data-product-variants] legend")).toHaveText(["Color", "Size"]);
  await expect(page.getByLabel("Black")).toBeChecked();
  await expect(page.locator("[data-add-to-cart-batch]")).toHaveCount(0);
  await expect(page.getByLabel("Large")).toHaveAttribute("data-variant-sold-out", "true");
  await expect(page.locator("[data-variant-price]")).toHaveText("$56.00");
  const hoodieJsonLd = JSON.parse(await page.locator('script[type="application/ld+json"]').textContent() ?? "");
  const hoodieCanonical = await page.locator('link[rel="canonical"]').getAttribute("href");
  // Both the visible SKU and JSON-LD should name the member that Add to cart buys.
  const productId = await page.locator("[data-commerce-item]").getAttribute("data-commerce-item");
  const publicResponse = await request.get(`/_emdash/api/plugins/${COMMERCE_ID}/catalog/public/item?itemId=${encodeURIComponent(productId!)}`);
  expect(publicResponse.ok()).toBe(true);
  const publicBody = await publicResponse.json();
  expect(publicBody.data.image).toMatchObject({ id: expect.any(String), placeholder: false });
  const projectedMembers = publicBody.data.variants.members as { catalogItemId: string; sku?: string }[];
  const expectSelectedMetadata = async (price: string, availability: string) => {
    const selectedId = await page.locator("[data-add-to-cart]").getAttribute("data-add-to-cart");
    const member = projectedMembers.find(value => value.catalogItemId === selectedId);
    expect(member).toBeDefined();
    const jsonLd = JSON.parse(await page.locator('[data-product-jsonld]').textContent() ?? "");
    expect(jsonLd).toMatchObject({ "@type": "Product", url: hoodieCanonical });
    const sku = page.locator("[data-product-sku]");
    if (member!.sku) {
      await expect(sku).toHaveText(`SKU ${member!.sku}`);
      expect(jsonLd.sku).toBe(member!.sku);
      expect(jsonLd.offers).toMatchObject({ price, availability: `https://schema.org/${availability}`, url: hoodieCanonical });
    } else {
      // Commerce 0.8.0 lacks member SKU. Retain page facts without a misleading Offer.
      await expect(sku).toBeHidden();
      expect(jsonLd).not.toHaveProperty("sku");
      expect(jsonLd).not.toHaveProperty("offers");
    }
  };
  await expectSelectedMetadata("56.00", "InStock");
  await page.getByLabel("Medium").check();
  await expect(page.locator("[data-variant-price]")).toHaveText("$60.00");
  const hoodieAfterChange = JSON.parse(await page.locator('script[type="application/ld+json"]').textContent() ?? "");
  await expectSelectedMetadata("60.00", "InStock");
  expect(hoodieAfterChange.url).toBe(hoodieCanonical);
  await expect(page.locator('script[type="application/ld+json"]')).toHaveCount(1);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", hoodieCanonical ?? "");
  await page.getByLabel("Small").check();
  await expect(page.locator("[data-variant-price]")).toHaveText("$56.00");
  expect(JSON.parse(await page.locator('script[type="application/ld+json"]').textContent() ?? "")).toEqual(hoodieJsonLd);
  // Large is only sold out in Black.
  await page.getByLabel("Heather gray").check();
  await expect(page.getByLabel("Large")).toHaveAttribute("data-variant-sold-out", "false");
  await page.getByLabel("Large").check();
  await expect(page.locator("[data-variant-price]")).toHaveText("$60.00");
  await expect(page.locator("[data-product-status]")).toHaveText("In stock");
  await page.getByLabel("Black").check();
  await expect(page.locator("[data-product-status]")).toHaveText("Out of stock");
  await expectSelectedMetadata("60.00", "OutOfStock");
  await expect(page.locator("[data-add-to-cart]")).toBeDisabled();
  await page.getByLabel("Medium").check();
  await expect(page.locator("[data-variant-price]")).toHaveText("$60.00");
  const mediumId = await page.locator("[data-add-to-cart]").getAttribute("data-add-to-cart");
  await expect.poll(() => new URL(page.url()).searchParams.get("variant")).toBe(mediumId);
  await page.reload();
  await expect(page.getByLabel("Black")).toBeChecked();
  await expect(page.getByLabel("Medium")).toBeChecked();
  expect(new URL(page.url()).searchParams.get("variant")).toBe(mediumId);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", hoodieCanonical ?? "");
  expect(JSON.parse(await page.locator('script[type="application/ld+json"]').textContent() ?? "")).toEqual(hoodieAfterChange);
  await page.goto("/products/demo-hoodie");
  await expect(page.getByLabel("Black")).toBeChecked();
  await expect(page.getByLabel("Small")).toBeChecked();
  expect(JSON.parse(await page.locator('script[type="application/ld+json"]').textContent() ?? "")).toEqual(hoodieJsonLd);
});
