import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

/** The phone field itself and its wiring to Commerce's requirement (template-store#285). */
describe("guest checkout phone field", () => {
  it("renders a labelled tel input only when Commerce requires a phone number", () => {
    const template = readFileSync(resolve("src/features/guest-cart/GuestCheckout.astro"), "utf8");
    expect(template).toContain('requirePhoneNumber = false');
    expect(template).toContain('for="guest-cart-phone"');
    expect(template).toMatch(/id="guest-cart-phone" name="phone" data-guest-cart-phone type="tel" maxlength="64" autocomplete="tel" inputmode="tel" required value=\{value\("phone"\)\}/u);
    expect(template).toContain('data-guest-cart-contact-error="phone"');
    // The input only exists under the requirement, so no-phone checkout is unchanged.
    expect(template.indexOf('name="phone"')).toBeGreaterThan(template.indexOf("requirePhoneNumber &&"));
    expect(template.indexOf('name="phone"')).toBeLessThan(template.indexOf('data-guest-cart-contact-error="phone"'));
  });

  it("reads the requirement from Commerce, validates with it and maps a phone refusal to the field", () => {
    const page = readFileSync(resolve("src/pages/checkout/index.astro"), "utf8");
    expect(page).toContain("readContactRequirements");
    expect(page).toContain("readContactForm(form, page.view.needsDelivery, contactRequirements.requirePhoneNumber)");
    expect(page).toContain("requirePhoneNumber={contactRequirements.requirePhoneNumber}");
    expect(page).toContain('/phone/iu');
    expect(page).toContain('field: "phone"');
  });
});
