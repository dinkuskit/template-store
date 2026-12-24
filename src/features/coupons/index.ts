import { installedPluginIds } from "@dinkuskit/courier";
import { COMMERCE_REGISTRY_RUNTIME_ID } from "../guest-cart/checkout-protocol.js";

/**
 * The checkout page's coupon box (template-checkout-coupon-box-20261124). EmDash plugins cannot call each other, so
 * the store's own server code asks the Coupons plugin about the typed codes and hands its answer to Commerce's
 * private add-ons door (commerce-addons-door-20261124). Both are private routes, called here with nobody signed in.
 */
export const COUPONS_SLUG = "dinkus-coupons";
/** Coupons' Registry id (DinkusKit's publisher and the slug, hashed by EmDash), which a store that mounts Coupons in its config gives it. */
export const COUPONS_RUNTIME_ID = "r_7cua2iofljiwi4na";
export const COUPON_CODES_MAX = 6;
export const COUPON_CODE_MAX = 64;
const ANSWER_ROUTE = "checkout/answer";
const ADDONS_ROUTE = "checkout/addons/start";
const MAX_ANSWER_BYTES = 64 * 1024;

/** The part of EmDash's runtime this file uses. */
export type StoreRuntime = Readonly<{
  handlePluginApiRoute(pluginId: string, method: string, path: string, request: Request): Promise<unknown>;
  getPluginRouteMeta?(pluginId: string, path: string): { public?: boolean; methods?: string[] } | null;
  db?: { selectFrom(table: string): { select(columns: string[]): { execute(): Promise<unknown[]> } } };
}>;

/** Runs `run` with the store's own EmDash runtime, as the courier does; null when there is none. */
export async function withStoreRuntime<T>(run: (runtime: StoreRuntime) => Promise<T>): Promise<T | null> {
  try {
    const { withEmDashRuntime } = await import("emdash/middleware") as unknown as {
      withEmDashRuntime<R>(run: (runtime: StoreRuntime) => Promise<R>): Promise<R>;
    };
    return await withEmDashRuntime(run);
  } catch {
    return null;
  }
}

const isPost = (runtime: StoreRuntime, id: string, path: string) => {
  const meta = runtime.getPluginRouteMeta?.(id, path);
  return Boolean(meta && meta.public === false && meta.methods?.some((method) => method.toUpperCase() === "POST"));
};

/** A plugin's `_plugin_state` row: where EmDash got the plugin, and whether the owner has it on. */
export type PluginRow = Readonly<{ id: unknown; slug: unknown; source: unknown; status: unknown }>;

/** Every plugin's row, read now: the runtime's own copy can be older than a change made elsewhere. Null when unreadable. */
export async function pluginRows(runtime: StoreRuntime): Promise<PluginRow[] | null> {
  try {
    const rows = await runtime.db?.selectFrom("_plugin_state").select(["plugin_id", "registry_slug", "source", "status"]).execute();
    return rows?.map((row) => {
      const { plugin_id: id, registry_slug: slug, source, status } = (row ?? {}) as Record<string, unknown>;
      return { id, slug, source, status };
    }) ?? null;
  } catch {
    return null;
  }
}

/** The ids of the Registry installs of `slug` the owner has on. */
export function activeRegistryInstalls(rows: readonly PluginRow[], slug: string): string[] {
  return rows.flatMap((row) => row.source === "registry" && row.status === "active" && row.slug === slug && typeof row.id === "string" ? [row.id] : []);
}

/**
 * Whether the store's own config mounts plugin `id`, and may be asked as that mount. EmDash fills `configuredPlugins`
 * and `sandboxedPluginEntries` from the config; a Registry install is only ever in `sandboxedPlugins`, left out here,
 * so it is `absent`. A mount is `on` only while its row is the config's own and active, or EmDash has not written one
 * yet. A row that is off, or that belongs to a Registry install of the same id, makes it `off`, loaded or not.
 */
