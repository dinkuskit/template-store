import type { SettleCheckoutResult } from "@dinkuskit/host";
import type { AstroCookies } from "astro";

import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  DEFAULT_CONTACT_REQUIREMENTS,
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  parseGuestCheckoutWireResult,
  type GuestCheckoutContact,
  type GuestCheckoutContactRequirements,
  type GuestCheckoutDelivery,
  type GuestCheckoutPhoneMode,
  type GuestCheckoutProjection,
} from "./checkout-protocol.js";
import { canDispatchInstalledGuestCheckout, readInstalledCheckoutReadiness, type GuestCheckoutAdmission } from "./checkout-admission.js";
import { readCommerceCatalogSnapshots } from "../commerce-catalog/index.js";
import { releaseCoupons, withStoreRuntime, type AddonAnswer } from "../coupons/index.js";
import { storeHost } from "../store-host/index.js";
import { storeServices } from "../store-host/services.js";
import type { TaxAnswer } from "../tax/index.js";
import { GUEST_CART_MAX_LINES, GUEST_CART_MAX_QUANTITY } from "./intent.js";
import { lineBlockReason } from "./present.js";
import { usDeliveryError } from "./checkout-address.js";

/**
 * The shopper's cart lives in Commerce (commerce-server-cart-20261113). The store site holds the cart's key in
 * an HttpOnly cookie, writes a readable item-count cookie beside it (template-cart-count-cookie-20261113) and
 * calls Commerce's public cart routes inside its own server (template-cart-real-form-20261113).
 */
export const CART_COOKIE = "dk_cart";
export { CART_COUNT_COOKIE_NAME as CART_COUNT_COOKIE } from "./cart-cookie-name.js";
import { CART_COUNT_COOKIE_NAME as CART_COUNT_COOKIE } from "./cart-cookie-name.js";
/** Commerce keeps an untouched cart 30 days (commerce-cart-expiry-20261113); the cookie lasts as long. */
export const CART_COOKIE_SECONDS = 30 * 86_400;
const MAX_PREPARE_RESPONSE_BYTES = 64 * 1024;
// Pinned Commerce returns at most three choices per variant, with two 160-character labels and
// two 160-character ASCII IDs per choice. Even at six JSON bytes per label code unit, the two
// copies (checkout and paid order), names, prices and keys fit within 24 KiB per storefront line.
// Cart reads and writes can also return that checkout (including retry/replay), unlike prepare.
const MAX_CHECKOUT_RESPONSE_BYTES = MAX_PREPARE_RESPONSE_BYTES + GUEST_CART_MAX_LINES * 24 * 1024;
const CAPABILITY = /^[A-Za-z0-9._~-]{1,256}\.[A-Za-z0-9._~-]{1,256}$/u;
/** The stop link's key, kept apart from the cart's until the shopper confirms. Only the cart's own pages get it. */
export const CART_STOP_COOKIE = "dk_cart_stop";
const CART_STOP_COOKIE_SECONDS = 3_600;
/** The cart link this browser last opened, and with which items (linkTag). Only the link's own address gets it. */
export const CART_LINK_COOKIE = "dk_cart_link";

export type ServerCartLine = Readonly<{ catalogItemId: string; quantity: number }>;
export type ServerCart = Readonly<{
  lines: readonly ServerCartLine[];
  version: string | null;
  expiresAt: number;
  itemCount: number;
}>;
export type ServerCartError = Readonly<{ code: string; message: string }>;
export type ServerCartResult =
  | Readonly<{ ok: true; cart: ServerCart; checkout: GuestCheckoutProjection; reviewToken?: string }>
  | Readonly<{ ok: false; error: ServerCartError; cart?: ServerCart; checkout?: GuestCheckoutProjection }>;

/** A line a shopper or agent asks for: a Commerce item, or a product with its option labels. */
export type ServerCartLineInput =
  | Readonly<{ catalogItemId: string; quantity: number }>
  | Readonly<{ productId: string; options: Readonly<Record<string, string>>; quantity: number }>;

export type ServerCartContext = Readonly<{
  locals: App.Locals;
  request: Request;
  url: URL;
  cookies: AstroCookies;
}>;

type PublicDispatcher = (pluginId: string, method: string, path: string, request: Request) => Promise<unknown>;

/** Sends the shopper on. A cart's or checkout's answer is never kept, whatever page it names. */
export const seeOther = (location: string): Response => new Response(null, { status: 303, headers: { location, "Cache-Control": "no-store" } });

/** Plain shop words for each refusal a shopper can meet. */
export const CART_ERROR_TEXT: Readonly<Record<string, string>> = Object.freeze({
  PRODUCT_UNAVAILABLE: "That item is sold out or no longer for sale.",
  CHECKOUT_FROZEN: "Your cart is held while a payment is open. Finish paying, cancel the open payment if available, or wait for it to expire.",
  ATTEMPT_MISMATCH: "Your cart changed in another tab. Check it and try again.",
  CANCEL_IN_PROGRESS: "Cancellation is already running. Reload in a moment.",
  PAYMENT_IN_FLIGHT: "Payment is being checked. Do not pay again.",
  PAYMENT_HELD: "This payment cannot be cancelled yet. Check status again later.",
  ALREADY_PAID: "Payment was already received. Check your order status.",
  COUPON_WINDOW_TOO_SHORT: "The coupon hold window is too short. Review your cart without the code.",
  PROVIDER_UNAVAILABLE: "The payment provider could not be reached. Wait a moment and try again.",
  CARD_DECLINED: "Your card was declined. Check your details and try again.",
  CONTENTION: "Your cart changed in another tab. Check it and try again.",
  REVIEWED_CART_MISMATCH: "Your cart or a price changed since you opened this page. Check your items and total, then continue.",
  INVALID_CART: "That cart change could not be made.",
  INVALID_INPUT: "That cart change could not be made.",
  CART_FULL: `A cart holds up to ${GUEST_CART_MAX_LINES} items and ${GUEST_CART_MAX_QUANTITY} of each.`,
  NO_CART: "Your cart is empty.",
  NOT_PAID: "Your payment was not completed. Your items are still in your cart.",
  STOP_EXPIRED: "That link has expired, so cart reminder emails could not be stopped here. Contact the store to stop them.",
  STOP_LINK: "Nothing was stopped. Open the stop link in the email again.",
  LEFT_OUT: "Items that are sold out or no longer for sale were left out of your cart.",
  RATE_LIMITED: "Too many test checkouts from here. Try again in about 10 minutes.",
  PAYMENTS_UNAVAILABLE: "Checkout is not available yet.",
  CHECKOUT_PENDING: "Checkout could not start just now. Try again in a minute.",
  INVENTORY_UNAVAILABLE: "An item in your cart just sold out. Check your cart and try again.",
  INVENTORY_ENGINE_UNBOUND: "Inventory is currently unavailable. Please try again shortly.",
  INVENTORY_ENGINE_UNHEALTHY: "Inventory is currently unavailable. Please try again shortly.",
  UNAVAILABLE: "The cart is unavailable right now. Try again in a moment.",
});

