import type { APIContext, APIRoute } from "astro";

import {
  addToServerCart,
  cartJson,
  changeServerCart,
  cartKeyId,
  isDemoStore,
  keepStopLink,
  pickUpServerCart,
  stopCartEmails,
  readAddForm,
  readBoundedBody,
  readBoundedForm,
  readChangeForm,
  readServerCart,
  readUpdatesForm,
  sameStoreRequest,
  seeOther,
  setServerCartQuantities,
  setServerCartQuantity,
  wantsJson,
  type ServerCartContext,
  type ServerCartLineInput,
  type ServerCartResult,
} from "./server-cart.js";
import { GUEST_CART_MAX_LINES, GUEST_CART_MAX_QUANTITY, isSafeGuestCartProductId } from "./intent.js";

const MAX_BODY_BYTES = 8 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };

function contextOf(context: APIContext): ServerCartContext {
  return { locals: context.locals, request: context.request, url: context.url, cookies: context.cookies };
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

function statusFor(result: ServerCartResult): number {
  if (result.ok) return 200;
  switch (result.error.code) {
    case "CONTENTION":
    case "CHECKOUT_FROZEN": return 409;
    case "PRODUCT_UNAVAILABLE":
    case "CART_FULL":
    case "INVALID_CART":
    case "INVALID_INPUT": return 422;
    case "NO_CART": return 200;
    default: return 503;
  }
}

function withQuery(path: string, name: string, value: string): string {
  const url = new URL(path, "https://store.invalid");
  url.searchParams.set(name, value);
  return url.pathname + url.search;
}

async function readBody(context: APIContext): Promise<FormData | Record<string, unknown> | null> {
  const type = context.request.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) return readBoundedForm(context.request, MAX_BODY_BYTES);
  const bytes = await readBoundedBody(context.request, MAX_BODY_BYTES).catch(() => null);
  if (!bytes) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function asForm(body: FormData | Record<string, unknown>): FormData {
  if (body instanceof FormData) return body;
  const form = new FormData();
  for (const [name, value] of Object.entries(body)) {
    if (name === "options" && value && typeof value === "object" && !Array.isArray(value)) {
      for (const [option, choice] of Object.entries(value)) if (typeof choice === "string") form.set(`options[${option}]`, choice);
    } else if (typeof value === "string" || typeof value === "number") {
      form.set(name, String(value));
    }
  }
  return form;
}

function refused(context: APIContext, code: string): Response {
  const result: ServerCartResult = { ok: false, error: { code, message: "That cart change could not be made." } };
  return wantsJson(context.request, context.url)
    ? json(cartJson(result, isDemoStore(context.locals)), code === "FORBIDDEN" ? 403 : 400)
    : seeOther(withQuery("/cart", "cart_error", code === "FORBIDDEN" ? "INVALID_CART" : code));
}

/** GET /cart.js: the cart, as the page script and agents read it (Shopify's /cart.js). */
export const getCart: APIRoute = async (context) => json(cartJson(await readServerCart(contextOf(context), { readOnly: true }), isDemoStore(context.locals)));

/** POST /cart/add (a plain form) and /cart/add.js (script): add one item, Shopify-style. */
export const postAdd: APIRoute = async (context) => {
  if (!sameStoreRequest(context)) return refused(context, "FORBIDDEN");
  const body = await readBody(context);
  const line = body ? readAddForm(asForm(body)) : null;
  if (!line) return refused(context, "INVALID_CART");
  const result = await addToServerCart(contextOf(context), line);
  if (wantsJson(context.request, context.url)) return json(cartJson(result, isDemoStore(context.locals)), statusFor(result));
  return result.ok
    ? seeOther(withQuery("/cart", "added", String(line.quantity)))
    : seeOther(withQuery("/cart", "cart_error", result.error.code));
};

/** POST /cart/change (a plain form) and /cart/change.js: set one item's quantity; 0 removes it. */
export const postChange: APIRoute = async (context) => {
  if (!sameStoreRequest(context)) return refused(context, "FORBIDDEN");
  const body = await readBody(context);
  if (body && (body instanceof FormData ? body.get("intent") : body.intent) === "cancel") {
    const res: ServerCartResult = { ok: false, error: { code: "CHECKOUT_FROZEN", message: "Cancel the open payment before editing your cart." } };
    return wantsJson(context.request, context.url)
      ? json({ ...cartJson(res, isDemoStore(context.locals)), code: "CHECKOUT_FROZEN" }, 409)
      : seeOther(withQuery("/cart", "cart_error", "CHECKOUT_FROZEN"));
  }
  const change = body ? readChangeForm(asForm(body)) : null;
  if (!change) return refused(context, "INVALID_CART");
  const result = await setServerCartQuantity(contextOf(context), change.id, change.quantity);
  if (wantsJson(context.request, context.url)) return json(cartJson(result, isDemoStore(context.locals)), statusFor(result));
  return result.ok ? seeOther("/cart") : seeOther(withQuery("/cart", "cart_error", result.error.code));
};

/**
 * POST /cart/update (a plain form): the cart page's Update and Check out buttons, Shopify-style
 * (template-cart-checkout-saves-quantities-20261123). Every typed quantity is saved in one cart write, then Check out
 * goes on to /checkout; a refused change stays on /cart with its message. Unchanged quantities write nothing.
 */
export const postUpdateForm: APIRoute = async (context) => {
  if (!sameStoreRequest(context)) return refused(context, "FORBIDDEN");
  const form = await readBoundedForm(context.request, MAX_BODY_BYTES);
  if (form?.get("intent") === "cancel") return seeOther(withQuery("/cart", "cart_error", "CHECKOUT_FROZEN"));
  const read = form ? readUpdatesForm(form) : null;
  if (!read) return refused(context, "INVALID_CART");
  const current = await readServerCart(contextOf(context));
  if (!current.ok) return seeOther(current.error.code === "NO_CART" ? "/cart" : withQuery("/cart", "cart_error", current.error.code));
  const changed = (current.cart?.lines ?? []).some((line) => {
    const quantity = read.updates.get(line.catalogItemId);
    return quantity !== undefined && quantity !== line.quantity;
  });
  const result = changed ? await setServerCartQuantities(contextOf(context), read.updates) : current;
  if (!result.ok) return seeOther(withQuery("/cart", "cart_error", result.error.code));
  return seeOther(read.checkout ? "/checkout" : "/cart");
};

function canonicalOptionSelection(
  productId: string,
  rawOptions: Readonly<Record<string, unknown>>,
): Readonly<{ key: string; options: Record<string, string> }> | null {
  const entries = Object.entries(rawOptions);
  if (entries.length === 0 || entries.length > 8) return null;
  const normalized: [string, string][] = [];
  const seenLabels = new Set<string>();
  for (const [rawLabel, rawChoice] of entries) {
    if (typeof rawChoice !== "string") return null;
    const label = rawLabel.trim();
    const choice = rawChoice.trim();
    if (!label || label.length > 80 || !choice || choice.length > 120 || seenLabels.has(label)) return null;
    seenLabels.add(label);
    normalized.push([label, choice]);
  }
  normalized.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return {
    key: JSON.stringify([productId, normalized]),
    options: Object.fromEntries(normalized),
  };
}

function agentLines(value: unknown): ServerCartLineInput[] | null {
  if (!Array.isArray(value) || value.length > GUEST_CART_MAX_LINES) return null;
  const lines: ServerCartLineInput[] = [];
  const seenIds = new Set<string>();
  const seenOptions = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") return null;
    const line = raw as { catalogItemId?: unknown; id?: unknown; productId?: unknown; options?: unknown; quantity?: unknown };
    const quantity = line.quantity;
    if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > GUEST_CART_MAX_QUANTITY) return null;
    const id = line.catalogItemId ?? line.id;
    if (id !== undefined) {
      if (line.productId !== undefined || line.options !== undefined) return null;
      if (typeof id !== "string" || !isSafeGuestCartProductId(id) || seenIds.has(id)) return null;
      seenIds.add(id);
      lines.push({ catalogItemId: id, quantity });
    } else if (typeof line.productId === "string" && isSafeGuestCartProductId(line.productId) && line.options &&
        typeof line.options === "object" && !Array.isArray(line.options)) {
      const selection = canonicalOptionSelection(line.productId, line.options as Record<string, unknown>);
      if (!selection || seenOptions.has(selection.key)) return null;
      seenOptions.add(selection.key);
      lines.push({ productId: line.productId, options: selection.options, quantity });
    } else return null;
  }
  return lines;
}

