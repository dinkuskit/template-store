import { afterEach, describe, expect, it } from "vitest";

import { storefrontPriceSemantics } from "../../src/features/store-shell/index.js";
import {
  hydrateServerCartForms,
  replaceCartSection,
  sameAddOptions,
  setAddToCartStatus,
  stepQuantity,
} from "../../src/features/guest-cart/cart-script.js";
import { announceCheckoutSubmit } from "../../src/features/guest-cart/checkout-script.js";

interface FakeElement {
  attributes: Map<string, string>;
  dataset: Record<string, string | undefined>;
  hidden: boolean;
  disabled: boolean;
  isConnected: boolean;
  textContent: string;
  value: string;
  defaultValue: string;
  action: string;
  focused: boolean;
  replacedWith?: FakeElement;
  childrenMap: Map<string, FakeElement>;
  childrenListMap: Map<string, FakeElement[]>;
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
  defaultValue?: string;
  action?: string;
  matchesSelectors?: readonly string[];
} = {}): FakeElement {
  const attributes = new Map<string, string>(Object.entries(options.attributes ?? {}));
  const matchesSet = new Set(options.matchesSelectors ?? []);
  const el: FakeElement = {
    attributes,
    dataset: { ...(options.dataset ?? {}) },
    hidden: false,
    disabled: false,
    isConnected: true,
    textContent: options.textContent ?? "",
    value: options.value ?? "",
    defaultValue: options.defaultValue ?? options.value ?? "",
    action: options.action ?? "",
    focused: false,
    childrenMap: new Map(),
    childrenListMap: new Map(),
    closestMap: new Map(),
    containsSet: new Set(),
    querySelector(selector: string) {
      return el.childrenMap.get(selector) ?? el.childrenListMap.get(selector)?.[0] ?? null;
    },
    querySelectorAll(selector: string) {
      const list = el.childrenListMap.get(selector);
      if (list) return list;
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
      el.isConnected = false;
      el.replacedWith = next;
    },
    focus() {
      el.focused = true;
    },
  };
  return el;
}

const origWindow = globalThis.window;
const origDocument = globalThis.document;
const origFetch = globalThis.fetch;
const origDOMParser = globalThis.DOMParser;
const origHTMLFormElement = globalThis.HTMLFormElement;
const origHTMLElement = globalThis.HTMLElement;
const origFormData = globalThis.FormData;
const origLocation = globalThis.location;

afterEach(() => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: origWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: origDocument });
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: origFetch });
  Object.defineProperty(globalThis, "DOMParser", { configurable: true, value: origDOMParser });
  Object.defineProperty(globalThis, "HTMLFormElement", { configurable: true, value: origHTMLFormElement });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: origHTMLElement });
  Object.defineProperty(globalThis, "FormData", { configurable: true, value: origFormData });
  Object.defineProperty(globalThis, "location", { configurable: true, value: origLocation });
});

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
});