export function cartErrorText(code: string): string {
  return CART_ERROR_TEXT[code] ?? CART_ERROR_TEXT.UNAVAILABLE!;
}

function failure(code: string, extra: Partial<Omit<Extract<ServerCartResult, { ok: false }>, "ok" | "error">> = {}): ServerCartResult {
  return { ok: false, error: { code, message: cartErrorText(code) }, ...extra };
}

/** Whether this request's store is a demo, which has a checkout of its own instead of the merchant's. */
export function isDemoStore(locals: App.Locals): boolean {
  return storeServices.resolve(locals).isDemoStore;
}

/** The store's configured web address is the authority, never the request's Host. */
export function trustedStoreOrigin(ctx: Pick<ServerCartContext, "locals" | "url">): string {
  const configured = storeServices.resolve(ctx.locals).env.EMDASH_SITE_URL;
  try {
    if (typeof configured === "string" && configured) return new URL(configured).origin;
  } catch {
    // Fall through to the request's own origin, which the dev server and tests use.
  }
  return ctx.url.origin;
}

/**
 * A browser write must come from this store: SameSite=Lax already keeps the cart cookie off other sites'
 * posts, and a browser that names the sending site must name this one.
 */
export function sameStoreRequest(ctx: Pick<ServerCartContext, "locals" | "url" | "request">): boolean {
  const site = ctx.request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = ctx.request.headers.get("origin");
  if (origin && origin !== "null") {
    try {
      const sent = new URL(origin).origin;
      if (sent !== trustedStoreOrigin(ctx) && sent !== ctx.url.origin) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function readCartKey(cookies: AstroCookies): string | null {
  const value = cookies.get(CART_COOKIE)?.value ?? "";
  return CAPABILITY.test(value) ? value : null;
}

export function itemCount(lines: readonly ServerCartLine[]): number {
  return lines.reduce((sum, line) => sum + line.quantity, 0);
}

function secureCookies(ctx: ServerCartContext): boolean {
  return ctx.url.protocol === "https:";
}

export function writeCartCookies(ctx: ServerCartContext, key: string | null, count: number | null): void {
  const base = { path: "/", sameSite: "lax" as const, secure: secureCookies(ctx), maxAge: CART_COOKIE_SECONDS };
  if (key) ctx.cookies.set(CART_COOKIE, key, { ...base, httpOnly: true });
  if (count !== null) ctx.cookies.set(CART_COUNT_COOKIE, String(count), base);
}

function parseCart(value: unknown): ServerCart | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { lines?: unknown; version?: unknown; expiresAt?: unknown };
  if (!Array.isArray(raw.lines) || (raw.version !== null && typeof raw.version !== "string") ||
      typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt)) return null;
  const lines: ServerCartLine[] = [];
  for (const line of raw.lines) {
    const { catalogItemId, quantity } = (line ?? {}) as { catalogItemId?: unknown; quantity?: unknown };
    if (typeof catalogItemId !== "string" || !catalogItemId || typeof quantity !== "number" ||
        !Number.isSafeInteger(quantity) || quantity < 1) return null;
    lines.push({ catalogItemId, quantity });
  }
  return { lines, version: raw.version, expiresAt: raw.expiresAt, itemCount: itemCount(lines) };
}

function unwrap(body: unknown): unknown {
  return body && typeof body === "object" && (body as { success?: unknown }).success === true
    ? (body as { data?: unknown }).data
    : body;
}

/** `otherVisitor`: the cart's order is another demo visitor's, so this browser needs a cart of its own. */
type CommerceRefusal = Readonly<{ ok: false; code: string; message?: string; otherVisitor?: true }>;
export type CommerceAnswer =
  | Readonly<{ ok: true; capability?: string; contactRequirements?: GuestCheckoutContactRequirements; reviewToken?: string; cart: ServerCart | null; checkout: GuestCheckoutProjection }>
  | CommerceRefusal;

/** One call to a Commerce guest route, for a demo store's checkout to stand around. */
export type CommerceCall = Readonly<{
  route: "prepare" | "cart" | "start" | "addons";
  /** The shopper's cart key, when the call has one. */
  key: string | null;
  send(): Promise<CommerceAnswer>;
  /** The checkout of the same cart as it is now. Nothing is changed. */
  readCheckout(): Promise<Readonly<{ ok: true; checkout: GuestCheckoutProjection }> | CommerceRefusal>;
}>;

/**
 * A demo store's own checkout (StorefrontServices.demoCheckout). It takes test payments through Commerce's public start,
 * and keeps each visitor's orders from the others. A merchant's checkout is @dinkuskit/host's and has none of this.
 */
export interface DemoCheckout {
  /** Lets the demo's pages offer checkout, or null while the demo keeps it closed. */
  admission(locals: App.Locals): GuestCheckoutAdmission;
  /** What delivery costs, shown before checkout starts. */
  shipping: Readonly<{ mode: "flat" | "free"; amount: Readonly<{ minor: string }> }>;
  /** Names the visitor, so that what is remembered for one is never given to another, or "" when nobody can tell. */
  visitor(ctx: ServerCartContext): string;
  /** Stands around each call the visitor's cart makes to Commerce; `call.send` makes it. */
  guard(ctx: ServerCartContext, call: CommerceCall): Promise<CommerceAnswer>;
  /** Why the visitor may not start a checkout now, as a CART_ERROR_TEXT code, or null when they may. */
  refuseStart(ctx: ServerCartContext): Promise<string | null>;
}

const UNAVAILABLE: CommerceRefusal = { ok: false, code: "UNAVAILABLE" };

/** What Commerce answers to one request; the answer is size-bounded and validated like the old relay. */
async function readAnswer(dispatch: () => Promise<unknown>, maxBytes: number) {
  let raw: unknown;
  try {
    const text = JSON.stringify(await dispatch());
    if (typeof text !== "string" || new TextEncoder().encode(text).byteLength > maxBytes) return UNAVAILABLE;
    raw = JSON.parse(text);
  } catch {
    return UNAVAILABLE;
  }
  const parsed = parseGuestCheckoutWireResult(raw);
  if (!parsed) return UNAVAILABLE;
  if (!parsed.ok) return { ok: false, code: parsed.error.code, message: parsed.error.message } as const;
  return { ok: true, raw, parsed } as const;
}

/** One in-process call to a Commerce guest route. */
async function callCommerce(
  ctx: ServerCartContext,
  route: CommerceCall["route"],
  body: unknown,
  key: string | null,
): Promise<CommerceAnswer> {
  const runtime = ctx.locals.emdash as unknown as { handlePublicPluginApiRoute?: PublicDispatcher } | undefined;
  if (!runtime || typeof runtime.handlePublicPluginApiRoute !== "function" ||
      !canDispatchInstalledGuestCheckout({ runtime: runtime as never, request: ctx.request })) {
    return UNAVAILABLE;
  }
  const origin = trustedStoreOrigin(ctx);
  // The add-ons door is private: only the store's own code, with nobody signed in, may use it
  // (commerce-addons-door-20261124). It runs exactly what the public start runs.
  const path = route === "addons" ? "checkout/addons/start" : `checkout/guest/${route}`;
  const sendPublic = runtime.handlePublicPluginApiRoute.bind(runtime);
  const send = route === "addons"
    ? (id: string, method: string, at: string, request: Request) =>
      withStoreRuntime((store) => store.handlePluginApiRoute(id, method, at, request)).then((answer) => answer ?? { success: false, error: { code: "UNAVAILABLE" } })
    : sendPublic;
  const makeRequest = (targetPath: string, payload: unknown) =>
    new Request(new URL(`/_emdash/api/plugins/${COMMERCE_REGISTRY_RUNTIME_ID}/${targetPath}`, origin), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        origin,
        "sec-fetch-site": "same-origin",
        ...(key ? { [GUEST_CHECKOUT_CAPABILITY_HEADER]: key } : {}),
      },
      body: JSON.stringify(payload),
    });
  const call: CommerceCall = {
    route,
    key,
    async send() {
      const answer = await readAnswer(() => send(COMMERCE_REGISTRY_RUNTIME_ID, "POST", path, makeRequest(path, body)),
        route === "prepare" ? MAX_PREPARE_RESPONSE_BYTES : MAX_CHECKOUT_RESPONSE_BYTES);
      if (!answer.ok) return answer;
      const { parsed } = answer;
      const value = unwrap(answer.raw) as { cart?: unknown };
      const cart = value.cart === undefined ? null : parseCart(value.cart);
      if (value.cart !== undefined && !cart) return UNAVAILABLE;
      return {
        ok: true,
        ...(parsed.capability ? { capability: parsed.capability.capability } : {}),
        ...(parsed.contactRequirements ? { contactRequirements: parsed.contactRequirements } : {}),
        ...(parsed.reviewToken ? { reviewToken: parsed.reviewToken } : {}),
        cart,
        checkout: parsed.checkout,
      };
    },
    async readCheckout() {
      const cartPath = "checkout/guest/cart";
      const answer = await readAnswer(() => sendPublic(COMMERCE_REGISTRY_RUNTIME_ID, "POST", cartPath, makeRequest(cartPath, {})), MAX_CHECKOUT_RESPONSE_BYTES);
      return answer.ok ? { ok: true, checkout: answer.parsed.checkout } : answer;
    },
  };
  const { isDemoStore: demo, demoCheckout } = storeServices.resolve(ctx.locals);
  if (!demo) return call.send();
  // A demo without its guard could show one visitor another's order.
  return demoCheckout ? demoCheckout.guard(ctx, call) : UNAVAILABLE;
}

