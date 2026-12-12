import { CART_COUNT_COOKIE_NAME } from "./cart-cookie-name.js";
import { GUEST_CART_MAX_QUANTITY } from "./intent.js";
import { installStorefrontWebMcp } from "./webmcp.js";

/**
 * The cart's page script only makes the store faster; every control is a plain form that works without it
 * (template-cart-real-form-20261113). It sends the same forms with fetch and swaps in what the server drew,
 * like Shopify's Section Rendering, and reads the item count from the readable cookie with no request.
 */
const BOUND = Symbol.for("dinkuskit.server-cart.bound");
const pendingAdds = new WeakSet<HTMLFormElement>();

export function readCartCount(cookie: string = typeof document === "undefined" ? "" : document.cookie): number {
  const match = new RegExp(`(?:^|;\\s*)${CART_COUNT_COOKIE_NAME}=(\\d{1,4})(?:;|$)`, "u").exec(cookie);
  return match ? Number(match[1]) : 0;
}

/** What the header's cart link says to a screen reader, whose aria-label hides the badge. */
export function cartNavLabel(count: number): string {
  return count === 0 ? "Cart" : `Cart, ${count} ${count === 1 ? "item" : "items"}`;
}

export function renderCartCount(count = readCartCount()): void {
  for (const link of document.querySelectorAll<HTMLElement>("[data-guest-cart-nav]")) link.setAttribute("aria-label", cartNavLabel(count));
  for (const badge of document.querySelectorAll<HTMLElement>("[data-guest-cart-count]")) {
    badge.textContent = String(count);
    badge.hidden = count === 0;
  }
  window.dispatchEvent(new CustomEvent("dinkus:cart-count", { detail: { count } }));
}

export function setAddToCartStatus(root: Element | null, message: string, isError: boolean): void {
  if (!root) return;
  const status = root.querySelector<HTMLElement>("[data-add-to-cart-status]");
  const alert = root.querySelector<HTMLElement>("[data-add-to-cart-alert]");
  if (isError) {
    if (status) status.textContent = "";
    if (alert) alert.textContent = message;
  } else {
    if (alert) alert.textContent = "";
    if (status) status.textContent = message;
  }
}

function setStatus(form: Element, message: string, isError: boolean): void {
  setAddToCartStatus(form.closest("[data-add-to-cart-root]"), message, isError);
}

export function sameAddOptions(submitted: FormData, current: FormData): boolean {
  const choices = (data: FormData) => Array.from(data).filter(([name]) => name.startsWith("options["));
  const previous = choices(submitted);
  const selected = choices(current);
  return previous.length === selected.length
    && previous.every(([name, value], i) => name === selected[i][0] && value === selected[i][1]);
}

async function submitAdd(form: HTMLFormElement, submitter: HTMLElement | null): Promise<void> {
  const button = submitter instanceof HTMLButtonElement ? submitter : form.querySelector<HTMLButtonElement>("button[type=submit]");
  if (pendingAdds.has(form) || button?.disabled) return;
  // A native disabled button drops focus. Keep it focusable while guarding repeat submissions here.
  pendingAdds.add(form);
  button?.setAttribute("aria-disabled", "true");
  // Clear prior message before the network round-trip so consecutive adds still announce in the mounted live region.
  setStatus(form, "", false);
  try {
    const submitted = new FormData(form);
    const response = await fetch("/cart/add.js", {
      method: "POST",
      body: submitted,
      headers: { accept: "application/json" },
      credentials: "same-origin",
    });
    const body = await response.json().catch(() => null) as
      | { ok?: boolean; cart?: { itemCount?: number }; error?: { message?: string } }
      | null;
    if (body?.ok) {
      renderCartCount(typeof body.cart?.itemCount === "number" ? body.cart.itemCount : readCartCount());
      // The cart contains the submitted item, not necessarily the option now shown on the product page.
      if (sameAddOptions(submitted, new FormData(form))) setStatus(form, "Added to your cart.", false);
    } else {
      setStatus(form, body?.error?.message ?? "That cart change could not be made.", true);
    }
  } catch {
    // The answer was lost, so the add may have been saved. Sending it again could add it twice: point to the cart instead.
    setStatus(form, "We could not tell whether that was added. Check your cart before adding it again.", true);
  } finally {
    button?.removeAttribute("aria-disabled");
    pendingAdds.delete(form);
  }
}