/**
 * POST /cart/update.js: an agent replaces the whole cart, quoting the version it read
 * (commerce-cart-agent-writes-20261113). A stale version changes nothing and answers the current cart.
 */
export const postUpdate: APIRoute = async (context) => {
  if (!sameStoreRequest(context)) return refused(context, "FORBIDDEN");
  const body = await readBody(context);
  if (!body || body instanceof FormData) return refused(context, "INVALID_CART");
  if (body.intent === "cancel") {
    const res: ServerCartResult = { ok: false, error: { code: "CHECKOUT_FROZEN", message: "Cancel the open payment before editing your cart." } };
    return json({ ...cartJson(res, isDemoStore(context.locals)), code: "CHECKOUT_FROZEN" }, 409);
  }
  const lines = agentLines(body.lines);
  const version = body.version;
  const key = body.key;
  if (!lines || (version !== null && typeof version !== "string") ||
      (key !== undefined && (typeof key !== "string" || !key || key.length > 128))) return refused(context, "INVALID_CART");
  const result = await changeServerCart(contextOf(context), () => lines,
    { version, ...(typeof key === "string" ? { key } : {}) });
  return json(cartJson(result, isDemoStore(context.locals)), statusFor(result));
};

/**
 * GET /cart/c/<id>?key=<secret>: the abandoned cart email's link (commerce-abandoned-cart-email-20261122), or an
 * agent's. The cart's items open in a cart of this browser's own and the shopper lands on /cart; `&stop=1` lands there
 * asking to stop the emails and leaves the cart alone. A link Commerce does not accept just opens the cart page.
 */
export const getPickUp: APIRoute = async (context) => {
  const id = context.params.id ?? "", key = context.url.searchParams.get("key") ?? "";
  if (context.url.searchParams.has("stop")) {
    // The confirmation names the cart this link opened, so a later link in another tab cannot change its target.
    return seeOther(await keepStopLink(contextOf(context), id, key) ? withQuery("/cart", "stop", id) : "/cart");
  }
  const note = await pickUpServerCart(contextOf(context), id, key);
  return seeOther(note ? withQuery("/cart", "cart_error", note) : "/cart");
};

/** POST /cart/stop: the shopper confirmed stopping cart reminder emails. A plain form, so no script is needed. */
export const postStop: APIRoute = async (context) => {
  if (!sameStoreRequest(context)) return refused(context, "FORBIDDEN");
  const form = await readBoundedForm(context.request, MAX_BODY_BYTES);
  const cart = form?.get("cart");
  // The confirmation names a cart key's public half only, never a whole key.
  const answer = await stopCartEmails(contextOf(context), typeof cart === "string" && cartKeyId(cart) === cart ? cart : null);
  return seeOther(answer === "STOPPED" ? "/cart?stopped=1" : withQuery("/cart", "cart_error", answer));
};
