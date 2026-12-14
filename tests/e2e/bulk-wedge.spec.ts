import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import { catalogOp, COMMERCE_SKU_INDEX, sellProduct } from "./helpers/product-page";
import { seedPaidOrders } from "./helpers/paid-orders";

// The bulk pieces (src/features/bulk-wedge) in the proof store, which sets a $75.00 free-shipping amount and a
// wholesale quote address (scripts/lib/offline-e2e-environment.mjs). Every expected number below is worked by
// hand from the prices the test sets, not read back from the page.
const proofRoot = resolve("runs/bulk-wedge-20261213/browser");
const headers = { "X-EmDash-Request": "1" };

async function signInMerchant(request: APIRequestContext) {
  expect((await request.get("/_emdash/api/auth/dev-bypass?redirect=/")).ok()).toBe(true);
  // The installed Commerce builds its unique indexes on a fresh store's first requests.
  await expect.poll(() => execFileSync("sqlite3", [".artifacts/e2e/content.db",
    "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'uidx_plugin_%'",
  ], { encoding: "utf8" }), { timeout: 90_000 }).toContain(COMMERCE_SKU_INDEX);
}

const noSidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test("a product sold in pack sizes shows its volume pricing ladder and the picked size's certificate of analysis", async ({ browser, request }, testInfo) => {
  test.setTimeout(180_000);
  const root = resolve(proofRoot, testInfo.project.name);
  await mkdir(root, { recursive: true });
  await signInMerchant(request);

  const sku = `BULK-${testInfo.project.name}`.replaceAll(/[^A-Za-z0-9]+/g, "-").toUpperCase();
  const slug = sku.toLowerCase();
  const table = (key: string, rows: [string, string][]) => ({ _type: "spec_table", _version: 1, _key: key, heading: "Certificate of analysis",
    rows: rows.map(([label, value]) => ({ label, value })) });
  const created = await request.post("/_emdash/api/content/products", { headers, data: { slug, data: {
    title: "Bulk isolate", visual_label: "Isolate",
    details: [
      // The general lot: its report is a script address, which must never become a link.
      table("coa-general", [["Lot", "ISO-2611-A"], ["Tested", "2026-11-03"], ["Purity", "99.2%"], ["Lab", "North Ridge Labs"], ["Report", "javascript:alert(1)"]]),
      // The 100g size's own lot, matched by its SKU. Its report address is as long as a lab's usually is, and
      // the Specification table that also shows it must wrap it on a phone.
      table("coa-100g", [["Lot", "ISO-2611-C"], ["Tested", "2026-11-17"], ["Purity", "99.6%"], ["Lab", "North Ridge Labs"],
        ["Report", "https://labs.example.test/certificates/2026/north-ridge-labs/ISO-2611-C.pdf"], ["SKU", `${sku}-100G`]]),
    ],
  } } });
  expect(created.ok(), await created.text()).toBe(true);
  const entry = (await created.json()).data;
  const pageId: string = (entry.item ?? entry).id;

  const { catalogItemId: first } = await catalogOp<{ catalogItemId: string }>(request, { op: "create", commandId: sku, entryId: pageId, name: "Bulk isolate", sku });
  const sizes = [
    { valueId: "g5", label: "5g", regular: "40", stockStatus: "in-stock" },
    { valueId: "g25", label: "25g", regular: "150", stockStatus: "in-stock" },
    { valueId: "g100", label: "100g", regular: "450", stockStatus: "in-stock" },
    { valueId: "g500", label: "500g", regular: "1500", stockStatus: "out-of-stock" },
    { valueId: "kg1", label: "1kg", regular: "2000", stockStatus: "in-stock" },
  ];
  const choice = await catalogOp<{ product: { members: { catalogItemId: string }[] } }>(request, {
    op: "option", productId: first, optionId: "weight", optionLabel: "Weight", values: sizes.map((size, index) => ({
      valueId: size.valueId, label: size.label,
      member: index === 0
        ? { catalogItemId: first, fulfillment: "physical" }
        : { commandId: `${sku}-${size.label}`, name: "Bulk isolate", sku: `${sku}-${size.label.toUpperCase()}`, fulfillment: "physical" },
    })),
  });
  const ids = choice.product.members.map((member) => member.catalogItemId);
  expect(ids).toHaveLength(sizes.length);
  for (const [index, size] of sizes.entries()) {
    const saved = await catalogOp<{ saved: boolean }>(request, { op: "prices", catalogItemId: ids[index], productId: first, regular: size.regular, sale: "", stockStatus: size.stockStatus });
    expect(saved.saved).toBe(true);
  }
  expect((await request.post(`/_emdash/api/content/products/${pageId}/publish`, { headers })).ok()).toBe(true);

  // A shopper, without the merchant's cookies.
  const context = await browser.newContext({ viewport: testInfo.project.use.viewport, isMobile: testInfo.project.use.isMobile, hasTouch: testInfo.project.use.hasTouch });
  try {
    const page = await context.newPage();
    expect((await page.goto(`/products/${slug}`))?.status()).toBe(200);
    const ladder = page.locator("[data-volume-ladder]");
    await expect(ladder).toBeVisible();
    await expect(ladder).toHaveAttribute("data-volume-ladder-option", "Weight");
    const tiers = ladder.locator("[data-volume-tier]");
    await expect(tiers).toHaveCount(5);
    // $40/5g, $150/25g, $450/100g, $1,500/500g, $2,000/1kg: $8.00, $6.00, $4.50, $3.00 and $2.00 a gram, which
    // saves 0, 25, 43.75, 62.5 and 75 percent against the 5g size; the page rounds a saving down. Each price reads
    // as the store writes every price (formatUsdMinor), which groups no thousands.
    const expected = [
      { label: "5g", price: "$40.00", unit: "$8.00/g", savings: null },
      { label: "25g", price: "$150.00", unit: "$6.00/g", savings: "25" },
      { label: "100g", price: "$450.00", unit: "$4.50/g", savings: "43" },
      { label: "500g", price: "$1500.00", unit: "$3.00/g", savings: "62" },
      { label: "1kg", price: "$2000.00", unit: "$2.00/g", savings: "75" },
    ];
    for (const [index, want] of expected.entries()) {
      const tier = tiers.nth(index);
      await expect(tier).toHaveAttribute("data-volume-tier", ids[index]!);
      await expect(tier.locator(".volume-ladder__size")).toHaveText(want.label);
      await expect(tier.locator(".volume-ladder__price")).toHaveText(want.price);
      await expect(tier.locator("[data-volume-tier-unit]")).toHaveText(want.unit);
      if (want.savings) {
        await expect(tier.locator("[data-volume-tier-savings]")).toHaveAttribute("data-volume-tier-savings", want.savings);
        await expect(tier.locator("[data-volume-tier-savings]")).toHaveText(`Save ${want.savings}%`);
      } else await expect(tier.locator("[data-volume-tier-savings]")).toHaveCount(0);
    }
    // The 500g size is sold out; the best value is the largest size a shopper can buy.
    await expect(tiers.nth(3).locator("[data-volume-tier-sold-out]")).toHaveText("Sold out");
    await expect(ladder.locator("[data-volume-tier-best]")).toHaveCount(1);
    await expect(tiers.nth(4).locator("[data-volume-tier-best]")).toHaveText("Best value");
    // The page opens on the first size a shopper can buy.
    await expect(ladder.locator('[aria-current="true"]')).toHaveCount(1);
    await expect(tiers.nth(0)).toHaveAttribute("aria-current", "true");
    const wholesale = ladder.locator("[data-volume-ladder-wholesale]");
    await expect(wholesale).toContainText("Need more than 1kg?");
    await expect(wholesale.getByRole("link", { name: "Request a wholesale quote" })).toHaveAttribute("href", "mailto:wholesale@example.test");

    // The 5g size has no lot of its own, so it shows the general lot, without the script address.
    const badge = page.locator("[data-coa-badge]");
    await expect(badge).toBeVisible();
    const shown = badge.locator("[data-coa-record]:not([hidden])");
    await expect(shown).toHaveCount(1);
    await expect(shown).toHaveAttribute("data-coa-lot", "ISO-2611-A");
    await expect(shown.locator("[data-coa-purity]")).toHaveText("Purity 99.2%");
    await expect(shown.locator("[data-coa-report]")).toHaveCount(0);
    await expect(page.locator('a[href^="javascript:" i]')).toHaveCount(0);
    expect(await noSidewaysScroll(page)).toBe(true);
    await page.screenshot({ path: resolve(root, "ladder-5g.png"), fullPage: true });

    // Picking the 100g size from the ladder picks its option button, its price and its own lot.
    await tiers.nth(2).click();
    await expect(page.locator('[data-variant-choice][value="100g"]')).toBeChecked();
    await expect(tiers.nth(2)).toHaveAttribute("aria-current", "true");
    await expect(ladder.locator('[aria-current="true"]')).toHaveCount(1);
    await expect(page.locator("[data-variant-price]")).toHaveText("$450.00");
    await expect(shown).toHaveCount(1);
    await expect(shown).toHaveAttribute("data-coa-lot", "ISO-2611-C");
    await expect(shown.locator("[data-coa-lot-text]")).toHaveText("Lot ISO-2611-C");
    await expect(shown.locator("[data-coa-purity]")).toHaveText("Purity 99.6%");
    const report = shown.locator("[data-coa-report]");
    await expect(report).toContainText("View COA (PDF)");
    await expect(report).toHaveAttribute("href", "https://labs.example.test/certificates/2026/north-ridge-labs/ISO-2611-C.pdf");
    await expect(report).toHaveAttribute("rel", "noopener noreferrer");
    await shown.locator("summary").click();
    await expect(shown.locator("[data-coa-tested] time")).toHaveAttribute("datetime", "2026-11-17");
    await expect(shown.locator("[data-coa-tested]")).toHaveText("November 17, 2026");
    await expect(shown.locator("[data-coa-lab]")).toHaveText("North Ridge Labs");
    expect(await noSidewaysScroll(page)).toBe(true);
    await page.screenshot({ path: resolve(root, "ladder-100g-coa.png"), fullPage: true });

    // The size's own address draws the same selection on the server, with no script needed.
    const plain = await context.request.get(`/products/${slug}?variant=${ids[2]}`);
    expect(plain.status()).toBe(200);
    const html = await plain.text();
    expect(html).toMatch(new RegExp(`data-volume-tier="${ids[2]}"[^>]*aria-current="true"`, "u"));
    expect(html).toMatch(/data-coa-lot="ISO-2611-C"(?:(?!hidden)[^>])*>/u);
    expect(html).toMatch(/data-coa-lot="ISO-2611-A"[^>]*hidden/u);
  } finally {
    await context.close();
  }
});