function emptyCart(): ServerCart {
  return { lines: [], version: null, expiresAt: 0, itemCount: 0 };
}

/** Read the shopper's cart. No cookie is an empty cart; `readOnly` avoids Commerce writes and provider checks on GET while keeping the header count cookie aligned. */
export async function readServerCart(
  ctx: ServerCartContext,
  options: Readonly<{ readOnly?: boolean }> = {},
): Promise<ServerCartResult & { key?: string | null }> {
  const key = readCartKey(ctx.cookies);
  if (!key) {
    if (ctx.cookies.get(CART_COUNT_COOKIE)?.value) syncCount(ctx, 0);
    return failure("NO_CART", { cart: emptyCart() });
  }
  let answer = await callCommerce(ctx, "cart", options.readOnly ? { readOnly: true } : {}, key);
  if (options.readOnly && !answer.ok && (answer.code === "INVALID_CART" || answer.code === "INVALID_INPUT")) {
    // Pre-Wave 1A Commerce releases reject unknown `readOnly` keys; retry with empty read body (D16).
    answer = await callCommerce(ctx, "cart", {}, key);
  }
  if (!answer.ok) {
    if (answer.code === "CAPABILITY_DENIED") syncCount(ctx, 0);
    return failure(answer.code === "CAPABILITY_DENIED" ? "NO_CART" : answer.code, { cart: emptyCart() });
  }
  const cart = answer.cart ?? emptyCart();
  syncCount(ctx, cart.itemCount);
  return { ok: true, cart, checkout: answer.checkout, ...(answer.reviewToken ? { reviewToken: answer.reviewToken } : {}) };
}

/** The name of the hold behind the last checkout this browser started, for as long as Coupons keeps a hold. */
export const HOLD_COOKIE = "dk_coupon_hold";
const HOLD_SECONDS = 60 * 60;

export function rememberHold(ctx: ServerCartContext, hold: string): void {
  ctx.cookies.set(HOLD_COOKIE, hold, { path: "/", sameSite: "lax", secure: secureCookies(ctx), httpOnly: true, maxAge: HOLD_SECONDS });
}

/**
 * Gives back the discount uses one Pay holds, `hold` or else the last one that went on to a payment, once no payment
 * can come of them (template-store#282). Commerce says whether the cart is free: a payment that is open or that nobody
 * can speak for yet keeps its uses, and so does a paid order until Coupons has counted them. No other Pay shares the
 * name, so whatever starts meanwhile keeps its own.
 */
