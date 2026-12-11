import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { storefrontPriceSemantics } from "../../src/features/store-shell/index.js";
import {
  replaceCartSection,
  setAddToCartStatus,
  stepQuantity,
} from "../../src/features/guest-cart/cart-script.js";
import { announceCheckoutSubmit } from "../../src/features/guest-cart/checkout-script.js";

interface FakeElement {
  attributes: Map<string, string>;
  dataset: Record<string, string | undefined>;
  hidden: boolean;
  textContent: string;
  value: string;
  focused: boolean;
  replacedWith?: FakeElement;
  childrenMap: Map<string, FakeElement>;
  closestMap: Map<string, FakeElement>;
  containsSet: Set<FakeElement>;
  querySelector(selector: string): FakeElement | null;
  querySelectorAll(selector: string): FakeElement[];
  closest(selector: string): FakeElement | null;
  contains(node: FakeElement | null): boolean;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  matches(selector: string): boolean;
  replaceWith(next: FakeElement): void;
  focus(): void;
}

function makeFakeElement(options: {
  attributes?: Record<string, string>;
  dataset?: Record<string, string>;
  textContent?: string;
  value?: string;
  matchesSelectors?: readonly string[];
} = {}): FakeElement {
  const attributes = new Map<string, string>(Object.entries(options.attributes ?? {}));
  const matchesSet = new Set(options.matchesSelectors ?? []);
  const el: FakeElement = {
    attributes,
    dataset: { ...(options.dataset ?? {}) },
    hidden: false,
    textContent: options.textContent ?? "",
    value: options.value ?? "",
    focused: false,
    childrenMap: new Map(),
    closestMap: new Map(),
    containsSet: new Set(),
    querySelector(selector: string) {
      return el.childrenMap.get(selector) ?? null;
    },
    querySelectorAll(selector: string) {
      const found = el.childrenMap.get(selector);
      return found ? [found] : [];
    },
    closest(selector: string) {
      return el.closestMap.get(selector) ?? null;
    },
    contains(node: FakeElement | null) {
      return node !== null && (node === el || el.containsSet.has(node));
    },
    getAttribute(name: string) {
      return el.attributes.get(name) ?? null;
    },
    setAttribute(name: string, value: string) {
      el.attributes.set(name, value);
    },
    removeAttribute(name: string) {
      el.attributes.delete(name);
    },
    hasAttribute(name: string) {
      return el.attributes.has(name);
    },
    matches(selector: string) {
      return matchesSet.has(selector);
    },
    replaceWith(next: FakeElement) {
      el.replacedWith = next;
    },
    focus() {
      el.focused = true;
    },
  };
  return el;
}

describe("storefront sale price screen-reader semantics", () => {
  it("emits Original price and Sale price labels when both regular and sale text exist", () => {
    expect(storefrontPriceSemantics("$24.00", "$18.00")).toEqual({
      isSale: true,
      originalLabel: "Original price",
      regularText: "$24.00",
      saleLabel: "Sale price",
      saleText: "$18.00",
    });
  });

  it("keeps regular non-sale prices clean without Sale price or Original price labels", () => {
    expect(storefrontPriceSemantics("$24.00", null)).toEqual({
      isSale: false,
      regularText: "$24.00",
    });
    expect(storefrontPriceSemantics("$24.00")).toEqual({
      isSale: false,
      regularText: "$24.00",
    });
    expect(storefrontPriceSemantics(null, "$18.00")).toBeNull();
  });

  it("renders sr-only sale labels in PriceDisplay.astro and wires all storefront price views through it", () => {
    const priceDisplay = readFileSync("src/features/store-shell/PriceDisplay.astro", "utf8");
    expect(priceDisplay).toContain('<span class="sr-only">{semantics.originalLabel} </span><s data-regular-price>{semantics.regularText}</s>');
    expect(priceDisplay).toContain('<span class="sr-only">{semantics.saleLabel} </span><strong data-sale-price>{semantics.saleText}</strong>');
    expect(priceDisplay).toContain('<strong data-regular-price data-variant-price={variantPrice ? "" : undefined}>{semantics.regularText}</strong>');

    const globalCss = readFileSync("src/features/store-shell/global.css", "utf8");
    expect(globalCss).toContain(".sr-only");
    expect(globalCss).toContain("clip-path: inset(50%)");

    for (const file of [
      "src/features/store-shell/MerchCatalog.astro",
      "src/features/commerce-catalog/CommerceCatalog.astro",
      "src/pages/products/[id].astro",
      "src/features/guest-cart/GuestCart.astro",
      "src/features/managed-product-availability/ManagedProductAvailability.astro",
      "src/features/unmanaged-product-sellability/UnmanagedProductSellability.astro",
    ]) {
      const source = readFileSync(file, "utf8");
      expect(source, `${file} should use PriceDisplay`).toContain("<PriceDisplay");
      expect(source, `${file} should not inline raw struck-through sale markup`).not.toContain("<s data-regular-price>");
    }
  });
});