async function lookUp(page: Page, orderNumber: number, email: string) {
  await page.goto("/track-order");
  await page.getByLabel("Order number").fill(String(orderNumber));
  await page.getByLabel("Email").fill(email);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/track-order") && r.request().method() === "POST"),
    page.getByRole("button", { name: "Find order" }).click(),
  ]);
  await page.waitForLoadState();
  return response.status();
}

test("Order it again shows today's price and stock, raises the cart to the order, and the cart counts toward free shipping", async ({ browser, request }, testInfo) => {
  test.setTimeout(240_000);
  const root = resolve(proofRoot, testInfo.project.name);
  await mkdir(root, { recursive: true });
  await signInMerchant(request);

  const mobile = testInfo.project.name.includes("mobile");
  const tag = `${testInfo.project.name}`.replaceAll(/[^A-Za-z0-9]+/g, "-").toUpperCase();
  // Today's catalog: the tincture now costs $14.00 (the order paid $12.00) and the balm is out of stock.
  const tincture = await sellProduct(request, { title: `Reorder tincture ${tag}`, sku: `REORDER-T-${tag}`, regular: "14" });
  const balm = await sellProduct(request, { title: `Reorder balm ${tag}`, sku: `REORDER-B-${tag}`, regular: "10", status: "out-of-stock" });
  const order = { id: `ord-reorder-${tag.toLowerCase()}`, number: mobile ? 7901 : 7801, email: `reorder.${mobile ? "mobile" : "desktop"}@example.test`, name: "Riley Shopper" };
  seedPaidOrders([{ ...order, lines: [
    { catalogItemId: tincture.itemId, quantity: 2, name: "Reorder tincture", unitMinor: "1200" },
    { catalogItemId: balm.itemId, quantity: 1, name: "Reorder balm", unitMinor: "1000" },
    { catalogItemId: `gone-${tag.toLowerCase()}`, quantity: 3, name: "Retired sampler", unitMinor: "500" },
  ] }]);

  const context = await browser.newContext({ viewport: testInfo.project.use.viewport, isMobile: testInfo.project.use.isMobile, hasTouch: testInfo.project.use.hasTouch });
  try {
    const page = await context.newPage();
    const origin = new URL(testInfo.project.use.baseURL!).origin;
    const quantity = page.locator(`[data-guest-cart-qty="${tincture.itemId}"]`);
    const bar = page.locator("[data-free-shipping]");
    const pressReorder = async () => {
      expect(await lookUp(page, order.number, order.email)).toBe(200);
      await page.locator("[data-reorder-submit]").click();
      await expect(page).toHaveURL(/\/cart\?added=2$/u);
      await expect(page.locator("[data-guest-cart-line]")).toHaveCount(1);
    };

    // The wrong email shows no order and no card, and sending it with ?reorder=1 writes no cart. The email is this
    // test's own: Commerce counts wrong tries by email as well as by order number.
    const refused = await context.request.post("/track-order?reorder=1", { headers: { origin }, form: { orderNumber: String(order.number), email: `stranger.${mobile ? "mobile" : "desktop"}@example.test` }, maxRedirects: 0 });
    expect(refused.status()).toBe(422);
    expect(await refused.text()).not.toContain("data-reorder-card");
    // Nor does the right pair sent from another site.
    const foreign = await context.request.post("/track-order?reorder=1", {
      headers: { origin: "https://evil.example.test", "sec-fetch-site": "cross-site" }, form: { orderNumber: String(order.number), email: order.email }, maxRedirects: 0 });
    expect(foreign.status()).not.toBe(303);
    expect(await foreign.text()).not.toContain("data-reorder-card");
    await page.goto("/cart");
    await expect(page.locator("[data-guest-cart-line]")).toHaveCount(0);
    await expect(bar).toHaveCount(0);

    // The found order: each line beside today's catalog.
    expect(await lookUp(page, order.number, order.email)).toBe(200);
    const card = page.locator("[data-reorder-card]");
    await expect(card).toBeVisible();
    await expect(card.locator("[data-reorder-line]")).toHaveCount(3);
    const line = (id: string) => card.locator(`[data-reorder-line="${id}"]`);
    await expect(line(tincture.itemId)).toHaveAttribute("data-reorder-addable", "true");
    await expect(line(tincture.itemId)).toContainText("Reorder tincture × 2");
    await expect(line(tincture.itemId).locator("[data-reorder-line-paid]")).toHaveText("Paid $12.00 each");
    await expect(line(tincture.itemId).locator("[data-reorder-price-note]")).toHaveText("Now $14.00, up $2.00 each");
    await expect(line(tincture.itemId).locator("[data-reorder-stock-note]")).toHaveCount(0);
    await expect(line(balm.itemId)).toHaveAttribute("data-reorder-addable", "false");
    await expect(line(balm.itemId).locator('[data-reorder-stock-note="blocked"]')).toHaveText("Out of stock");
    await expect(line(`gone-${tag.toLowerCase()}`)).toHaveAttribute("data-reorder-addable", "false");
    await expect(line(`gone-${tag.toLowerCase()}`).locator('[data-reorder-stock-note="blocked"]')).toHaveText("No longer sold");
    // 2 × $14.00 = $28.00 at today's price; the other two lines are left out.
    await expect(card.locator("[data-reorder-estimate]")).toContainText("$28.00");
    await expect(card.locator("[data-reorder-note]")).toHaveText("2 items are left out because they cannot be bought right now.");
    await expect(card.locator("[data-reorder-submit]")).toHaveText("Add 1 available item to cart");
    await expect(card.locator("[data-reorder-submit]")).toBeEnabled();
    // The form names the order, never an item or a price.
    expect(await card.locator("[data-reorder-form] input").evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).name).sort())).toEqual(["email", "orderNumber"]);
    expect(await noSidewaysScroll(page)).toBe(true);
    await page.screenshot({ path: resolve(root, "reorder-card.png"), fullPage: true });

    // One press, into an empty cart: the tincture at its ordered quantity and nothing else.
    await card.locator("[data-reorder-submit]").click();
    await expect(page).toHaveURL(/\/cart\?added=2$/u);
    await expect(page.locator("[data-guest-cart-line]")).toHaveCount(1);
    await expect(quantity).toHaveValue("2");
    await expect(page.locator("[data-guest-cart-subtotal-amount]")).toHaveText("$28.00");
    // $75.00 - $28.00 = $47.00 to go; 2800 of 7500 is 37 percent, rounded down.
    await expect(bar).toHaveAttribute("data-free-shipping-state", "progress");
    await expect(bar).toHaveAttribute("data-free-shipping-remaining-minor", "4700");
    await expect(bar.locator("[data-free-shipping-message]")).toHaveText("$47.00 away from Free Shipping");
    await expect(bar.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "37");
    await expect(bar.locator("[data-free-shipping-detail]")).toHaveText("Orders of $75.00 or more ship free. Checkout confirms shipping.");
    expect(await noSidewaysScroll(page)).toBe(true);
    await page.screenshot({ path: resolve(root, "cart-progress.png"), fullPage: true });
    const shape = async () => {
      const box = (await bar.boundingBox())!;
      const below = (await page.locator("[data-guest-cart-checkout]").boundingBox())!;
      return { height: box.height, gapBelow: below.y - box.y };
    };
    const progressShape = await shape();

    // Pressing it again changes nothing: the cart already holds what was ordered.
    await pressReorder();
    await expect(quantity).toHaveValue("2");
    await expect(page.locator("[data-guest-cart-subtotal-amount]")).toHaveText("$28.00");

    // A cart holding fewer is raised to the ordered quantity, not added to.
    await quantity.fill("1");
    await page.locator(`[data-guest-cart-update="${tincture.itemId}"]`).click();
    await expect(page.locator("[data-guest-cart-subtotal-amount]")).toHaveText("$14.00");
    await expect(bar.locator("[data-free-shipping-message]")).toHaveText("$61.00 away from Free Shipping");
    await pressReorder();
    await expect(quantity).toHaveValue("2");

    // A cart holding more is left alone. 6 × $14.00 = $84.00 passes $75.00, and the bar keeps its shape.
    await quantity.fill("6");
    await page.locator(`[data-guest-cart-update="${tincture.itemId}"]`).click();
    await expect(page.locator("[data-guest-cart-subtotal-amount]")).toHaveText("$84.00");
    await expect(bar).toHaveAttribute("data-free-shipping-state", "unlocked");
    await expect(bar.locator("[data-free-shipping-message]")).toHaveText("Free Shipping unlocked");
    await expect(bar.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
    expect(await shape()).toEqual(progressShape);
    await page.screenshot({ path: resolve(root, "cart-unlocked.png"), fullPage: true });
    await pressReorder();
    await expect(quantity).toHaveValue("6");
    await expect(page.locator("[data-guest-cart-subtotal-amount]")).toHaveText("$84.00");

    // A product that is not sold in sizes and names no lot shows neither piece.
    expect((await page.goto(`/products/reorder-t-${tag.toLowerCase()}`))?.status()).toBe(200);
    await expect(page.locator("[data-volume-ladder]")).toHaveCount(0);
    await expect(page.locator("[data-coa-badge]")).toHaveCount(0);
  } finally {
    await context.close();
  }
});