export async function releaseUnpaidCoupons(ctx: ServerCartContext, hold = ctx.cookies.get(HOLD_COOKIE)?.value): Promise<void> {
  const cartKey = readCartKey(ctx.cookies);
  if (!cartKey || !hold?.startsWith(`${cartKeyId(cartKey)}.`)) return;
  const now = await callCommerce(ctx, "cart", {}, cartKey);
  if (now.ok && (now.checkout.attemptId === null || now.checkout.state === "released-retry")) {
    await releaseCoupons(trustedStoreOrigin(ctx), hold);
  }
}

/** Asks what became of the cart's checkout. One that is over gives back the discount uses it held. */
export async function settleCart(ctx: ServerCartContext, cartKey: string): Promise<SettleCheckoutResult> {
  const settled = await storeHost.settleCheckout({ cartKey });
  // Commerce 0.11+ with boundForms answers ATTEMPT_MISMATCH (with attemptId: null) on a `{}` recovery read
  // once an attempt has been released or no attempt is active, and ALREADY_PAID when the cart is paid.
  if (settled.status === "conflict" && settled.code === "ATTEMPT_MISMATCH" && settled.attemptId === null) {
    await releaseUnpaidCoupons(ctx);
    return { status: "ended", orderId: null };
  }
  if (settled.status === "conflict" && settled.code === "ALREADY_PAID") {
    return { status: "paid", orderId: settled.attemptId, checkout: undefined };
  }
  if (settled.status === "ended") await releaseUnpaidCoupons(ctx);
  return settled;
}

/** Keep the readable count right after a change made elsewhere (another tab, an agent, an expired cart). */
function syncCount(ctx: ServerCartContext, count: number): void {
  if (ctx.cookies.get(CART_COUNT_COOKIE)?.value !== String(count)) writeCartCookies(ctx, null, count);
}

export const CONTACT_REQ_TTL_MS = 60_000;
const MAX_CONTACT_REQ_CACHE_ENTRIES = 128;

type ContactRequirementsCacheEntry = Readonly<{
  value: GuestCheckoutContactRequirements;
  expiresAt: number;
}>;

const contactRequirementsCache = new Map<string, ContactRequirementsCacheEntry>();

export function resetContactRequirementsCacheForTest(): void {
  contactRequirementsCache.clear();
}

function contactRequirementsCacheKey(ctx: ServerCartContext): string | null {
  const origin = trustedStoreOrigin(ctx);
  const { isDemoStore: demo, demoCheckout } = storeServices.resolve(ctx.locals);
  if (!demo) return `store:${origin}`;
  const visitor = demoCheckout?.visitor(ctx);
  return visitor ? `demo:${origin}:${visitor}` : null;
}

function readContactRequirementsCache(ctx: ServerCartContext, now = Date.now()): GuestCheckoutContactRequirements | null {
  const key = contactRequirementsCacheKey(ctx);
  if (!key) return null;
  const entry = contactRequirementsCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    contactRequirementsCache.delete(key);
    return null;
  }
  return entry.value;
}

function writeContactRequirementsCache(
  ctx: ServerCartContext,
  value: GuestCheckoutContactRequirements,
  now = Date.now(),
): void {
  const key = contactRequirementsCacheKey(ctx);
  if (!key) return;
  if (contactRequirementsCache.size >= MAX_CONTACT_REQ_CACHE_ENTRIES) {
    for (const [entryKey, entry] of contactRequirementsCache) {
      if (entry.expiresAt <= now) contactRequirementsCache.delete(entryKey);
    }
    if (contactRequirementsCache.size >= MAX_CONTACT_REQ_CACHE_ENTRIES) {
      const oldest = contactRequirementsCache.keys().next().value;
      if (oldest !== undefined) contactRequirementsCache.delete(oldest);
    }
  }
  contactRequirementsCache.set(key, { value, expiresAt: now + CONTACT_REQ_TTL_MS });
}

async function newCartKey(ctx: ServerCartContext): Promise<string | null> {
  const answer = await callCommerce(ctx, "prepare", {}, null);
  if (answer.ok && answer.contactRequirements) {
    writeContactRequirementsCache(ctx, answer.contactRequirements);
  }
  return answer.ok && answer.capability && CAPABILITY.test(answer.capability) ? answer.capability : null;
}

export type ReadContactRequirementsOptions = Readonly<{
  /** Contact requirements already returned by checkout/guest/readiness for this request. */
  fromReadiness?: GuestCheckoutContactRequirements | null;
  /** True when this request already queried checkout/guest/readiness without receiving contactRequirements. */
  readinessChecked?: boolean;
}>;

/**
 * Commerce's checkout phone policy (`hidden`, `optional`, or `required`).
 * Prefers `checkout/guest/readiness` when Commerce includes `contactRequirements` there (zero extra
 * requests and zero orphan capabilities). Otherwise uses a 60-second in-memory cache populated by
 * `newCartKey` or a single `prepare` fallback, defaulting to hidden when unknown or refused.
 */
export async function readContactRequirements(
  ctx: ServerCartContext,
  options: ReadContactRequirementsOptions = {},
): Promise<GuestCheckoutContactRequirements> {
  if (options.fromReadiness) {
    writeContactRequirementsCache(ctx, options.fromReadiness);
    return options.fromReadiness;
  }
  const cached = readContactRequirementsCache(ctx);
  if (cached) return cached;
  if (!options.readinessChecked) {
    const readiness = await readInstalledCheckoutReadiness({
      runtime: ctx.locals.emdash as never,
      request: ctx.request,
    });
    if (readiness?.contactRequirements) {
      writeContactRequirementsCache(ctx, readiness.contactRequirements);
      return readiness.contactRequirements;
    }
  }
  const answer = await callCommerce(ctx, "prepare", {}, null);
  if (!answer.ok) return DEFAULT_CONTACT_REQUIREMENTS;
  const requirements = answer.contactRequirements ?? DEFAULT_CONTACT_REQUIREMENTS;
  writeContactRequirementsCache(ctx, requirements);
  return requirements;
}

export type CheckoutPhoneFieldState = Readonly<{
  mode: GuestCheckoutPhoneMode;
  visible: boolean;
  required: boolean;
}>;

/** Resolve phone input visibility and required state from Commerce's mode, errors, and preserved input. */
export function resolveCheckoutPhoneField(input: Readonly<{
  phoneMode?: GuestCheckoutPhoneMode;
  requirePhoneNumber?: boolean;
  errorField?: string | null;
  phoneValue?: string;
}>): CheckoutPhoneFieldState {
  const mode: GuestCheckoutPhoneMode = input.phoneMode ?? (input.requirePhoneNumber ? "required" : "hidden");
  const hasError = input.errorField === "phone";
  const hasValue = Boolean(input.phoneValue);
  const visible = mode !== "hidden" || hasError || hasValue;
  const required = mode === "required" || (mode === "hidden" && hasError);
  return { mode, visible, required };
}

