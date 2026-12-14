import { hydrateServerCartForms } from "./cart-script.js";

export type ClientCheckoutValidationError = Readonly<{ field: string; inputId: string; label: string; message: string }>;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const CTRL_RE = /[\u0000-\u001f\u007f]/u;
const COUNTRY_RE = /^[A-Za-z]{2}$/u;
const US_ZIP_RE = /^(?:\d{5}(?:-\d{4})?|\d{9})$/u;
const US_STATES = new Set("AL|ALABAMA|AK|ALASKA|AZ|ARIZONA|AR|ARKANSAS|CA|CALIFORNIA|CO|COLORADO|CT|CONNECTICUT|DE|DELAWARE|FL|FLORIDA|GA|GEORGIA|HI|HAWAII|ID|IDAHO|IL|ILLINOIS|IN|INDIANA|IA|IOWA|KS|KANSAS|KY|KENTUCKY|LA|LOUISIANA|ME|MAINE|MD|MARYLAND|MA|MASSACHUSETTS|MI|MICHIGAN|MN|MINNESOTA|MS|MISSISSIPPI|MO|MISSOURI|MT|MONTANA|NE|NEBRASKA|NV|NEVADA|NH|NEW HAMPSHIRE|NJ|NEW JERSEY|NM|NEW MEXICO|NY|NEW YORK|NC|NORTH CAROLINA|ND|NORTH DAKOTA|OH|OHIO|OK|OKLAHOMA|OR|OREGON|PA|PENNSYLVANIA|RI|RHODE ISLAND|SC|SOUTH CAROLINA|SD|SOUTH DAKOTA|TN|TENNESSEE|TX|TEXAS|UT|UTAH|VT|VERMONT|VA|VIRGINIA|WA|WASHINGTON|WV|WEST VIRGINIA|WI|WISCONSIN|WY|WYOMING|DC|DISTRICT OF COLUMBIA".split("|"));
const REQ = ["name", "line1", "city", "postalCode", "country"] as const;
const LABELS: Readonly<Record<string, string>> = {
  email: "Email", phone: "Phone number", name: "Recipient", line1: "Address line 1", city: "City", region: "State or region", postalCode: "Postal code", country: "Country",
};

const inputId = (n: string) => `guest-cart-${n.replace(/\[|\]/gu, (b) => (b === "[" ? "-" : "")).replace(/[A-Z]/gu, (c) => `-${c.toLowerCase()}`)}`;
const labelOf = (f: string) => {
  const m = /^(delivery|billing)\[(.+)\]$/u.exec(f);
  if (!m) return LABELS[f] ?? f;
  const base = LABELS[m[2]!] ?? m[2]!;
  return m[1] === "billing" ? (m[2] === "name" ? "Billing name" : `Billing ${base.toLowerCase()}`) : base;
};
const fail = (field: string, message: string): ClientCheckoutValidationError => ({ field, inputId: inputId(field), label: labelOf(field), message });
const val = (form: FormData, name: string, max = 200) => (typeof form.get(name) === "string" ? (form.get(name) as string).trim().slice(0, max) : "");

export function validateCheckoutFormData(
  form: FormData,
  opts: Readonly<{ needsDelivery: boolean; requirePhone: boolean }>,
): ClientCheckoutValidationError | null {
  const email = val(form, "email", 254);
  if (!email) return fail("email", "Enter your email address to continue.");
  if (!EMAIL_RE.test(email)) return fail("email", "Enter a valid email address to continue.");
  const phone = val(form, "phone", 64);
  if (phone && CTRL_RE.test(phone)) return fail("phone", "Enter a valid phone number to continue.");
  if (opts.requirePhone && !phone) return fail("phone", "Enter your phone number to continue.");
  const checkAddr = (kind: "delivery" | "billing", msg: string) => {
    for (const f of REQ) if (!val(form, `${kind}[${f}]`)) return fail(`${kind}[${f}]`, msg);
    return null;
  };
  if (opts.needsDelivery) {
    const miss = checkAddr("delivery", "Complete the recipient, address, city, postal code, and country fields.");
    if (miss) return miss;
    const c = val(form, "delivery[country]").toUpperCase();
    if (!COUNTRY_RE.test(c)) return fail("delivery[country]", "Choose a country this store ships to.");
    if (c === "US") {
      const r = val(form, "delivery[region]");
      if (!r || !US_STATES.has(r.toUpperCase())) return fail("delivery[region]", "Enter a state for United States delivery.");
      if (!US_ZIP_RE.test(val(form, "delivery[postalCode]"))) return fail("delivery[postalCode]", "Enter a valid 5-digit or ZIP+4 US postal code.");
    }
  }
  if (!(opts.needsDelivery && form.get("billingSame") !== null)) {
    const msg = "Complete the billing name, address, city, postal code, and country fields.";
    const miss = checkAddr("billing", msg);
    if (miss) return miss;
    if (!COUNTRY_RE.test(val(form, "billing[country]"))) return fail("billing[country]", msg);
  }
  return null;
}

