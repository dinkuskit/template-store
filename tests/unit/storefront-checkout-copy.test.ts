import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  catalogGuidanceCopy,
  catalogNoticeText,
  isDemoStoreNoticeEnabled,
  linkedProductPurchaseNotice,
  showsDemoStoreNotice,
  storeBannerText,
} from "../../starter/src/features/store-shell/checkout-copy.js";
import { STORE_TITLE, resolveStoreBrandTitle } from "../../starter/src/features/store-shell/index.js";
import { providePlaygroundStore } from "../../apps/playground/src/features/playground/store-services.js";

const STOREFRONT_PAGES = [
  "starter/src/pages/index.astro",
  "starter/src/pages/cart.astro",
  "starter/src/pages/checkout/index.astro",
  "starter/src/pages/products/[id].astro",
  "starter/src/pages/categories/[slug].astro",
] as const;

const ALL_BANNER_PAGES = [
  ...STOREFRONT_PAGES,
  "starter/src/pages/checkout/success.astro",
  "starter/src/pages/search.astro",
  "starter/src/pages/track-order.astro",
  "starter/src/pages/review.astro",
  "apps/proof/src/pages/proof.astro",
] as const;

describe("storefront checkout wording", () => {
  it("banner follows installed checkout admission", () => {
    expect(storeBannerText(true)).toBe("Test checkout is available. No live purchases.");
    expect(storeBannerText(false)).toBe("Demo / Test Store — Purchases and checkout are unavailable.");
  });

  it("gates demo and test-checkout banners behind playground, demo, proof, or test mode", () => {
    expect(showsDemoStoreNotice({ profile: "shipping", isDemoStore: false })).toBe(false);
    expect(showsDemoStoreNotice({ profile: "shipping", isDemoStore: true })).toBe(true);
    expect(showsDemoStoreNotice({ profile: "proof", isDemoStore: false })).toBe(true);
    expect(showsDemoStoreNotice({ profile: "shipping", isDemoStore: false, isDemo: true })).toBe(true);
    expect(showsDemoStoreNotice({ profile: "shipping", isDemoStore: false, proofMode: true })).toBe(true);
    expect(showsDemoStoreNotice({ profile: "shipping", isDemoStore: false, testMode: true })).toBe(true);

    expect(isDemoStoreNoticeEnabled("shipping", {}, {})).toBe(false);
    expect(isDemoStoreNoticeEnabled("shipping", {}, { DINKUS_PROOF_MODE: "0" })).toBe(false);
    const playground = { __playgroundDb: {} };
    expect(isDemoStoreNoticeEnabled("shipping", playground, {})).toBe(false);
    providePlaygroundStore(playground);
    expect(isDemoStoreNoticeEnabled("shipping", playground, {})).toBe(true);
    expect(isDemoStoreNoticeEnabled("proof", {}, {})).toBe(true);
    expect(isDemoStoreNoticeEnabled("shipping", {}, { DINKUS_STOREFRONT_PROFILE: "proof" })).toBe(true);
    expect(isDemoStoreNoticeEnabled("shipping", {}, { DINKUS_PROOF_MODE: "1" })).toBe(true);
    expect(isDemoStoreNoticeEnabled("shipping", {}, { DINKUS_LOCAL_PROOF: "1" })).toBe(true);
    expect(isDemoStoreNoticeEnabled("shipping", {}, { DINKUS_TEST_MODE: "1" })).toBe(true);
  });

  it("every storefront page reads checkout admission and gates its demo banner", () => {
    for (const path of STOREFRONT_PAGES) {
      const page = readFileSync(path, "utf8");
      expect(page, path).toContain("acquireCheckoutAdmission(");
      expect(page, path).toMatch(/\{showDemoBanner && <div class="store-demo-banner" data-store-demo-banner data-checkout-available=\{String\(/);
      expect(page, path).toContain("{storeBannerText(");
      expect(page, path).not.toContain("Synthetic demonstration. Purchases and checkout are unavailable.");
    }
    for (const path of ALL_BANNER_PAGES) {
      const page = readFileSync(path, "utf8");
      expect(page, path).toContain("const showDemoBanner = isDemoStoreNoticeEnabled(profile, Astro.locals);");
      expect(page, path).toMatch(/\{showDemoBanner &&[\s\S]*data-store-demo-banner/);
    }
  });

  it("homepage guidance omits test-payment wording on ordinary stores and keeps it in demo/proof/playground mode", () => {
    expect(catalogGuidanceCopy("ready", true).detail).toBe(
      "Eligible products can be added to your cart and checked out.",
    );
    expect(catalogGuidanceCopy("ready", true, false).detail).not.toMatch(/test payment/i);
    expect(catalogGuidanceCopy("ready", true, true).detail).toBe(
      "Eligible products can be added to your cart and checked out with test payments.",
    );
    expect(catalogGuidanceCopy("ready", false).detail).toContain("Checkout is unavailable");
    for (const admitted of [true, false]) {
      expect(catalogGuidanceCopy("unavailable", admitted).detail).not.toMatch(/checkout/i);
      expect(catalogGuidanceCopy("empty", admitted).detail).not.toMatch(/checkout/i);
    }
    expect(catalogGuidanceCopy("unavailable", true).detail).toContain(
      "Products are not shown until the connected store can be reached",
    );
    const home = readFileSync("starter/src/pages/index.astro", "utf8");
    expect(home).toContain("catalogGuidanceCopy(guidanceState, checkoutAvailable, showDemoBanner)");
  });

  it("resolves header and footer brand title from EmDash site settings and keeps developer file paths out of StoreFooter", () => {
    expect(resolveStoreBrandTitle({ title: "Cedar & Clay" })).toBe("Cedar & Clay");
    expect(resolveStoreBrandTitle({ title: "  Northwind Goods  " })).toBe("Northwind Goods");
    expect(resolveStoreBrandTitle({ title: "   " })).toBe(STORE_TITLE);
    expect(resolveStoreBrandTitle(null)).toBe(STORE_TITLE);
    expect(resolveStoreBrandTitle(undefined)).toBe(STORE_TITLE);

    const header = readFileSync("starter/src/features/store-shell/StoreHeader.astro", "utf8");
    expect(header).toContain("getSiteSettingsWithCacheHint");
    expect(header).toContain("Astro.cache.set(settingsResult.cacheHint)");
    expect(header).toContain("resolveStoreBrandTitle(settingsResult?.data)");
    expect(header).toContain('<a class="store-header__mark" href="/">{brandTitle}</a>');
    expect(header).not.toContain("DinkusKit / Store");

    const footer = readFileSync("starter/src/features/store-shell/StoreFooter.astro", "utf8");
    expect(footer).toContain("resolveStoreBrandTitle(siteSettings)");
    expect(footer).not.toContain("tokens.css");
    expect(footer).not.toContain("theme.css");
  });

  it("catalog footnote stays quiet when checkout works", () => {
    expect(catalogNoticeText({ unavailable: false, productCount: 3, checkoutAvailable: true })).toBeNull();
    expect(catalogNoticeText({ unavailable: true, productCount: 0, checkoutAvailable: true })).toBeNull();
    expect(catalogNoticeText({ unavailable: false, productCount: 3, checkoutAvailable: false })).toBe(
      "Product browsing is available. Checkout is not available yet.",
    );
    expect(catalogNoticeText({ unavailable: false, productCount: 0, checkoutAvailable: false })).toBe(
      "Checkout is unavailable.",
    );
    const catalog = readFileSync("starter/src/features/commerce-catalog/CommerceCatalog.astro", "utf8");
    expect(catalog).toContain("{notice && <p class=\"notice\">{notice}</p>}");
    expect(readFileSync("starter/src/pages/index.astro", "utf8")).toContain("checkoutAvailable={checkoutAvailable} />");
  });

  it.each([false, true])("leaves variant sellability (%s) to the picker when checkout is open", (sellable) => {
    expect(linkedProductPurchaseNotice({ offersCart: true, checkoutAvailable: true, hasVariants: true, sellable })).toBeNull();
  });

  it.each([false, true])("keeps the checkout notice for products with hasVariants=%s when checkout is closed", (hasVariants) => {
    expect(linkedProductPurchaseNotice({ offersCart: true, checkoutAvailable: false, hasVariants, sellable: true }))
      .toMatch(/^Checkout is unavailable/);
  });

  it("keeps the notice for a sold-out single product or missing cart", () => {
    const base = { offersCart: true, checkoutAvailable: true, hasVariants: false, sellable: true };
    expect(linkedProductPurchaseNotice(base)).toBeNull();
    expect(linkedProductPurchaseNotice({ ...base, sellable: false })).toBe("This product can't be bought right now.");
    expect(linkedProductPurchaseNotice({ ...base, offersCart: false })).toBe("This product can't be bought right now.");
  });

  it("product page drops the editorial-preview notice for buyable Commerce products", () => {
    const page = readFileSync("starter/src/pages/products/[id].astro", "utf8");
    // Linked products are handled before the editorial-preview branch, which is
    // left only for entries with no Commerce product behind them.
    const linkedBranch = page.indexOf(": linkedProduct ? (purchaseNotice &&");
    const previewBranch = page.indexOf("This is an editorial preview. It is not purchasable.");
    expect(linkedBranch).toBeGreaterThan(0);
    expect(previewBranch).toBeGreaterThan(linkedBranch);
    expect(page).toContain("data-not-purchasable");
  });
});

describe("homepage without a published home page", () => {
  const page = readFileSync("starter/src/pages/index.astro", "utf8");

  it("shows shoppers the store name and the shop, not a developer notice", () => {
    expect(page).not.toContain("Storefront composition is unavailable");
    expect(page).not.toContain('role="alert" data-content-missing');
    expect(page).toContain('<section class="store-default-home" data-home-default>');
    expect(page).toContain("<h1>{siteTitle}</h1>");
    expect(page).toContain('<a href="#commerce-catalog">Browse the shop</a>');
  });

  it("keeps the seed hint for developers only", () => {
    expect(page).toMatch(/if \(!composed && import\.meta\.env\.DEV\) \{\n\s+console\.warn\(.*Load the neutral EmDash seed/);
  });
});

describe("neutral seed copy", () => {
  it("no longer tells shoppers checkout is unavailable", () => {
    const seed = readFileSync("starter/seed/seed.json", "utf8");
    expect(seed).not.toContain("Checkout is not available yet");
    expect(seed).not.toContain("Not available yet");
    expect(seed).toContain("Browse products published in Commerce.");
  });
});

describe("category pages on a shipping store", () => {
  it("show linked Commerce products with their availability and price, not as previews", () => {
    const catalog = readFileSync("starter/src/features/store-shell/MerchCatalog.astro", "utf8");
    expect(catalog).toContain('const commerce = source === "preview" ? commerceProducts.get(item.id) : undefined;');
    expect(catalog).toMatch(/: commerce\n\s+\? availabilityLabels\[commerce\.availability\.status\]/);
    expect(catalog).toContain("{commerce && <p class=\"merch-card__price\" data-product-price>");
    // The product's own Commerce image; merchant products without one keep the
    // "No image" placeholder, and only seeded demo products get a demo image.
    expect(catalog).toContain("{commerce ? <ProductMedia image={commerce.image} productId={commerce.id} fallbackSrc={demoPlaceholderImage(commerce.sku, item.id)}");
    expect(catalog).not.toContain("fallbackSrc={`/merch/");
    const page = readFileSync("starter/src/pages/categories/[slug].astro", "utf8");
    expect(page).toContain('profile === "shipping" && listedCategory');
    expect(page).toContain("commerceProducts={commerceProducts}");
  });

  it("only mention editorial previews when the category has one", () => {
    const page = readFileSync("starter/src/pages/categories/[slug].astro", "utf8");
    expect(page).toContain('hasPreviews ? "Some items on this page are previews and cannot be purchased." : ""');
    expect(page).toContain('item.availabilitySource === "preview" && !commerceProducts.has(item.id)');
  });
});

describe("empty cart on a store that takes checkouts", () => {
  it("says the cart is empty instead of that checkout is unavailable", async () => {
    const { emptyGuestCartIntent, presentGuestCart, GUEST_CHECKOUT_LABEL, GUEST_CHECKOUT_REASON } =
      await import("../../starter/src/features/guest-cart/index.js");
    const admitted = presentGuestCart({ intent: emptyGuestCartIntent(), checkoutAdmitted: true });
    expect(admitted.empty).toBe(true);
    expect(admitted.checkoutEnabled).toBe(false);
    expect(admitted.checkoutLabel).toBe("Checkout");
    expect(admitted.checkoutReason).toBe("Add products to your cart to check out.");
    const closed = presentGuestCart({ intent: emptyGuestCartIntent(), checkoutAdmitted: false });
    expect(closed.checkoutLabel).toBe(GUEST_CHECKOUT_LABEL);
    expect(closed.checkoutReason).toBe(GUEST_CHECKOUT_REASON);
    const cart = readFileSync("starter/src/features/guest-cart/GuestCart.astro", "utf8");
    expect(cart).toContain("{checkoutAdmission ? view.checkoutLabel : GUEST_CHECKOUT_LABEL}");
    expect(cart).not.toContain("data-guest-cart-contact");
    expect(cart).not.toContain("data-guest-cart-delivery");
    expect(cart).not.toContain("data-guest-cart-coupon-box");
    const checkout = readFileSync("starter/src/features/guest-cart/GuestCheckout.astro", "utf8");
    expect(checkout).toContain("checkoutAdmission ? GUEST_CHECKOUT_READY_LABEL : GUEST_CHECKOUT_LABEL}");
    expect(checkout).toContain("data-checkout-vault");
    expect(checkout).toContain("data-guest-cart-contact");
    expect(checkout).toContain("data-guest-cart-delivery");
    expect(checkout).toContain("data-guest-cart-coupon-box");
    expect(checkout).toContain("data-checkout-manifest");
    expect(checkout).toContain("data-checkout-breakdown");
  });
});
