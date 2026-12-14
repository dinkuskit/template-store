import { expect, test } from "@playwright/test";

import { seedPaidOrders } from "./helpers/paid-orders";
import { addPageProduct, catalogOp, sellProduct } from "./helpers/product-page";

test.describe.configure({ timeout: 180_000 });

test.beforeEach(async ({ request }) => {
  // Only the merchant API fixture signs in. The shopper's page has its own context.
  await expect(await request.get("/_emdash/api/auth/dev-bypass?redirect=/")).toBeOK();
});

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("volume links select the priced size and show a certificate only for its SKU", async ({ page, request }, testInfo) => {
    const sku = `VOLUME-${testInfo.project.name}`.toUpperCase();
    const slug = sku.toLowerCase();
    const title = "Citrus concentrate";
    const headers = { "X-EmDash-Request": "1" };
    const created = await request.post("/_emdash/api/content/products", { headers, data: { slug, data: {
      title, visual_label: "Concentrate",
      details: [{
        _type: "spec_table", _version: 1, _key: "coa-medium", heading: "COA: 500ml",
        rows: [
          { label: "SKU", value: `${sku}-500` },
          { label: "Batch", value: "C-500" },
          { label: "Test date", value: "2026-11-02" },
          { label: "Report", value: "/reports/C-500.pdf" },
        ],
      }],
    } } });
    await expect(created).toBeOK();
    const entry = (await created.json()).data;
    const pageId: string = (entry.item ?? entry).id;
    const productId = await addPageProduct(request, pageId, { name: title, sku });
    const { product } = await catalogOp<{ product: { members: { catalogItemId: string }[] } }>(request, {
      op: "option", productId, optionId: "volume", optionLabel: "Volume", values: [
        { valueId: "small", label: "250ml", member: { catalogItemId: productId, fulfillment: "physical" } },
        { valueId: "medium", label: "500ml", member: { commandId: `${sku}-500`, sku: `${sku}-500`, name: title, fulfillment: "physical" } },
        { valueId: "large", label: "1l", member: { commandId: `${sku}-1L`, sku: `${sku}-1L`, name: title, fulfillment: "physical" } },
      ],
    });
    expect(product.members).toHaveLength(3);
    const [small, medium, large] = product.members.map(member => member.catalogItemId);
    for (const [catalogItemId, regular, stockStatus] of [[small, "10", "in-stock"], [medium, "15", "in-stock"], [large, "20", "out-of-stock"]]) {
      const saved = await catalogOp<{ saved: boolean }>(request, { op: "prices", productId, catalogItemId, regular, sale: "", stockStatus });
      expect(saved.saved).toBe(true);
    }
    await expect(await request.post(`/_emdash/api/content/products/${pageId}/publish`, { headers })).toBeOK();

    await page.goto(`/products/${slug}`);
    const ladder = page.getByRole("region", { name: "Volume pricing" });
    const halfLitre = ladder.getByRole("link", { name: /500ml/ });
    const litre = ladder.getByRole("link", { name: /1l/ });
    // $10/250ml, $15/500ml, $20/1000ml. The cheapest per ml is not buyable.
    await expect(ladder.locator("[data-volume-tier-unit]")).toHaveText(["$0.04/ml", "$0.03/ml", "$0.02/ml"]);
    await expect(halfLitre).toContainText("Save 25%");
    await expect(halfLitre).toContainText("Best value");
    await expect(litre).toContainText("Sold out");
    await expect(litre).not.toContainText("Best value");

    await halfLitre.click();
    await expect(page.getByLabel("Product option")).toHaveValue(medium!);
    await expect(halfLitre).toHaveAttribute("aria-current", "true");
    await expect(page.locator("[data-variant-price]")).toHaveText("$15.00");
    await expect(page.locator("[data-add-to-cart]")).toBeEnabled();
    const badge = page.locator("[data-coa-badge]");
    await expect(badge.getByText("Lot C-500", { exact: true })).toBeVisible();
    await expect(badge.getByRole("link", { name: /View COA/ })).toHaveAttribute("href", "/reports/C-500.pdf");
    await badge.getByText("Batch details").click();
    await expect(badge.getByText("November 2, 2026")).toBeVisible();

    await litre.click();
    await expect(page.getByLabel("Product option")).toHaveValue(large!);
    await expect(litre).toHaveAttribute("aria-current", "true");
    await expect(halfLitre).not.toHaveAttribute("aria-current", "true");
    await expect(page.locator("[data-variant-price]")).toHaveText("$20.00");
    await expect(page.locator("[data-add-to-cart]")).toBeDisabled();
    // The merchant's table is still published, but there is no general lot to fall back to.
    await expect(page.locator("[data-product-details]")).toContainText("C-500");
    await expect(badge).toBeHidden();
  });
});