/** Map a Commerce start-checkout refusal to a phone field error when it names phone, else a page-level error. */
export function checkoutStartError(error: ServerCartError): ContactFieldError | Readonly<{ field: null; message: string }> {
  return { field: error.code === "INVALID_CART" && /phone/iu.test(error.message) ? "phone" : null, message: error.message };
}

function lineForCommerce(line: ServerCartLineInput) {
  return "catalogItemId" in line
    ? { catalogItemId: line.catalogItemId, quantity: line.quantity }
    : { productId: line.productId, options: line.options, quantity: line.quantity };
}

/**
 * Could the lines outgrow the cart once Commerce works out each size picked by its options and merges it? Lines
 * named by id are checked as they are; only option lines are unknown until Commerce answers.
 */
function mightOverfill(lines: readonly ServerCartLineInput[]): boolean {
  const picked = lines.filter((line) => !("catalogItemId" in line));
  if (!picked.length) return false;
  const totals = new Map<string, number>();
  for (const line of lines) {
    if ("catalogItemId" in line) totals.set(line.catalogItemId, (totals.get(line.catalogItemId) ?? 0) + line.quantity);
  }
  const most = Math.max(0, ...totals.values());
  return lines.length > GUEST_CART_MAX_LINES || most + picked.reduce((sum, line) => sum + line.quantity, 0) > GUEST_CART_MAX_QUANTITY;
}

/**
 * Commerce alone decides which variant a size picks. When the answer could overfill the cart, ask it in a throwaway
 * cart first, so the shopper's cart is written once, with lines already known to fit. Answers the lines by item id,
 * or Commerce's refusal code.
 */
async function resolveLines(ctx: ServerCartContext, lines: readonly ServerCartLineInput[]): Promise<readonly ServerCartLineInput[] | string> {
  const scratch = await newCartKey(ctx);
  if (!scratch) return "UNAVAILABLE";
  const answer = await callCommerce(ctx, "cart", { version: null, lines: lines.map(lineForCommerce) }, scratch);
  if (!answer.ok) return answer.code;
  if (!answer.cart) return "UNAVAILABLE";
  await callCommerce(ctx, "cart", { version: answer.cart.version, lines: [] }, scratch);
  return answer.cart.lines;
}

/**
 * Change the cart: `next` turns the current lines into the wanted ones. A paid cart is finished, so the change
 * goes into a fresh cart (Commerce reads a paid cart as empty). A cart changed elsewhere meanwhile is read again
 * once. Quoting a `version` turns that retry off: a stale version changes nothing.
 */
export async function changeServerCart(
  ctx: ServerCartContext,
  next: (lines: readonly ServerCartLine[]) => readonly ServerCartLineInput[] | null,
  options: Readonly<{ version?: string | null; key?: string }> = {},
): Promise<ServerCartResult> {
  let key = readCartKey(ctx.cookies);
  for (let tries = 0; tries < 2; tries++) {
    let current: ServerCart = emptyCart();
    if (key) {
      const read = await callCommerce(ctx, "cart", {}, key);
      if (read.ok && read.checkout.state === "paid") key = null;
      else if (read.ok) current = read.cart ?? emptyCart();
      else if (read.code === "CAPABILITY_DENIED" || read.otherVisitor) key = null;
      else return failure(read.code);
    }
    if (!key) {
      key = await newCartKey(ctx);
      if (!key) return failure("UNAVAILABLE");
      writeCartCookies(ctx, key, null);
    }
    const wanted = next(current.lines);
    if (!wanted) return failure("CART_FULL", { cart: current });
    const lines = mightOverfill(wanted) ? await resolveLines(ctx, wanted) : wanted;
    if (typeof lines === "string") return failure(lines, { cart: current });
    const quantitiesById = new Map<string, number>();
    let unresolvedCount = 0;
    for (const line of lines) {
      if (line.quantity > GUEST_CART_MAX_QUANTITY) return failure("CART_FULL", { cart: current });
      if ("catalogItemId" in line) {
        const total = (quantitiesById.get(line.catalogItemId) ?? 0) + line.quantity;
        if (total > GUEST_CART_MAX_QUANTITY) return failure("CART_FULL", { cart: current });
        quantitiesById.set(line.catalogItemId, total);
      } else {
        unresolvedCount += 1;
      }
    }
    if (quantitiesById.size + unresolvedCount > GUEST_CART_MAX_LINES) {
      return failure("CART_FULL", { cart: current });
    }
    const version = options.version !== undefined ? options.version : current.version;
    const answer = await callCommerce(ctx, "cart", {
      version,
      lines: lines.map(lineForCommerce),
      ...(options.key ? { key: options.key } : {}),
    }, key);
    if (answer.ok && answer.cart) {
      // Commerce keeps the cart 30 days from this change, so its key lasts as long.
      writeCartCookies(ctx, key, answer.cart.itemCount);
      return { ok: true, cart: answer.cart, checkout: answer.checkout };
    }
    if (!answer.ok && answer.code === "CONTENTION" && options.version === undefined && tries === 0) continue;
    // Held by a checkout that may be over by now: its payment page can run out or be paid without Commerce having heard.
    let refusal = answer.ok ? null : answer.code;
    if (refusal === "CHECKOUT_FROZEN" && tries === 0 && !isDemoStore(ctx.locals)) {
      const { status } = await settleCart(ctx, key);
      if (status === "ended" || status === "paid") {
        if (options.version === undefined) continue;
        // Settlement changed the quoted version. Read the cart again first.
        refusal = "CONTENTION";
      }
    }
    if (!answer.ok) {
      const latest = await callCommerce(ctx, "cart", {}, key);
      return failure(refusal ?? answer.code, latest.ok ? { cart: latest.cart ?? emptyCart(), checkout: latest.checkout } : { cart: current });
    }
    return failure("UNAVAILABLE");
  }
  return failure("CONTENTION");
}

/**
 * Add one line to the cart. The same item merges into its line here, so adding to a full cart's existing item
 * is never refused as a new line; an item picked by its options merges in Commerce, which works out the variant.
 */