/** A failed enhancement still sends what the shopper submitted, as the plain form would. */
function submitPlainChange(action: string, body: FormData): void {
  const form = document.createElement("form");
  form.method = "post";
  form.action = action;
  form.hidden = true;
  for (const [name, value] of body) {
    if (typeof value !== "string") continue;
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.append(input);
  }
  document.body.append(form);
  HTMLFormElement.prototype.submit.call(form);
}

function syncCartLiveRegions(section: Element, next: Element, fallbackNotice = ""): void {
  const noticeEl = section.querySelector<HTMLElement>("[data-guest-cart-notice]");
  const alertEl = section.querySelector<HTMLElement>("[data-guest-cart-alert]");
  const nextAlert = next.querySelector<HTMLElement>("[data-guest-cart-alert]")?.textContent?.trim() ?? "";
  const nextNotice = next.querySelector<HTMLElement>("[data-guest-cart-notice]")?.textContent?.trim() ?? "";
  if (nextAlert) {
    if (noticeEl) {
      noticeEl.textContent = "";
      noticeEl.removeAttribute("data-guest-cart-status");
    }
    if (alertEl) {
      alertEl.textContent = nextAlert;
      alertEl.setAttribute("data-guest-cart-status", "");
    }
    return;
  }
  if (alertEl) {
    alertEl.textContent = "";
    alertEl.removeAttribute("data-guest-cart-status");
  }
  const message = nextNotice || fallbackNotice;
  if (noticeEl) {
    noticeEl.textContent = message;
    if (message) noticeEl.setAttribute("data-guest-cart-status", "");
    else noticeEl.removeAttribute("data-guest-cart-status");
  }
}

/** Keep focus on the same line control and keep live regions mounted across cart refreshes. */
export function replaceCartSection(
  section: Element,
  next: Element,
  beforeLock: Element | null = null,
  announcement = "",
): void {
  const active = document.activeElement === document.body ? beforeLock : document.activeElement;
  const line = active?.closest("[data-guest-cart-line]");
  const control = ["data-guest-cart-qty", "data-guest-cart-update", "data-guest-cart-remove"]
    .find((attribute) => active?.hasAttribute(attribute));
  const currentBody = section.querySelector("[data-guest-cart-body]");
  const nextBody = next.querySelector("[data-guest-cart-body]");
  let targetRoot: Element;
  const hadLine = Boolean(line && section.contains(line));
  if (currentBody && nextBody) {
    for (const attribute of ["data-guest-checkout-admitted", "data-cart-count"]) {
      const value = next.getAttribute(attribute);
      if (value === null) section.removeAttribute(attribute);
      else section.setAttribute(attribute, value);
    }
    currentBody.replaceWith(nextBody);
    syncCartLiveRegions(section, next, announcement);
    targetRoot = section;
  } else {
    section.replaceWith(next);
    targetRoot = next;
  }
  if (!line || !hadLine || !control) return;
  const sameLine = Array.from(targetRoot.querySelectorAll("[data-guest-cart-line]"))
    .find((row) => row.getAttribute("data-guest-cart-line") === line.getAttribute("data-guest-cart-line"));
  (sameLine?.querySelector<HTMLElement>(`[${control}]`)
    ?? targetRoot.querySelector<HTMLElement>("[data-guest-cart-empty]")
    ?? targetRoot.querySelector<HTMLElement>("[data-guest-cart-qty]"))?.focus();
}

/**
 * Send a cart-page form's captured data and update the currently attached section. True only when the store saved
 * the change: a refused change lands on /cart?cart_error=…, which is drawn here with its message but was not saved.
 */