export function configMount(runtime: StoreRuntime, id: string, rows: readonly PluginRow[] | null): "absent" | "on" | "off" {
  const { configuredPlugins, sandboxedPluginEntries } = runtime as { configuredPlugins?: unknown; sandboxedPluginEntries?: unknown };
  if (!installedPluginIds({ configuredPlugins, sandboxedPluginEntries } as never).includes(id)) return "absent";
  if (!rows) return "off";
  const row = rows.find((candidate) => candidate.id === id);
  return !row || (row.source === "config" && row.status === "active") ? "on" : "off";
}

/**
 * The installed Coupons plugin's id: its own id, its Registry id when the store's config mounts it, or the active
 * Registry install whose slug is dinkus-coupons.
 */
export async function couponsPluginId(runtime: StoreRuntime): Promise<string | null> {
  const ids = installedPluginIds(runtime as never);
  if (ids.includes(COUPONS_SLUG) && isPost(runtime, COUPONS_SLUG, ANSWER_ROUTE)) return COUPONS_SLUG;
  const rows = await pluginRows(runtime);
  if (!rows) return null;
  if (configMount(runtime, COUPONS_RUNTIME_ID, rows) === "on" && isPost(runtime, COUPONS_RUNTIME_ID, ANSWER_ROUTE)) return COUPONS_RUNTIME_ID;
  const found = activeRegistryInstalls(rows, COUPONS_SLUG).filter((id) => ids.includes(id) && isPost(runtime, id, ANSWER_ROUTE));
  return found.length === 1 ? found[0]! : null;
}

/** The most category slugs Coupons takes on one line; more makes its `checkout/answer` refuse the whole ask. */
export const COUPON_LINE_CATEGORIES_MAX = 50;

/**
 * A checkout line as Coupons takes it: in Commerce's line order, the unit price in whole cents.
 * `truncatedCategories` is the store's own note that the product sits in more published collections than a
 * line can carry; it is never sent to Coupons. Checkout does not treat a miss against that shortened list as
 * proof the code is inapplicable.
 */
export type CouponLine = Readonly<{
  item: string; product: string; price: string; quantity: number; sale: boolean;
  categories: readonly string[]; truncatedCategories?: true;
}>;
export type CouponResult =
  | Readonly<{ code: string; ok: true; off: string; freeShipping: boolean }>
  | Readonly<{ code: string; ok: false; reason: string; message: string }>;
export type AddonAnswer = Readonly<{ from: string; ref?: string; codes: readonly string[]; ship?: "free"; lines: readonly { item: string; price: string; qty: number; off: string }[] }>;
export type CouponAnswer = Readonly<{ codes: readonly CouponResult[]; answer: AddonAnswer | null }>;

export type CouponAsk = Readonly<{
  /** The cart key's public half, or the name a Pay holds its uses under (`holdName`); Coupons keeps only a hash of it. */
  cart: string;
  connection?: string;
  email?: string;
  codes: readonly string[];
  lines: readonly CouponLine[];
  hold: boolean;
}>;