export function addToServerCart(ctx: ServerCartContext, line: ServerCartLineInput): Promise<ServerCartResult> {
  return changeServerCart(ctx, (lines) => {
    const id = "catalogItemId" in line ? line.catalogItemId : null;
    if (id && lines.some((existing) => existing.catalogItemId === id)) {
      return lines.map((existing) => existing.catalogItemId === id ? { ...existing, quantity: existing.quantity + line.quantity } : existing);
    }
    return [...lines, line];
  });
}

/**
 * The request body, read up to `limit` bytes as it streams in; null when it is longer. A missing or false
 * Content-Length never lets an oversized public form reach the parser.
 */
export async function readBoundedBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > limit)) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** A public form, parsed only after its body fits the limit. */
export async function readBoundedForm(request: Request, limit: number): Promise<FormData | null> {
  const body = await readBoundedBody(request, limit);
  if (!body) return null;
  const type = request.headers.get("content-type") ?? "";
  return new Response(body, { headers: { "content-type": type } }).formData().catch(() => null);
}

/** Set one item's quantity; 0 removes it. */
export function setServerCartQuantity(ctx: ServerCartContext, catalogItemId: string, quantity: number): Promise<ServerCartResult> {
  return changeServerCart(ctx, (lines) => lines.flatMap((line) =>
    line.catalogItemId !== catalogItemId ? [line] : quantity > 0 ? [{ catalogItemId, quantity }] : []));
}

/** What Commerce's start and its add-ons door take besides the cart. */
export function checkoutRequest(contact: GuestCheckoutContact, news: boolean, addons: readonly (AddonAnswer | TaxAnswer)[], reviewToken?: string) {
  // news: the shopper ticked "Email me with news and offers" (commerce-abandoned-cart-email-20261122).
  // reviewToken: the cart the shopper was shown, the only one Commerce then locks. An empty one is sent, and refused.
  return { contact, ...(news ? { news: true } : {}), ...(addons.length ? { addons } : {}), ...(reviewToken === undefined ? {} : { reviewToken }) };
}

/** A refusal to start checkout, in words for the shopper. */
export function startRefusal({ code, message }: Readonly<{ code: string; message?: string | undefined }>): ServerCartError {
  // Commerce words its address refusals for shoppers ("The store does not ship to this country").
  return code === "INVALID_CART" && message && /address|country|ship|phone|email|contact/iu.test(message)
    ? { code, message } : { code, message: cartErrorText(code) };
}

/**
 * A demo store's checkout, through the hosted Payments service its released Commerce uses. Every other store starts
 * one through @dinkuskit/host (host-checkout.ts). The demo's limiter and visitor-IP rule apply here as they do on
 * the plugin route.
 */
export async function startDemoCheckout(
  ctx: ServerCartContext,
  contact: GuestCheckoutContact,
  news = false,
  addons: readonly (AddonAnswer | TaxAnswer)[] = [],
  reviewToken?: string,
): Promise<ServerCartResult> {
  const key = readCartKey(ctx.cookies);
  if (!key) return failure("NO_CART");
  const refusal = await storeServices.resolve(ctx.locals).demoCheckout?.refuseStart(ctx);
  if (refusal) return failure(refusal);
  // With a coupon's or Tax's answer, checkout starts through Commerce's add-ons door, which checks every line's price
  // again, and that a tax answer priced the order's own address.
  const answer = await callCommerce(ctx, addons.length ? "addons" : "start", checkoutRequest(contact, news, addons, reviewToken), key);
  if (!answer.ok) {
    const latest = await readServerCart(ctx);
    const extra = latest.ok ? { cart: latest.cart, checkout: latest.checkout } : {};
    return { ok: false, error: startRefusal(answer), ...extra };
  }
  // Skip the redundant readServerCart when the start answer already tells us
  // the terminal state of the cart.
  if (answer.checkout.state === "paid") {
    // Zero-dollar or free checkout: cart is now empty; reset the count cookie.
    syncCount(ctx, 0);
    return { ok: true, cart: emptyCart(), checkout: answer.checkout };
  }
  if (answer.checkout.redirectUrl) {
    // Open payment redirect: the cart is held during payment; no need to re-read it.
    // Only sync the count when Commerce returns the cart; otherwise leave the existing count intact.
    if (answer.cart) syncCount(ctx, answer.cart.itemCount);
    return { ok: true, cart: answer.cart ?? emptyCart(), checkout: answer.checkout };
  }
  const read = await readServerCart(ctx);
  return { ok: true, cart: read.cart ?? emptyCart(), checkout: answer.checkout };
}

/**
 * A cart link, /cart/c/<id>?key=<secret>: the abandoned cart email's (commerce-abandoned-cart-email-20261122), or an
 * agent's for its own cart (agents.md). The link keeps its key, and the cart's items open in a cart with a key of this
 * browser's own. A browser that has those items, or opened the link before, keeps what it has until the linked cart's
 * items change. So does one whose own payment is open, and one whose link has nothing left to buy. Answers what the
 * cart page has to say about it, if anything: a CART_ERROR_TEXT code.
 */
export async function pickUpServerCart(ctx: ServerCartContext, id: string, secret: string): Promise<string | null> {
  const lines = (await readLinkedCart(ctx, `${id}.${secret}`))?.cart?.lines;
  if (!lines?.length) return null;
  const tag = await linkTag(id, lines), held = readCartKey(ctx.cookies);
  const mine = held ? await callCommerce(ctx, "cart", {}, held) : null;
  if (mine?.ok) {
    if (JSON.stringify(mine.cart?.lines) === JSON.stringify(lines) || ctx.cookies.get(CART_LINK_COOKIE)?.value === tag) return null;
    // The shopper comes back from an open payment to the order behind this key.
    if (mine.checkout.attemptId !== null && mine.checkout.state !== "paid" && mine.checkout.state !== "released-retry") return "CHECKOUT_FROZEN";
  } else if (mine && mine.code !== "CAPABILITY_DENIED" && !mine.otherVisitor) {
    // A cart that can't be read just now may still be the shopper's.
    return mine.code;
  }
  const own = await newCartKey(ctx);
  if (!own) return "UNAVAILABLE";
  const save = (wanted: readonly ServerCartLine[]) => callCommerce(ctx, "cart", { version: null, lines: wanted.map(lineForCommerce) }, own);
  let copy = await save(lines);
  // Commerce refuses the whole cart for one item it no longer sells; the others open without it.
  const leftOut = !copy.ok && copy.code === "PRODUCT_UNAVAILABLE";
  if (leftOut) {
    const forSale = await linesForSale(ctx, lines);
    if (!forSale) return "UNAVAILABLE";
    if (!forSale.length) return "LEFT_OUT";
    copy = await save(forSale);
  }
  if (!copy.ok || !copy.cart) return copy.ok ? "UNAVAILABLE" : copy.code;
  writeCartCookies(ctx, own, copy.cart.itemCount);
  ctx.cookies.set(CART_LINK_COOKIE, tag, { path: "/cart/c", sameSite: "lax", secure: secureCookies(ctx), httpOnly: true, maxAge: CART_COOKIE_SECONDS });
  return leftOut ? "LEFT_OUT" : null;
}

