import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import { expect, test, type Browser, type TestInfo } from "@playwright/test";

import { proofDatabase } from "./helpers/store-paths";
import { COMMERCE_SKU_INDEX, listCatalog, openProductsList, sellProduct } from "./helpers/product-page";

// #286: a code the shopper already applied must never drop into a full-price checkout when Coupons becomes
// unavailable before Pay. The proof store never installs Coupons, so the coupon box stays off here — this is
// exactly the unavailable state the fix guards: Pay posts the code, the server must stop with 422.

async function storeWithProduct(browser: Browser, testInfo: TestInfo, suffix: string) {
  const adminContext = await browser.newContext({ viewport: testInfo.project.use.viewport });
  const admin = await adminContext.newPage();
  await openProductsList(admin);
  expect(existsSync(proofDatabase)).toBe(true);
  await expect.poll(
    () => execFileSync("sqlite3", [
      proofDatabase,
      "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'uidx_plugin_%'",
    ], { encoding: "utf8" }),
    { timeout: 90_000 },
  ).toContain(COMMERCE_SKU_INDEX);
  await expect.poll(async () => {
    try { await listCatalog(admin.request); return true; } catch { return false; }
  }, { timeout: 15_000 }).toBe(true);
  const tag = `${testInfo.project.name}-${suffix}`.replaceAll(/[^A-Za-z0-9]+/g, "-").toUpperCase();
  const name = `Coupon hat ${tag}`;
  const sku = `COUPON-${tag}`;
  const { itemId } = await sellProduct(admin.request, { title: name, sku, regular: "24" });
  await adminContext.close();
  return { name, sku, itemId };
}

const CONTACT = {
  email: "shopper@example.test",
  "delivery[name]": "Sam Shopper",
  "delivery[line1]": "1 Main St",
  "delivery[city]": "Springfield",
  "delivery[region]": "IL",
  "delivery[postalCode]": "62701",
  "delivery[country]": "US",
  "billing[name]": "Sam Shopper",
  "billing[line1]": "1 Main St",
  "billing[city]": "Springfield",
  "billing[postalCode]": "62701",
  "billing[country]": "US",
} as const;

test("checkout keeps an applied code, unchecked with its Remove control, when Coupons is unavailable", async ({ browser }, testInfo) => {
  test.setTimeout(180_000);
  const root = resolve("runs/coupon-unavailable/browser", testInfo.project.name);
  await mkdir(root, { recursive: true });
  const { itemId } = await storeWithProduct(browser, testInfo, "code-kept");
  const context = await browser.newContext({ viewport: testInfo.project.use.viewport, javaScriptEnabled: false });
  const shopper = await context.newPage();

  const added = await shopper.request.post("/cart/add", {
    form: { id: itemId, quantity: "1" },
    headers: { origin: new URL(testInfo.project.use.baseURL!).origin },
  });
  expect(added.ok()).toBe(true);
  await shopper.goto("/checkout");
  const origin = new URL(shopper.url()).origin;
  const contact = { ...CONTACT, reviewToken: await shopper.locator("input[name=reviewToken]").inputValue() };

  // Pay with an already-applied code while Coupons is unavailable: 422 on /checkout, contact and code kept.
  const blocked = await shopper.request.post("/checkout", {
    form: { ...contact, coupon: "FIELD25" },
    headers: { origin },
    maxRedirects: 0,
  });
  expect(blocked.status()).toBe(422);
  expect(blocked.headers().location ?? "").not.toContain("checkout.stripe");
  const blockedHtml = await blocked.text();
  expect(blockedHtml).toContain('value="shopper@example.test"');
  expect(blockedHtml).toContain('data-guest-cart-coupon-unchecked="FIELD25"');
  expect(blockedHtml).toContain('aria-label="Remove FIELD25"');
  expect(blockedHtml).toMatch(/be checked right now/);
  expect(blockedHtml).toContain('name="coupon" value="FIELD25"');

  await shopper.setContent(blockedHtml);
  await expect(shopper.locator('[data-guest-cart-coupon-unchecked="FIELD25"]')).toBeVisible();
  const remove = shopper.getByRole("button", { name: "Remove FIELD25", exact: true });
  await expect(remove).toBeEnabled();
  const removeHtml = await remove.evaluate((button) => button.outerHTML);
  expect(removeHtml).toContain("autofocus");
  await shopper.screenshot({ path: resolve(root, "coupon-kept-unchecked.png"), fullPage: true, animations: "disabled" });

  // Explicitly removing the unchecked code clears it and starts nothing.
  const code = shopper.locator("[data-guest-cart-coupon]");
  await code.fill("NEXT");
  const response = shopper.waitForResponse((r) => r.url() === `${origin}/checkout` && r.request().method() === "POST");
  await remove.press("Enter");
  const removed = await response;
  expect(removed.status()).toBe(200);
  expect(removed.headers().location ?? "").not.toContain("checkout.stripe");
  const removedHtml = await removed.text();
  expect(removedHtml).not.toContain("data-guest-cart-coupon-unchecked");
  expect(removedHtml).not.toContain("FIELD25");
  const discounts = shopper.getByRole("group", { name: "Discount codes" });
  await expect(discounts).toBeFocused();
  await expect(discounts).toHaveAccessibleDescription("No discount codes applied.");
  await shopper.keyboard.press("Tab");
  await expect(code).toBeFocused();
  await expect(code).toHaveValue("NEXT");

  // With no code left, Pay behaves exactly as before.
  const nocode = await shopper.request.post("/checkout", {
    form: contact,
    headers: { origin },
    maxRedirects: 0,
  });
  expect(nocode.status()).toBe(422);
  const nocodeHtml = await nocode.text();
  expect(nocodeHtml).toContain("Checkout is not available yet.");
  expect(nocodeHtml).not.toContain("data-guest-cart-coupon-unchecked");

  await context.close();
});