async function submitChange(
  action: string,
  body: FormData,
  focusBeforeLock: () => Element | null,
  announcement = "",
): Promise<boolean> {
  try {
    const response = await fetch(action, {
      method: "POST",
      body,
      headers: { accept: "text/html" },
      credentials: "same-origin",
    });
    const html = await response.text();
    const next = new DOMParser().parseFromString(html, "text/html").querySelector("[data-server-cart]");
    if (!response.ok || !next) {
      submitPlainChange(action, body);
      return false;
    }
    const section = document.querySelector("[data-server-cart]");
    const refused = new URL(response.url || action, location.href).searchParams.has("cart_error");
    if (section) replaceCartSection(section, next, focusBeforeLock(), refused ? "" : announcement);
    renderCartCount();
    return !refused;
  } catch {
    submitPlainChange(action, body);
    return false;
  }
}

export function stepQuantity(button: HTMLElement): void {
  const root = button.closest("[data-add-to-cart-root]");
  const input = root?.querySelector<HTMLInputElement>("[data-add-to-cart-qty]");
  if (!input) return;
  const current = Number(input.value);
  const step = Number(button.dataset.addToCartQtyStep ?? "0");
  const next = Number.isSafeInteger(current) ? current + step : 1;
  const clamped = Math.min(GUEST_CART_MAX_QUANTITY, Math.max(1, next));
  input.value = String(clamped);
  const live = root?.querySelector<HTMLElement>("[data-add-to-cart-qty-status]");
  if (live) {
    live.textContent = clamped === 1 && next < 1
      ? `Quantity ${clamped}, minimum`
      : clamped === GUEST_CART_MAX_QUANTITY && next > GUEST_CART_MAX_QUANTITY
        ? `Quantity ${clamped}, maximum`
        : `Quantity ${clamped}`;
  }
}