/** Names a cart link by its items. The linked cart's version won't do: its own checkout moves that too. */
async function linkTag(id: string, lines: readonly ServerCartLine[]): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([id, lines])));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The lines the cart page would let the shopper buy, or null when the catalog can't be read. */
async function linesForSale(ctx: ServerCartContext, lines: readonly ServerCartLine[]): Promise<readonly ServerCartLine[] | null> {
  const snapshots = await readCommerceCatalogSnapshots(lines.map((line) => line.catalogItemId), { runtime: ctx.locals.emdash as never, request: ctx.request })
    .catch(() => null);
  const forSale = new Set(snapshots?.filter((snapshot) => lineBlockReason(snapshot).sellable).map((snapshot) => snapshot.id));
  return snapshots && lines.filter((line) => forSale.has(line.catalogItemId));
}

/** The same link with `&stop=1`: its key waits for the shopper's confirmation, and this browser's cart stays as it is. */
export async function keepStopLink(ctx: ServerCartContext, id: string, secret: string): Promise<boolean> {
  const key = `${id}.${secret}`;
  if (!await readLinkedCart(ctx, key)) return false;
  ctx.cookies.set(CART_STOP_COOKIE, key, { path: "/cart", sameSite: "lax", secure: secureCookies(ctx), httpOnly: true, maxAge: CART_STOP_COOKIE_SECONDS });
  return true;
}

async function readLinkedCart(ctx: ServerCartContext, key: string) {
  const answer = CAPABILITY.test(key) ? await callCommerce(ctx, "cart", {}, key) : null;
  return answer?.ok ? answer : null;
}

/** A cart key's public half, as the stop link names its cart; never the secret. */
export function cartKeyId(value: string | null | undefined): string | null {
  const id = value?.split(".")[0] ?? "";
  return /^[A-Za-z0-9_~-]{1,256}$/u.test(id) ? id : null;
}

/**
 * The email's stop link, once the shopper confirms: no more cart reminder emails to that checkout's email. The
 * confirmation names the cart its link opened; when another stop link was opened since, or this one an hour ago,
 * nothing is stopped ("STOP_LINK"). Commerce refusing the key is "STOP_EXPIRED".
 */
export async function stopCartEmails(ctx: ServerCartContext, cartId: string | null): Promise<"STOPPED" | "STOP_LINK" | "STOP_EXPIRED"> {
  const key = ctx.cookies.get(CART_STOP_COOKIE)?.value ?? "";
  if (!CAPABILITY.test(key) || !cartId || cartKeyId(key) !== cartId) return "STOP_LINK";
  return (await callCommerce(ctx, "cart", { stop: true }, key)).ok ? "STOPPED" : "STOP_EXPIRED";
}

const ADDRESS_FIELDS = ["name", "line1", "line2", "city", "region", "postalCode", "country"] as const;
type AddressField = (typeof ADDRESS_FIELDS)[number];

export type ContactFieldError = Readonly<{ field: string; message: string }>;
export type ContactFormValues = Readonly<Record<string, string>>;

