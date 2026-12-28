import { describe, expect, it } from "vitest";
import {
  isCouponSubmitter,
  renderBilling,
  validateCheckoutFormData,
} from "../../starter/src/features/guest-cart/checkout-script.js";
import { readContactForm } from "../../starter/src/features/guest-cart/server-cart.js";
import {
  ENABLED_SHIPPING_COUNTRIES,
  resolveDeliveryCountry,
  resolvePostalInputMode,
} from "../../starter/src/features/guest-cart/server-view.js";

function makeForm(entries: Record<string, string | null | undefined>): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(entries)) {
    if (v !== null && v !== undefined) form.set(k, v);
  }
  return form;
}

const VALID_US_PHYSICAL = {
  email: "shopper@example.test",
  "delivery[name]": "Ada Lovelace",
  "delivery[line1]": "100 Main St",
  "delivery[city]": "Asheville",
  "delivery[region]": "NC",
  "delivery[postalCode]": "02138",
  "delivery[country]": "US",
  billingSame: "on",
};

describe("Checkout UX defaults, billing collapse, input hygiene, and client validation", () => {
  it("pre-selects US on fresh single-country checkout while preserving posted/restored values", () => {
    expect(resolveDeliveryCountry(null)).toBe("US");
    expect(resolveDeliveryCountry(undefined, ENABLED_SHIPPING_COUNTRIES)).toBe("US");
    expect(
      resolveDeliveryCountry(null, [
        { code: "US", name: "United States" },
        { code: "CA", name: "Canada" },
      ]),
    ).toBe("");
    // Posted/restored values always win, including explicit empty or alternate codes.
    expect(resolveDeliveryCountry({ "delivery[country]": "" })).toBe("");
    expect(resolveDeliveryCountry({ "delivery[country]": "ca" })).toBe("CA");
    expect(resolveDeliveryCountry({ "delivery[country]": "us" })).toBe("US");
  });

  it("toggles billing fieldset visibility from the same-as-delivery checkbox", () => {
    const prevHtmlElement = globalThis.HTMLElement;
    const prevHtmlInputElement = globalThis.HTMLInputElement;
    class FakeElement {}
    class FakeInput extends FakeElement {
      checked = true;
    }
    class FakeFieldset extends FakeElement {
      hidden = false;
    }
    Object.assign(globalThis, { HTMLElement: FakeElement, HTMLInputElement: FakeInput });
    try {
      const same = new FakeInput();
      const billing = new FakeFieldset();
      const root = {
        querySelector: (selector: string) => {
          if (selector === "[data-guest-cart-billing-same]") return same;
          if (selector === "[data-guest-cart-billing]") return billing;
          return null;
        },
      } as unknown as Element;

      renderBilling(root);
      expect(billing.hidden).toBe(true);

      same.checked = false;
      renderBilling(root);
      expect(billing.hidden).toBe(false);

      same.checked = true;
      renderBilling(root);
      expect(billing.hidden).toBe(true);
    } finally {
      Object.assign(globalThis, { HTMLElement: prevHtmlElement, HTMLInputElement: prevHtmlInputElement });
    }
  });

  it("applies numeric inputmode only to US-only delivery postal codes while keeping billing and multi-country alphanumeric", () => {
    expect(resolvePostalInputMode("delivery")).toBe("numeric");
    expect(resolvePostalInputMode("billing")).toBeUndefined();
    expect(
      resolvePostalInputMode("delivery", [
        { code: "US", name: "United States" },
        { code: "CA", name: "Canada" },
      ]),
    ).toBeUndefined();
    expect(resolvePostalInputMode("delivery", [{ code: "CA", name: "Canada" }])).toBeUndefined();
  });

  it("positive rejection corpus: blocks every invalid Start/Pay case and stays a strict subset of server rejection", () => {
    const positiveRejectionCases: Array<{
      name: string;
      data: Record<string, string | null>;
      needsDelivery: boolean;
      requirePhone: boolean;
      expectedField: string;
    }> = [
      { name: "empty email", data: { ...VALID_US_PHYSICAL, email: "" }, needsDelivery: true, requirePhone: false, expectedField: "email" },
      { name: "malformed email missing @", data: { ...VALID_US_PHYSICAL, email: "shopper.example.test" }, needsDelivery: true, requirePhone: false, expectedField: "email" },
      { name: "malformed email missing tld", data: { ...VALID_US_PHYSICAL, email: "shopper@localhost" }, needsDelivery: true, requirePhone: false, expectedField: "email" },
      { name: "missing required phone", data: { ...VALID_US_PHYSICAL, phone: "" }, needsDelivery: true, requirePhone: true, expectedField: "phone" },
      { name: "missing delivery recipient", data: { ...VALID_US_PHYSICAL, "delivery[name]": "" }, needsDelivery: true, requirePhone: false, expectedField: "delivery[name]" },
      { name: "missing delivery line1", data: { ...VALID_US_PHYSICAL, "delivery[line1]": "" }, needsDelivery: true, requirePhone: false, expectedField: "delivery[line1]" },
      { name: "missing delivery city", data: { ...VALID_US_PHYSICAL, "delivery[city]": "" }, needsDelivery: true, requirePhone: false, expectedField: "delivery[city]" },
      { name: "missing delivery postalCode", data: { ...VALID_US_PHYSICAL, "delivery[postalCode]": "" }, needsDelivery: true, requirePhone: false, expectedField: "delivery[postalCode]" },
      { name: "missing delivery country", data: { ...VALID_US_PHYSICAL, "delivery[country]": "" }, needsDelivery: true, requirePhone: false, expectedField: "delivery[country]" },
      { name: "missing US delivery state", data: { ...VALID_US_PHYSICAL, "delivery[region]": "" }, needsDelivery: true, requirePhone: false, expectedField: "delivery[region]" },
      { name: "invalid US state code", data: { ...VALID_US_PHYSICAL, "delivery[region]": "XX" }, needsDelivery: true, requirePhone: false, expectedField: "delivery[region]" },
      { name: "invalid US ZIP letters", data: { ...VALID_US_PHYSICAL, "delivery[postalCode]": "ABCDE" }, needsDelivery: true, requirePhone: false, expectedField: "delivery[postalCode]" },
      { name: "invalid US ZIP too short", data: { ...VALID_US_PHYSICAL, "delivery[postalCode]": "2880" }, needsDelivery: true, requirePhone: false, expectedField: "delivery[postalCode]" },
      { name: "separate billing missing name", data: { ...VALID_US_PHYSICAL, billingSame: null }, needsDelivery: true, requirePhone: false, expectedField: "billing[name]" },
      { name: "digital order missing billing country", data: { email: "a@b.test", "billing[name]": "Ada", "billing[line1]": "1 Way", "billing[city]": "Boston", "billing[postalCode]": "02138", "billing[country]": "" }, needsDelivery: false, requirePhone: false, expectedField: "billing[country]" },
    ];

    for (const tc of positiveRejectionCases) {
      const form = makeForm(tc.data);
      const clientErr = validateCheckoutFormData(form, { needsDelivery: tc.needsDelivery, requirePhone: tc.requirePhone });
      expect(clientErr, `${tc.name} must be rejected client-side`).not.toBeNull();
      expect(clientErr!.field).toBe(tc.expectedField);
      const serverRes = readContactForm(form, tc.needsDelivery, tc.requirePhone);
      expect(serverRes.error, tc.name).toMatchObject({ field: tc.expectedField, message: clientErr!.message });
    }
  });

  it("points to the state, then the ZIP, and keeps separate billing through both corrections", () => {
    const form = makeForm({
      ...VALID_US_PHYSICAL, billingSame: null, "delivery[region]": "Mass.", "delivery[postalCode]": "2138",
      "billing[name]": "Pat", "billing[line1]": "1 King St", "billing[city]": "Toronto",
      "billing[country]": "CA", "billing[postalCode]": "M5H 1A1",
    });
    const read = () => readContactForm(form, true);
    expect(read()).toMatchObject({ contact: null, error: { field: "delivery[region]" }, values: { "delivery[postalCode]": "2138" } });
    form.set("delivery[region]", "Massachusetts");
    expect(read()).toMatchObject({ contact: null, error: { field: "delivery[postalCode]" }, values: { "billing[postalCode]": "M5H 1A1" } });
    form.set("delivery[postalCode]", "02138");
    expect(read().contact).toMatchObject({ delivery: { postalCode: "02138" }, billing: { postalCode: "M5H 1A1" } });
  });

  it("acceptance corpus: accepts leading-zero US ZIP, ZIP+4 hyphenated and hyphenless, full state names, and separate billing", () => {
    const validCases = [
      { name: "leading-zero 5-digit ZIP", data: { ...VALID_US_PHYSICAL, "delivery[postalCode]": "02138" }, needsDelivery: true, requirePhone: false },
      { name: "hyphenated ZIP+4", data: { ...VALID_US_PHYSICAL, "delivery[postalCode]": "02138-1234" }, needsDelivery: true, requirePhone: false },
      { name: "hyphenless 9-digit ZIP+4", data: { ...VALID_US_PHYSICAL, "delivery[postalCode]": "021381234" }, needsDelivery: true, requirePhone: false },
      { name: "full US state name", data: { ...VALID_US_PHYSICAL, "delivery[region]": "North Carolina" }, needsDelivery: true, requirePhone: false },
      { name: "DC delivery", data: { ...VALID_US_PHYSICAL, "delivery[region]": "District of Columbia", "delivery[postalCode]": "20001" }, needsDelivery: true, requirePhone: false },
      {
        name: "separate international billing address",
        data: {
          ...VALID_US_PHYSICAL,
          billingSame: null,
          "billing[name]": "Ada",
          "billing[line1]": "10 Downing",
          "billing[city]": "London",
          "billing[postalCode]": "SW1A 2AA",
          "billing[country]": "GB",
        },
        needsDelivery: true,
        requirePhone: false,
      },
      {
        name: "digital order with Canadian billing postal code",
        data: {
          email: "shopper@example.test",
          "billing[name]": "Ada",
          "billing[line1]": "1 King St",
          "billing[city]": "Toronto",
          "billing[postalCode]": "M5H 1A1",
          "billing[country]": "CA",
        },
        needsDelivery: false,
        requirePhone: false,
      },
    ];

    for (const tc of validCases) {
      const form = makeForm(tc.data);
      expect(validateCheckoutFormData(form, { needsDelivery: tc.needsDelivery, requirePhone: tc.requirePhone }), tc.name).toBeNull();
      expect(readContactForm(form, tc.needsDelivery, tc.requirePhone).error, tc.name).toBeNull();
    }
  });

  it("coupon apply and remove submitters bypass Pay/Start client validation", () => {
    const fakeApply = { matches: (sel: string) => sel === "[data-guest-cart-coupon-apply]", getAttribute: () => null } as unknown as HTMLElement;
    const fakeRemove = { matches: () => false, getAttribute: (n: string) => (n === "name" ? "couponRemove" : null) } as unknown as HTMLElement;
    const fakePay = { matches: () => false, getAttribute: () => null } as unknown as HTMLElement;
    expect(isCouponSubmitter(fakeApply)).toBe(true);
    expect(isCouponSubmitter(fakeRemove)).toBe(true);
    expect(isCouponSubmitter(fakePay)).toBe(false);
    expect(isCouponSubmitter(null)).toBe(false);
  });
});