export function isCouponSubmitter(el: HTMLElement | null): boolean {
  return Boolean(el?.matches("[data-guest-cart-coupon-apply]") || el?.getAttribute("name") === "couponRemove");
}

export function renderBilling(root: Element): void {
  const same = root.querySelector("[data-guest-cart-billing-same]");
  const billing = root.querySelector("[data-guest-cart-billing]");
  if (billing instanceof HTMLElement && same instanceof HTMLInputElement) billing.hidden = same.checked;
}

export function showClientValidationError(root: Element, err: ClientCheckoutValidationError): void {
  for (const prev of root.querySelectorAll<HTMLElement>("[aria-invalid=true]")) prev.removeAttribute("aria-invalid");
  const summary = root.querySelector<HTMLElement>("[data-checkout-validation-summary]");
  if (summary) {
    summary.textContent = "";
    const p = document.createElement("p");
    p.setAttribute("data-checkout-field-error-summary", "");
    const a = document.createElement("a");
    a.href = `#${err.inputId}`;
    a.textContent = err.label;
    p.append("Please fix ", a, `: ${err.message}`);
    summary.append(p);
  }
  const target = root.querySelector<HTMLElement>(`#${CSS.escape(err.inputId)}`);
  if (target) { target.setAttribute("aria-invalid", "true"); target.focus(); }
  else summary?.scrollIntoView?.({ block: "center" });
}

export function announceCheckoutSubmit(root: Element, form: HTMLFormElement, submitter: HTMLElement | null): void {
  const status = root.querySelector<HTMLElement>("[data-checkout-status]");
  if (isCouponSubmitter(submitter)) {
    const cs = root.querySelector<HTMLElement>("[data-guest-cart-coupon-status]") ?? status;
    if (cs) cs.textContent = submitter?.getAttribute("name") === "couponRemove" ? "Removing discount code…" : "Applying discount code…";
    return;
  }
  const button = form.querySelector<HTMLButtonElement>("[data-guest-cart-checkout]");
  if (button) button.textContent = "Opening secure checkout…";
  if (status) status.textContent = "Opening secure checkout…";
}

export function hydrateServerCheckout(): void {
  hydrateServerCartForms();
  const root = document.querySelector("[data-server-checkout]");
  if (!root) return;
  renderBilling(root);
  root.querySelector("[data-guest-cart-billing-same]")?.addEventListener("change", () => renderBilling(root));
  const invalid = root.querySelector<HTMLElement>("[aria-invalid=true]");
  if (invalid) invalid.focus();
  else Array.from(root.querySelectorAll<HTMLElement>("[role=alert]")).find((el) => Boolean(el.textContent?.trim()))?.scrollIntoView?.({ block: "center" });
  window.addEventListener("pageshow", (event) => {
    const form = root.querySelector<HTMLFormElement>("[data-checkout-form]");
    if (form) delete form.dataset.submitting;
    if (event.persisted) window.location.reload();
  });
  root.querySelector("[data-checkout-form]")?.addEventListener("submit", (event) => {
    const form = event.currentTarget as HTMLFormElement;
    if (form.dataset.submitting === "true") { event.preventDefault(); return; }
    const submitter = (event as SubmitEvent).submitter ?? null;
    if (!isCouponSubmitter(submitter)) {
      const err = validateCheckoutFormData(new FormData(form), {
        needsDelivery: Boolean(form.querySelector("[data-guest-cart-delivery]")),
        requirePhone: Boolean(form.querySelector<HTMLInputElement>("[data-guest-cart-phone]")?.required),
      });
      if (err) { event.preventDefault(); showClientValidationError(root, err); return; }
    }
    form.dataset.submitting = "true";
    announceCheckoutSubmit(root, form, submitter);
  });
}