test("reordering keeps an unrelated cart line and removing it reverses free shipping by one cent", async ({ page, request }, testInfo) => {
  const tag = testInfo.project.name;
  const sample = await sellProduct(request, { title: "Penny sample", sku: `SAMPLE-${tag}`, regular: "0.01" });
  const box = await sellProduct(request, { title: "Tea box", sku: `BOX-${tag}`, regular: "25" });
  const refill = await sellProduct(request, { title: "Tea refill", sku: `REFILL-${tag}`, regular: "24.99", status: "available-on-backorder" });
  const number = testInfo.project.use.isMobile ? 8102 : 8101;
  const email = `refill.${tag}@example.test`;
  seedPaidOrders([{
    id: `ord-refill-${tag}`, number, email, name: "Casey Shopper", lines: [
      { catalogItemId: box.itemId, quantity: 2, name: "Tea box", unitMinor: "3000" },
      { catalogItemId: refill.itemId, quantity: 1, name: "Tea refill", unitMinor: "2499" },
    ],
  }]);

  await page.goto(`/products/sample-${tag}`);
  await page.locator("[data-add-to-cart]").click();
  await expect(page.locator("[data-add-to-cart-status]")).toHaveText("Added to your cart.");
  await page.goto("/track-order");
  await page.getByLabel("Order number").fill(String(number));
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Find order" }).click();

  // The estimate is just the order at today's prices: 2 × $25 + $24.99, not the $84.99 paid.
  const card = page.getByRole("region", { name: "Order it again" });
  await expect(card.locator(`[data-reorder-line="${box.itemId}"]`)).toContainText("Now $25.00, down $5.00 each");
  await expect(card.locator(`[data-reorder-line="${refill.itemId}"]`)).toContainText("Available on backorder");
  await expect(card.locator("[data-reorder-estimate]")).toContainText("$74.99");
  await card.getByRole("button", { name: "Add all 2 items to cart" }).click();

  const quantity = (id: string) => page.locator(`[data-guest-cart-qty="${id}"]`);
  await expect(quantity(box.itemId)).toHaveValue("2");
  await expect(quantity(refill.itemId)).toHaveValue("1");
  await expect(quantity(sample.itemId)).toHaveValue("1");
  const subtotal = page.locator("[data-guest-cart-subtotal-amount]");
  const message = page.locator("[data-free-shipping-message]");
  const bar = page.getByRole("progressbar", { name: "Progress to free shipping" });
  await expect(subtotal).toHaveText("$75.00");
  await expect(message).toHaveText("Free Shipping unlocked");
  await expect(bar).toHaveAttribute("aria-valuenow", "100");
  await expect(bar).toHaveAttribute("aria-valuetext", "Free Shipping unlocked");

  await page.getByRole("button", { name: "Remove Penny sample" }).click();
  await expect(quantity(sample.itemId)).toHaveCount(0);
  await expect(subtotal).toHaveText("$74.99");
  await expect(message).toHaveText("$0.01 away from Free Shipping");
  await expect(bar).toHaveAttribute("aria-valuenow", "99");
  await expect(bar).toHaveAttribute("aria-valuetext", "$0.01 away from Free Shipping");
});