describe("AddToCart and GuestCart always-mounted live regions", () => {
  it("keeps AddToCart live regions mounted without hidden and separates polite status from alerts", () => {
    const addToCart = readFileSync("src/features/guest-cart/AddToCart.astro", "utf8");
    expect(addToCart).toContain('<p data-add-to-cart-status role="status" aria-live="polite" aria-atomic="true"></p>');
    expect(addToCart).toContain('<p data-add-to-cart-alert role="alert" aria-live="assertive" aria-atomic="true"></p>');
    expect(addToCart).toContain('<p class="sr-only" data-add-to-cart-qty-status role="status" aria-live="polite" aria-atomic="true"></p>');
    expect(addToCart).not.toMatch(/data-add-to-cart-status[^>]*\bhidden\b/u);

    const productPage = readFileSync("src/pages/products/[id].astro", "utf8");
    expect(productPage).not.toContain("addStatus.hidden = true");

    const root = makeFakeElement();
    const status = makeFakeElement({ attributes: { role: "status", "aria-live": "polite" } });
    const alert = makeFakeElement({ attributes: { role: "alert", "aria-live": "assertive" } });
    root.childrenMap.set("[data-add-to-cart-status]", status);
    root.childrenMap.set("[data-add-to-cart-alert]", alert);

    setAddToCartStatus(root as unknown as Element, "Added to your cart.", false);
    expect(status.textContent).toBe("Added to your cart.");
    expect(status.hidden).toBe(false);
    expect(status.getAttribute("role")).toBe("status");
    expect(alert.textContent).toBe("");

    setAddToCartStatus(root as unknown as Element, "Out of stock.", true);
    expect(alert.textContent).toBe("Out of stock.");
    expect(alert.hidden).toBe(false);
    expect(alert.getAttribute("role")).toBe("alert");
    expect(status.textContent).toBe("");
    expect(status.getAttribute("role")).toBe("status");
  });

  it("announces quantity stepper changes and min/max bounds in the mounted polite live region", () => {
    const root = makeFakeElement();
    const input = makeFakeElement({ value: "1" });
    const qtyLive = makeFakeElement({ attributes: { role: "status", "aria-live": "polite" } });
    root.childrenMap.set("[data-add-to-cart-qty]", input);
    root.childrenMap.set("[data-add-to-cart-qty-status]", qtyLive);

    const inc = makeFakeElement({ dataset: { addToCartQtyStep: "1" } });
    const dec = makeFakeElement({ dataset: { addToCartQtyStep: "-1" } });
    inc.closestMap.set("[data-add-to-cart-root]", root);
    dec.closestMap.set("[data-add-to-cart-root]", root);

    stepQuantity(dec as unknown as HTMLElement);
    expect(input.value).toBe("1");
    expect(qtyLive.textContent).toBe("Quantity 1, minimum");

    stepQuantity(inc as unknown as HTMLElement);
    expect(input.value).toBe("2");
    expect(qtyLive.textContent).toBe("Quantity 2");

    input.value = "99";
    stepQuantity(inc as unknown as HTMLElement);
    expect(input.value).toBe("99");
    expect(qtyLive.textContent).toBe("Quantity 99, maximum");
  });

  it("keeps GuestCart live regions mounted across body swaps for updates, removals, and server errors", () => {
    const guestCart = readFileSync("src/features/guest-cart/GuestCart.astro", "utf8");
    expect(guestCart).toContain('data-guest-cart-notice data-guest-cart-status={page.notice ? "" : undefined} role="status" aria-live="polite" aria-atomic="true"');
    expect(guestCart).toContain('data-guest-cart-alert data-guest-cart-status={alertText ? "" : undefined} role="alert" aria-live="assertive" aria-atomic="true"');
    expect(guestCart).toContain("<div data-guest-cart-body>");

    const prevDocument = globalThis.document;
    const fakeBody = makeFakeElement();
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { activeElement: fakeBody, body: fakeBody },
    });
    try {
      const section = makeFakeElement({ attributes: { "data-cart-count": "2" } });
      const notice = makeFakeElement({ attributes: { role: "status", "aria-live": "polite" } });
      const alert = makeFakeElement({ attributes: { role: "alert", "aria-live": "assertive" } });
      const body = makeFakeElement();
      section.childrenMap.set("[data-guest-cart-notice]", notice);
      section.childrenMap.set("[data-guest-cart-alert]", alert);
      section.childrenMap.set("[data-guest-cart-body]", body);

      const nextSuccess = makeFakeElement({ attributes: { "data-cart-count": "1", "data-guest-checkout-admitted": "true" } });
      const nextBody = makeFakeElement();
      nextSuccess.childrenMap.set("[data-guest-cart-body]", nextBody);
      nextSuccess.childrenMap.set("[data-guest-cart-notice]", makeFakeElement());
      nextSuccess.childrenMap.set("[data-guest-cart-alert]", makeFakeElement());

      replaceCartSection(
        section as unknown as Element,
        nextSuccess as unknown as Element,
        null,
        "Removed Canvas Cap from your cart.",
      );
      expect(body.replacedWith).toBe(nextBody);
      expect(section.replacedWith).toBeUndefined();
      expect(section.getAttribute("data-cart-count")).toBe("1");
      expect(notice.textContent).toBe("Removed Canvas Cap from your cart.");
      expect(notice.hasAttribute("data-guest-cart-status")).toBe(true);
      expect(alert.textContent).toBe("");
      expect(alert.hasAttribute("data-guest-cart-status")).toBe(false);

      const nextError = makeFakeElement({ attributes: { "data-cart-count": "1" } });
      const nextErrorBody = makeFakeElement();
      nextError.childrenMap.set("[data-guest-cart-body]", nextErrorBody);
      nextError.childrenMap.set("[data-guest-cart-notice]", makeFakeElement());
      nextError.childrenMap.set(
        "[data-guest-cart-alert]",
        makeFakeElement({ textContent: "That cart change could not be made." }),
      );

      replaceCartSection(
        section as unknown as Element,
        nextError as unknown as Element,
        null,
        "",
      );
      expect(alert.textContent).toBe("That cart change could not be made.");
      expect(alert.hasAttribute("data-guest-cart-status")).toBe(true);
      expect(notice.textContent).toBe("");
      expect(notice.hasAttribute("data-guest-cart-status")).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: prevDocument,
      });
    }
  });
});