describe("cart live regions, stepper announcements, and stale-refresh ordering", () => {
  it("keeps completed Add feedback tied to the submitted product options", () => {
    const input = (entries: ReadonlyArray<readonly [string, string]>) => {
      const data = new FormData();
      for (const [name, value] of entries) data.append(name, value);
      return data;
    };
    const chosen = input([["productId", "hoodie"], ["options[Color]", "Black"], ["options[Size]", "Small"], ["quantity", "1"]]);
    expect(sameAddOptions(chosen, input([["options[Color]", "Black"], ["options[Size]", "Large"]]))).toBe(false);
    expect(sameAddOptions(chosen, input([["options[Color]", "Gray"], ["options[Size]", "Small"]]))).toBe(false);
    expect(sameAddOptions(chosen, input([["options[Color]", "Black"]]))).toBe(false);
    expect(sameAddOptions(chosen, input([["options[Color]", "Black"], ["options[Size]", "Small"], ["quantity", "2"]]))).toBe(true);
    expect(sameAddOptions(input([["id", "hat"], ["quantity", "1"]]), input([["id", "hat"], ["quantity", "2"]]))).toBe(true);
  });

  it("updates AddToCart polite status and assertive alert regions without toggling hidden or mutating role", () => {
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

  it("keeps live regions mounted across body swaps and routes notices vs alerts cleanly", () => {
    const fakeBody = makeFakeElement();
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { activeElement: fakeBody, body: fakeBody },
    });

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
    expect(body.isConnected).toBe(false);
    expect(section.isConnected).toBe(true);
    expect(notice.textContent).toBe("Removed Canvas Cap from your cart.");
    expect(notice.hasAttribute("data-guest-cart-status")).toBe(true);
    expect(alert.textContent).toBe("");
    expect(alert.hasAttribute("data-guest-cart-status")).toBe(false);

    const nextError = makeFakeElement({ attributes: { "data-cart-count": "1" } });
    nextError.childrenMap.set("[data-guest-cart-body]", makeFakeElement());
    nextError.childrenMap.set("[data-guest-cart-notice]", makeFakeElement());
    nextError.childrenMap.set(
      "[data-guest-cart-alert]",
      makeFakeElement({ textContent: "That cart change could not be made." }),
    );
    section.childrenMap.set("[data-guest-cart-body]", nextBody);

    replaceCartSection(section as unknown as Element, nextError as unknown as Element, null, "");
    expect(alert.textContent).toBe("That cart change could not be made.");
    expect(alert.hasAttribute("data-guest-cart-status")).toBe(true);
    expect(notice.textContent).toBe("");
    expect(notice.hasAttribute("data-guest-cart-status")).toBe(false);
  });

  it("rejects a delayed pre-save refresh response after a cart save completes while keeping live regions mounted", async () => {
    class FakeHTMLFormElement {
      action = "/cart/update";
      matches(selector: string) {
        return selector === "[data-cart-change-form]";
      }
      closest() {
        return null;
      }
    }
    class FakeHTMLElement {
      matches() {
        return false;
      }
    }
    class FakeFormData {
      get() {
        return null;
      }
    }

    const docListeners = new Map<string, Array<(event: unknown) => void>>();
    const winListeners = new Map<string, Array<(event: unknown) => void>>();
    const fakeBody = makeFakeElement();

    function makeCartSnapshot(qty: string) {
      const snap = makeFakeElement({ attributes: { "data-cart-count": qty, "data-guest-checkout-admitted": "false" } });
      const snapBody = makeFakeElement({ dataset: { qty } });
      const qtyInput = makeFakeElement({ value: qty, defaultValue: qty });
      snapBody.childrenMap.set("[data-guest-cart-qty]", qtyInput);
      snap.childrenMap.set("[data-guest-cart-body]", snapBody);
      snap.childrenMap.set("[data-guest-cart-notice]", makeFakeElement());
      snap.childrenMap.set("[data-guest-cart-alert]", makeFakeElement());
      return { snap, snapBody, qtyInput };
    }

    const initial = makeCartSnapshot("1");
    const section = initial.snap;
    const notice = section.childrenMap.get("[data-guest-cart-notice]")!;
    const alert = section.childrenMap.get("[data-guest-cart-alert]")!;
    let currentBody = initial.snapBody;
    let currentQty = initial.qtyInput;

    // Keep section queries synchronized when [data-guest-cart-body] is replaced in place.
    const wireReplace = (bodyEl: FakeElement) => {
      const origReplace = bodyEl.replaceWith.bind(bodyEl);
      bodyEl.replaceWith = (nextBody: FakeElement) => {
        origReplace(nextBody);
        currentBody = nextBody;
        currentQty = nextBody.childrenMap.get("[data-guest-cart-qty]")!;
        section.childrenMap.set("[data-guest-cart-body]", nextBody);
        section.childrenListMap.set("[data-guest-cart-qty]", [currentQty]);
        wireReplace(nextBody);
      };
    };
    wireReplace(currentBody);
    section.childrenListMap.set("[data-guest-cart-qty]", [currentQty]);

    const fakeWindow = {
      dispatchEvent() {
        return true;
      },
      addEventListener(type: string, fn: (event: unknown) => void) {
        const list = winListeners.get(type) ?? [];
        list.push(fn);
        winListeners.set(type, list);
      },
    };
    const fakeDocument = {
      cookie: "dk_cart_count=1",
      visibilityState: "visible",
      activeElement: fakeBody,
      body: fakeBody,
      querySelector(selector: string) {
        return selector === "[data-server-cart]" ? section : null;
      },
      querySelectorAll() {
        return [];
      },
      addEventListener(type: string, fn: (event: unknown) => void) {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      },
      removeEventListener() {},
    };

    const staleRefresh = Promise.withResolvers<Response>();
    const saveDone = Promise.withResolvers<void>();
    const staleHtml = "<section data-server-cart data-qty='1'></section>";
    const savedHtml = "<section data-server-cart data-qty='3'></section>";

    Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });
    Object.defineProperty(globalThis, "document", { configurable: true, value: fakeDocument });
    Object.defineProperty(globalThis, "location", { configurable: true, value: { href: "https://shop.test/cart" } });
    Object.defineProperty(globalThis, "HTMLFormElement", { configurable: true, value: FakeHTMLFormElement });
    Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: FakeHTMLElement });
    Object.defineProperty(globalThis, "FormData", { configurable: true, value: FakeFormData });
    Object.defineProperty(globalThis, "DOMParser", {
      configurable: true,
      value: class {
        parseFromString(html: string) {
          const qty = html.includes("data-qty='3'") ? "3" : "1";
          const built = makeCartSnapshot(qty);
          return {
            querySelector(selector: string) {
              return selector === "[data-server-cart]" ? built.snap : null;
            },
          };
        }
      },
    });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async (input: unknown) => {
        if (input === "/cart") return staleRefresh.promise;
        fakeDocument.cookie = "dk_cart_count=3";
        queueMicrotask(() => saveDone.resolve());
        return {
          ok: true,
          url: "https://shop.test/cart",
          text: async () => savedHtml,
        } as unknown as Response;
      },
    });

    hydrateServerCartForms();

    // 1. Trigger a passive return refresh while quantity is 1; hold its response.
    for (const listener of docListeners.get("visibilitychange") ?? []) listener({});

    // 2. Submit a cart save to quantity 3 while the stale qty-1 refresh is still in flight.
    const form = new FakeHTMLFormElement();
    for (const listener of docListeners.get("submit") ?? []) {
      listener({ target: form, submitter: null, preventDefault() {} });
    }
    await saveDone.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(section.isConnected).toBe(true);
    expect(currentBody.dataset.qty).toBe("3");
    expect(currentQty.value).toBe("3");
    expect(notice.textContent).toBe("Cart updated.");
    expect(alert.textContent).toBe("");

    // 3. Now release the delayed pre-save qty-1 refresh; it must be rejected and never revert qty 3.
    staleRefresh.resolve({
      ok: true,
      url: "https://shop.test/cart",
      text: async () => staleHtml,
    } as unknown as Response);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(currentBody.dataset.qty).toBe("3");
    expect(currentQty.value).toBe("3");
    expect(notice.textContent).toBe("Cart updated.");
    expect(section.childrenMap.get("[data-guest-cart-notice]")).toBe(notice);
    expect(section.childrenMap.get("[data-guest-cart-alert]")).toBe(alert);
  });
});

describe("checkout submit and coupon announcements", () => {
  it("announces checkout submission vs coupon apply/remove in their mounted live regions", () => {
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
