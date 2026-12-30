import { expect, test } from "@playwright/test";

import { COMMERCE, openStore } from "./store.js";

test("a sold-out cart line can block Add on a different, available product", async ({ playwright }, info) => {
  const store = await openStore();
  const browser = await playwright.chromium.launch({ args: store.launchArgs });
  try {
    const { catalogItemId } = await store.product("lake-map", "Lake map", "8.00");
    await store.product("field-guide", "Field guide", "15.00");
    await store.connectStripe();
    const shopper = async (javaScriptEnabled = true) => {
      const context = await store.shopper(browser, info, { javaScriptEnabled });
      const page = await context.newPage();
      await page.goto("/products/lake-map");
      return page;
    };
    const stale = await shopper(), cart = await shopper(), plain = await shopper(false);
    const add = "[data-add-to-cart]";
    await cart.locator(add).press("Enter");
    await expect(cart.locator("[data-add-to-cart-status]")).toHaveText("Added to your cart.");
    await plain.locator(add).press("Enter");
    await expect(plain.locator("[data-guest-cart-line]")).toHaveCount(1);
    for (const page of [cart, plain]) await page.goto("/products/field-guide");
    await store.plugin(COMMERCE, "catalog", { op: "prices", catalogItemId, regular: "8.00", sale: "", stockStatus: "out-of-stock" });

    await plain.locator(add).press("Enter");
    await expect(plain.locator("[data-guest-cart-alert]")).toHaveText("An item is sold out or no longer for sale.");
    await cart.locator(add).press("Enter");
    await expect(cart.locator("[data-add-to-cart-alert]")).toHaveText("An item is sold out or no longer for sale.");
    await expect(cart.locator("[data-product-status]")).toHaveText("In stock");
    await cart.keyboard.press("Tab");
    await expect(cart.getByRole("link", { name: "Review cart" })).toBeFocused();
    await cart.keyboard.press("Enter");
    const line = cart.locator("[data-guest-cart-line]");
    await expect(line).toHaveCount(1);
    await expect(line).toContainText("Lake map");
    await expect(line).toContainText("Out of stock");
    await line.locator("[data-guest-cart-remove]").press("Enter");
    await expect(cart.locator("[data-guest-cart-empty]")).toBeVisible();
    await cart.goto("/products/field-guide");
    await cart.locator(add).press("Enter");
    await expect(cart.locator("[data-add-to-cart-status]")).toHaveText("Added to your cart.");

    // Same refusal, but there's no earlier cart line to remove.
    await stale.locator(add).press("Enter");
    await stale.getByRole("link", { name: "Check availability" }).press("Enter");
    await expect(stale.locator("[data-product-status]")).toHaveText("Out of stock");
    await expect(stale.locator(add)).toHaveCount(0);
  } finally {
    await browser.close();
    await store.close();
  }
});