export function hydrateServerCartForms(): void {
  const scope = window as unknown as Record<symbol, boolean>;
  renderCartCount();
  if (scope[BOUND]) return;
  scope[BOUND] = true;
  let savingChange = false;
  let redrawAfterSave = false;
  let checkoutAfterSave = false;
  let cartEpoch = 0;
  let latestRedraw: { passive: boolean; epoch: number } | undefined;

  function hasQuantityDraft(section: Element): boolean {
    return Array.from(section.querySelectorAll<HTMLInputElement>("[data-guest-cart-qty]"))
      .some((input) => input.value !== input.defaultValue);
  }

  /** Draw the server's current cart; true when it was drawn. Passive refreshes leave local edits alone. */
  async function redrawCart({ passive = false } = {}): Promise<boolean> {
    const section = document.querySelector("[data-server-cart]");
    if (!section || (passive && (latestRedraw?.passive === false || hasQuantityDraft(section)))) return false;
    if (savingChange) {
      if (!passive) redrawAfterSave = true;
      return false;
    }
    // A new redraw supersedes older responses, but a tab return never supersedes a mutation redraw.
    // Capturing cartEpoch and the current [data-guest-cart-body] preserves stale-response rejection
    // even though the outer <section> stays connected to keep live regions mounted.
    const capturedBody = section.querySelector("[data-guest-cart-body]");
    const redraw = { passive, epoch: cartEpoch };
    latestRedraw = redraw;
    try {
      const response = await fetch("/cart", { headers: { accept: "text/html" }, credentials: "same-origin" });
      const next = new DOMParser().parseFromString(await response.text(), "text/html").querySelector("[data-server-cart]");
      if (latestRedraw !== redraw || cartEpoch !== redraw.epoch || (passive && hasQuantityDraft(section))) return false;
      if (savingChange) {
        if (!passive) redrawAfterSave = true;
      } else if (section.isConnected && (!capturedBody || capturedBody.isConnected) && response.ok && next) {
        replaceCartSection(section, next);
        return true;
      }
    } catch {
      // The next visit draws the current cart.
    } finally {
      if (latestRedraw === redraw) latestRedraw = undefined;
    }
    return false;
  }

  installStorefrontWebMcp({ onCartChanged: (count) => {
    renderCartCount(count);
    void redrawCart();
  } });
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.matches("[data-add-to-cart-form]")) {
      event.preventDefault();
      void submitAdd(form, (event as SubmitEvent).submitter ?? null);
    } else if (form.matches("[data-cart-change-form]")) {
      const submitter = (event as SubmitEvent).submitter;
      const checkout = submitter instanceof HTMLElement && submitter.matches("[data-guest-cart-checkout]");
      if (savingChange) {
        event.preventDefault();
        // Check out pressed during a save waits for it, then goes, as Shopify's Horizon theme does.
        if (checkout) checkoutAfterSave = true;
        return;
      }
      const section = document.querySelector("[data-server-cart]");
      // Check out is the plain form post: the store saves every typed quantity, then opens checkout
      // (template-cart-checkout-saves-quantities-20261123).
      if (!section || checkout) return;
      event.preventDefault();
      savingChange = true;
      // Invalidate every pre-save refresh so a delayed response cannot overwrite this save after it finishes.
      cartEpoch += 1;
      latestRedraw = undefined;
      // Capture before disabling: disabled inputs are not included in form data.
      const action = form.action;
      const body = new FormData(form);
      const isRemove = body.get("quantity") === "0";
      const removedName = isRemove
        ? form.closest("[data-guest-cart-line]")?.querySelector("h2")?.textContent?.trim() ?? ""
        : "";
      const announcement = isRemove
        ? (removedName ? `Removed ${removedName} from your cart.` : "Item removed from your cart.")
        : "Cart updated.";
      const noticeEl = section.querySelector<HTMLElement>("[data-guest-cart-notice]");
      if (noticeEl && noticeEl.textContent === announcement) noticeEl.textContent = "";
      const controls = section.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
        ":is([data-guest-cart-qty], [data-guest-cart-update], [data-guest-cart-remove]):enabled",
      );
      // Disabling the focused control can move focus to BODY. Keep its place only until another control takes focus.
      let beforeLock = document.activeElement;
      const forgetBeforeLock = () => { beforeLock = null; };
      document.addEventListener("focusin", forgetBeforeLock, { once: true });
      section.setAttribute("aria-busy", "true");
      for (const control of controls) control.disabled = true;
      void submitChange(action, body, () => beforeLock, announcement).catch(() => false).then((saved) => {
        document.removeEventListener("focusin", forgetBeforeLock);
        section.removeAttribute("aria-busy");
        for (const control of controls) control.disabled = false;
        savingChange = false;
        const goToCheckout = checkoutAfterSave;
        checkoutAfterSave = false;
        const redraw = redrawAfterSave;
        redrawAfterSave = false;
        // A refused save keeps the shopper on the cart with its message; a failed one is already leaving the page.
        if (goToCheckout && !saved) return;
        // A change made meanwhile (an agent's, through WebMCP) is drawn first, so Check out never writes it back.
        const drawn = redraw ? redrawCart() : Promise.resolve(true);
        if (goToCheckout) {
          // The fresh cart's Check out sends the saved quantities. A cart that could not be drawn stays for the shopper.
          void drawn.then((ok) => {
            if (ok) document.querySelector<HTMLButtonElement>("[data-server-cart] [data-guest-cart-checkout]:enabled")?.click();
          });
        }
      });
    }
  });
  document.addEventListener("click", (event) => {
    const step = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-add-to-cart-qty-step]") : null;
    if (step) {
      event.preventDefault();
      stepQuantity(step);
    }
  });
  // Keep the header in sync everywhere; only /cart has a section to fetch and redraw.
  const cartPage = document.querySelector("[data-server-cart]") !== null;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    renderCartCount();
    if (cartPage) void redrawCart({ passive: true });
  });
  window.addEventListener("pageshow", (event) => {
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (!event.persisted && navigation?.type !== "back_forward") return;
    renderCartCount();
    if (cartPage) void redrawCart({ passive: true });
  });
}