describe("GuestCheckout live regions, validation summary, and form semantics", () => {
  it("mounts checkout status, validation summary, and coupon live regions and uses fieldset/legend semantics", () => {
    const checkout = readFileSync("src/features/guest-cart/GuestCheckout.astro", "utf8");

    expect(checkout).toContain('<p data-checkout-status role="status" aria-live="polite" aria-atomic="true"></p>');
    expect(checkout).toContain('data-checkout-validation-summary data-guest-cart-status={hasTopAlert ? "" : undefined} role="alert" aria-live="assertive" aria-atomic="true"');
    expect(checkout).toContain('data-checkout-field-error-summary');
    expect(checkout).toContain('<fieldset class="guest-cart-delivery" data-guest-cart-delivery>');
    expect(checkout).toContain("<legend>Delivery address</legend>");
    expect(checkout).toContain('<fieldset class="guest-cart-delivery" data-guest-cart-billing');
    expect(checkout).toContain("<legend>Billing address</legend>");
    expect(checkout).toContain('<fieldset class="guest-cart-coupon" data-guest-cart-coupon-box data-coupons-on>');
    expect(checkout).toContain('<legend class="sr-only">Discount codes</legend>');
    expect(checkout).toContain('id="guest-cart-coupon-note" role="alert" aria-live="assertive" aria-atomic="true" data-guest-cart-coupon-error');
    expect(checkout).toContain('data-guest-cart-coupon-status role="status" aria-live="polite" aria-atomic="true"');
    expect(checkout).toContain('aria-invalid={couponHasError ? "true" : undefined}');
    expect(checkout).toContain('for="guest-cart-news"');
    expect(checkout).toContain('id="guest-cart-news"');
    expect(checkout).toContain('for="guest-cart-billing-same"');
    expect(checkout).toContain('id="guest-cart-billing-same"');
  });

  it("announces checkout submission and coupon apply/remove actions cleanly in mounted live regions", () => {
    const root = makeFakeElement();
    const form = makeFakeElement();
    const checkoutButton = makeFakeElement({ textContent: "Continue to secure checkout" });
    const checkoutStatus = makeFakeElement({ attributes: { role: "status", "aria-live": "polite" } });
    const couponStatus = makeFakeElement({ attributes: { role: "status", "aria-live": "polite" } });
    root.childrenMap.set("[data-checkout-status]", checkoutStatus);
    root.childrenMap.set("[data-guest-cart-coupon-status]", couponStatus);
    form.childrenMap.set("[data-guest-cart-checkout]", checkoutButton);

    const applyButton = makeFakeElement({ matchesSelectors: ["[data-guest-cart-coupon-apply]"] });
    announceCheckoutSubmit(
      root as unknown as Element,
      form as unknown as HTMLFormElement,
      applyButton as unknown as HTMLElement,
    );
    expect(couponStatus.textContent).toBe("Applying discount code…");
    expect(checkoutButton.textContent).toBe("Continue to secure checkout");

    const removeButton = makeFakeElement({ attributes: { name: "couponRemove" } });
    announceCheckoutSubmit(
      root as unknown as Element,
      form as unknown as HTMLFormElement,
      removeButton as unknown as HTMLElement,
    );
    expect(couponStatus.textContent).toBe("Removing discount code…");
    expect(checkoutButton.textContent).toBe("Continue to secure checkout");

    announceCheckoutSubmit(
      root as unknown as Element,
      form as unknown as HTMLFormElement,
      checkoutButton as unknown as HTMLElement,
    );
    expect(checkoutButton.textContent).toBe("Opening secure checkout…");
    expect(checkoutStatus.textContent).toBe("Opening secure checkout…");
  });
});