function formText(form: FormData, name: string, max = 200): string {
  const value = form.get(name);
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function formAddress(form: FormData, kind: "delivery" | "billing"): Record<AddressField, string> {
  return Object.fromEntries(ADDRESS_FIELDS.map((field) => [field, formText(form, `${kind}[${field}]`)])) as Record<AddressField, string>;
}

function completeAddress(fields: Record<AddressField, string>): GuestCheckoutDelivery {
  return {
    name: fields.name,
    line1: fields.line1,
    ...(fields.line2 ? { line2: fields.line2 } : {}),
    city: fields.city,
    ...(fields.region ? { region: fields.region } : {}),
    postalCode: fields.postalCode,
    country: fields.country.toUpperCase(),
  };
}

function missingField(fields: Record<AddressField, string>): AddressField | null {
  return (["name", "line1", "city", "postalCode", "country"] as const).find((field) => !fields[field]) ?? null;
}

/**
 * Check US state and ZIP only for delivery, not separate billing (billing-address-v1).
 * Phone is required for `"required"` or `true`. Commerce rechecks the contact.
 */
export function readContactForm(
  form: FormData,
  needsDelivery: boolean,
  phoneRequirement: boolean | GuestCheckoutPhoneMode = false,
):
  | Readonly<{ contact: GuestCheckoutContact; error: null; values: ContactFormValues; news: boolean }>
  | Readonly<{ contact: null; error: ContactFieldError; values: ContactFormValues }> {
  const requirePhoneNumber = phoneRequirement === true || phoneRequirement === "required";
  const email = formText(form, "email", 254);
  const phone = formText(form, "phone", 64);
  const delivery = formAddress(form, "delivery");
  const billing = formAddress(form, "billing");
  const same = needsDelivery && form.get("billingSame") !== null;
  const values: ContactFormValues = {
    email,
    phone,
    ...Object.fromEntries(ADDRESS_FIELDS.map((field) => [`delivery[${field}]`, delivery[field]])),
    ...Object.fromEntries(ADDRESS_FIELDS.map((field) => [`billing[${field}]`, billing[field]])),
    billingSame: same ? "on" : "",
    news: form.get("news") !== null ? "on" : "",
  };
  const news = values.news === "on";
  const fail = (field: string, message: string) => ({ contact: null, error: { field, message }, values });
  if (!email) return fail("email", "Enter your email address to continue.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) return fail("email", "Enter a valid email address to continue.");
  if (phone && /[\u0000-\u001f\u007f]/u.test(phone)) return fail("phone", "Enter a valid phone number to continue.");
  if (requirePhoneNumber && !phone) return fail("phone", "Enter your phone number to continue.");
  let shipTo: GuestCheckoutDelivery | undefined;
  if (needsDelivery) {
    const missing = missingField(delivery);
    if (missing) return fail(`delivery[${missing}]`, "Complete the recipient, address, city, postal code, and country fields.");
    if (!/^[A-Za-z]{2}$/u.test(delivery.country)) return fail("delivery[country]", "Choose a country this store ships to.");
    if (delivery.country.toUpperCase() === "US") {
      const issue = usDeliveryError(delivery.region, delivery.postalCode);
      if (issue) return fail(...issue);
    }
    shipTo = completeAddress(delivery);
  }
  if (same && shipTo) return { contact: { email, ...(phone ? { phone } : {}), delivery: shipTo, billing: { ...shipTo } }, error: null, values, news };
  const missing = missingField(billing);
  if (missing || !/^[A-Za-z]{2}$/u.test(billing.country)) {
    return fail(`billing[${missing ?? "country"}]`, "Complete the billing name, address, city, postal code, and country fields.");
  }
  return { contact: { email, ...(phone ? { phone } : {}), ...(shipTo ? { delivery: shipTo } : {}), billing: completeAddress(billing) }, error: null, values, news };
}

/** The add-to-cart form: a Commerce item id, or a product id with its chosen options (`options[Size]=Large`). */
export function readAddForm(form: FormData): ServerCartLineInput | null {
  const enteredQuantity = form.get("quantity");
  // Omission defaults to one for cart clients; an explicitly empty field is not a quantity.
  if (enteredQuantity !== null && (typeof enteredQuantity !== "string" || !enteredQuantity.trim())) return null;
  const quantity = enteredQuantity === null ? 1 : Number(enteredQuantity);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > GUEST_CART_MAX_QUANTITY) return null;
  const id = formText(form, "id", 128);
  if (id) return { catalogItemId: id, quantity };
  const productId = formText(form, "productId", 128);
  const options: Record<string, string> = {};
  for (const [name, value] of form.entries()) {
    const match = /^options\[(.{1,80})\]$/u.exec(name);
    if (match && typeof value === "string" && value.trim()) options[match[1]!] = value.trim().slice(0, 120);
  }
  return productId && Object.keys(options).length ? { productId, options, quantity } : null;
}

/** The change form: one item's new quantity (0 removes it). A blank, missing or non-digit quantity is refused, never read as 0. */
export function readChangeForm(form: FormData): Readonly<{ id: string; quantity: number }> | null {
  const id = formText(form, "id", 128);
  const raw = form.get("quantity");
  const digits = typeof raw === "string" ? raw.trim() : "";
  if (!/^\d{1,3}$/u.test(digits)) return null;
  const quantity = Number(digits);
  return id && quantity <= GUEST_CART_MAX_QUANTITY
    ? { id, quantity }
    : null;
}

/**
 * The cart page's form, Shopify-style: updates[<line id>]=<quantity> for every line (0 removes it), and `checkout`
 * when the shopper pressed Check out (template-cart-checkout-saves-quantities-20261123). Any blank, non-digit or
 * too-large quantity refuses the whole form, never read as 0.
 */
export function readUpdatesForm(form: FormData): Readonly<{ updates: ReadonlyMap<string, number>; checkout: boolean }> | null {
  const updates = new Map<string, number>();
  for (const [name, value] of form.entries()) {
    const match = /^updates\[(.{1,128})\]$/u.exec(name);
    if (!match) continue;
    const digits = typeof value === "string" ? value.trim() : "";
    if (!/^\d{1,3}$/u.test(digits) || Number(digits) > GUEST_CART_MAX_QUANTITY || updates.has(match[1]!)) return null;
    updates.set(match[1]!, Number(digits));
  }
  return updates.size > 0 && updates.size <= GUEST_CART_MAX_LINES ? { updates, checkout: form.has("checkout") } : null;
}

/** New forms quote a version; older forms keep their retry. Zero removes the line. */
export function setServerCartQuantities(ctx: ServerCartContext, updates: ReadonlyMap<string, number>, version?: string): Promise<ServerCartResult> {
  return changeServerCart(ctx, (lines) => lines.flatMap((line) => {
    const quantity = updates.get(line.catalogItemId);
    return quantity === undefined ? [line] : quantity > 0 ? [{ catalogItemId: line.catalogItemId, quantity }] : [];
  }), { version });
}

/** A script (the page's own or an agent's) asks for JSON; a plain form gets a redirect. */
export function wantsJson(request: Request, url: URL): boolean {
  return url.pathname.endsWith(".js") || (request.headers.get("accept") ?? "").includes("application/json");
}

function priceDirectionOf(
  frozen: Readonly<{ currency: string; minor: string }> | null,
  live: Readonly<{ currency: string; minor: string }> | null,
): "equal" | "drop" | "rise" | "unknown" {
  if (!frozen || !live || frozen.currency !== live.currency) return "unknown";
  const f = BigInt(frozen.minor), l = BigInt(live.minor);
  return l === f ? "equal" : l < f ? "drop" : "rise";
}

/** The cart as the page script and agents read it. */
export function cartJson(result: ServerCartResult, demoStore = false) {
  const cart = result.cart ?? emptyCart();
  const co = result.checkout;
  const { attemptId = null, state = null } = co ?? {};
  const open = attemptId !== null && state !== "released-retry" && state !== "paid";
  const frozenTotal = co ? (co.frozenTotal ?? co.total ?? null) : null;
  const liveEstimateTotal = co?.liveEstimateTotal ?? null;
  return {
    ok: result.ok,
    cart: { lines: cart.lines, version: cart.version, itemCount: cart.itemCount, expiresAt: cart.expiresAt },
    ...(co ? {
      checkout: {
        state: co.state,
        open,
        continueUrl: demoStore ? co.redirectUrl : open ? "/checkout" : null,
        frozenTotal,
        liveEstimateTotal,
        lifecyclePhase: co.lifecyclePhase ?? (co.state === "paid" ? "paid" : co.state === "released-retry" ? "released" : open ? "open" : "editable"),
        permittedActions: co.permittedActions ?? (co.state === "paid" ? ["view_order"] : open ? ["continue_payment"] : cart.lines.length ? ["edit_cart", "start_checkout"] : ["edit_cart"]),
        priceDirection: open ? priceDirectionOf(frozenTotal, liveEstimateTotal) : "unknown",
        paymentExpiresAt: co.paymentExpiresAt ?? null,
        earliestVerificationAt: co.earliestVerificationAt ?? null,
      },
    } : {}),
    ...(result.ok ? {} : { error: result.error }),
  };
}