function unwrap(body: unknown): unknown {
  return body && typeof body === "object" && (body as { success?: unknown }).success === true ? (body as { data?: unknown }).data : null;
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const cents = (value: unknown): value is string => typeof value === "string" && /^\d{1,10}$/u.test(value);

/** Coupons' answer, checked before anything is shown or sent on. */
export function parseCouponAnswer(raw: unknown, lines: readonly CouponLine[]): CouponAnswer | null {
  if (!record(raw) || !Array.isArray(raw.codes)) return null;
  const codes: CouponResult[] = [];
  for (const entry of raw.codes) {
    if (!record(entry) || typeof entry.code !== "string" || entry.code.length > COUPON_CODE_MAX) return null;
    if (entry.ok === true && cents(entry.off) && typeof entry.freeShipping === "boolean") codes.push({ code: entry.code, ok: true, off: entry.off, freeShipping: entry.freeShipping });
    else if (entry.ok === false && typeof entry.reason === "string" && typeof entry.message === "string" && entry.message.length <= 200) {
      codes.push({ code: entry.code, ok: false, reason: entry.reason, message: entry.message });
    } else return null;
  }
  const answer = raw.answer;
  if (answer === null) return { codes, answer: null };
  if (!record(answer) || answer.from !== COUPONS_SLUG || !Array.isArray(answer.codes) || !Array.isArray(answer.lines) ||
      answer.lines.length !== lines.length) return null;
  // Every line, in the order sent, with the price and quantity sent; Commerce checks them once more against the cart.
  if (!answer.lines.every((line, index) => record(line) && line.item === lines[index]!.item && line.price === lines[index]!.price &&
      line.qty === lines[index]!.quantity && cents(line.off))) return null;
  return { codes, answer: answer as AddonAnswer };
}

/** Asks Coupons about the typed codes; null when Coupons is not installed or did not answer. */
export async function askCoupons(origin: string, ask: CouponAsk): Promise<CouponAnswer | null> {
  return withStoreRuntime(async (runtime) => {
    const id = await couponsPluginId(runtime);
    if (!id) return null;
    const body = {
      cart: ask.cart,
      ...(ask.connection ? { connection: ask.connection } : {}),
      ...(ask.email ? { email: ask.email } : {}),
      codes: ask.codes,
      // Only what Coupons takes: a line's truncation note stays in the store, and no line ever
      // carries more slugs than Coupons allows, which would refuse the whole ask.
      lines: ask.lines.map(({ item, product, price, quantity, sale, categories }) => ({
        item, product, price, quantity, sale, categories: categories.slice(0, COUPON_LINE_CATEGORIES_MAX),
      })),
      ...(ask.hold ? { hold: true } : {}),
    };
    const raw = await runtime.handlePluginApiRoute(id, "POST", ANSWER_ROUTE, new Request(new URL(`/_emdash/api/plugins/${id}/${ANSWER_ROUTE}`, origin), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    const text = JSON.stringify(raw);
    if (typeof text !== "string" || new TextEncoder().encode(text).byteLength > MAX_ANSWER_BYTES) return null;
    return parseCouponAnswer(unwrap(JSON.parse(text)), ask.lines);
  });
}

/**
 * Whether the box takes codes: the store has the Coupons plugin, and its Commerce has the add-ons door
 * (commerce-addons-door-20261124). A Commerce release without the door leaves the old disabled box, so Coupons
 * installed first never shows a code that checkout could not carry.
 */
export async function couponsInstalled(commerceId: string = COMMERCE_REGISTRY_RUNTIME_ID): Promise<boolean> {
  return Boolean(await withStoreRuntime(async (runtime) =>
    isPost(runtime, commerceId, ADDONS_ROUTE) && Boolean(await couponsPluginId(runtime))));
}

/** The codes to check, and the unsubmitted draft to show again after Remove. */
export function readCouponForm(form: FormData): Readonly<{ codes: string[]; applying: boolean; draft: string }> {
  const typed = String(form.get("couponCode") ?? "");
  const removed = String(form.get("couponRemove") ?? "").trim().toUpperCase();
  const kept = form.getAll("coupon").map((value) => String(value).trim());
  const codes: string[] = [];
  for (const code of removed ? kept : [...kept, typed.trim()]) {
    if (!code || code.length > COUPON_CODE_MAX || code.toUpperCase() === removed) continue;
    if (codes.some((other) => other.toUpperCase() === code.toUpperCase())) continue;
    if (codes.length < COUPON_CODES_MAX) codes.push(code);
  }
  return { codes, applying: form.get("intent") === "apply" || removed.length > 0, draft: removed ? typed.slice(0, COUPON_CODE_MAX) : "" };
}

/**
 * The name one Pay holds its uses under. Coupons knows a hold only by the `cart` it was asked for, so with a name of its
 * own a Pay that comes to nothing gives back what it held itself, never what another Pay for the same cart holds
 * (template-store#282). `pay` is everything the shopper sent: the same form sent twice is one Pay.
 */
export async function holdName(cart: string, pay: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(pay)));
  return `${cart}.${Array.from(new Uint8Array(digest, 0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Gives back the uses held for a cart, or under a Pay's own name. Holds lapse on their own after an hour. */
export async function releaseCoupons(origin: string, cart: string): Promise<void> {
  await withStoreRuntime(async (runtime) => {
    const id = await couponsPluginId(runtime);
    if (!id) return;
    await runtime.handlePluginApiRoute(id, "POST", "checkout/release", new Request(new URL(`/_emdash/api/plugins/${id}/checkout/release`, origin), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cart }),
    }));
  });
}
