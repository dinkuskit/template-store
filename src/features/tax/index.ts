import { installedPluginIds } from "@dinkuskit/courier";
import type { GuestCheckoutContact } from "../guest-cart/checkout-protocol.js";
import type { ServerCartPage } from "../guest-cart/server-view.js";
import { trustedStoreOrigin, type ServerCartContext } from "../guest-cart/server-cart.js";
import { COUPONS_RUNTIME_ID, configMountedPluginIds, withStoreRuntime, type StoreRuntime } from "../coupons/index.js";

/**
 * Sales tax at checkout (dinkuskit/tax ledger shared-addons-door). EmDash plugins cannot call each other, so as
 * checkout starts the store's own server code asks the Tax plugin for the rates of the order's address and hands
 * its answer to Commerce's private add-ons door beside Coupons'. Commerce takes the discounts off first, then works
 * out the tax, so Tax is never told what a coupon took off (tax-picks-rate-commerce-does-math).
 */
export const TAX_SLUG = "dinkus-tax";
/** Tax's Registry id (DinkusKit's publisher and the slug, hashed by EmDash), which a store that mounts Tax in its config gives it. */
export const TAX_RUNTIME_ID = "r_mzfpqg3qrtx5yhul";
const ANSWER_ROUTE = "checkout/answer";
const MAX_ANSWER_BYTES = 64 * 1024;

export type TaxLine = Readonly<{ item: string; price: string; qty: number }>;
/**
 * Tax's answer as the add-ons door takes it: the address it priced, shipping's rate, every line's rate, and the Orders
 * note as at most one code ("by-ZIP,-check-address" or "rate-typed-by-owner"), which the order keeps.
 */
export type TaxAnswer = Readonly<{
  from: string; ref: string; to: string; shipRate: string; codes?: readonly string[];
  lines: readonly Readonly<{ item: string; price: string; qty: number; off: "0"; rate: string }>[];
}>;

const isPost = (runtime: StoreRuntime, id: string) => {
  const meta = runtime.getPluginRouteMeta?.(id, ANSWER_ROUTE);
  return Boolean(meta && meta.public === false && meta.methods?.some((method) => method.toUpperCase() === "POST"));
};

/**
 * Where the Tax plugin is. `absent` only when the store is sure Tax is not installed: not loaded by its own id, not
 * mounted by the store's config under its Registry id, and no active Registry install with its slug. A Tax that is
 * installed but cannot be asked (no private POST route, its mount or install not loaded, more than one Tax, or the
 * store's plugin list unreadable) is `unavailable`, so checkout waits rather than starting untaxed.
 */
export type TaxPlugin = Readonly<{ kind: "absent" }> | Readonly<{ kind: "found"; id: string }> | Readonly<{ kind: "unavailable" }>;

export async function findTax(runtime: StoreRuntime): Promise<TaxPlugin> {
  const ids = installedPluginIds(runtime as never);
  const mounted = configMountedPluginIds(runtime);
  // Registry installs live in the store's database; without one, an opaque Registry plugin exposing
  // private POST checkout/answer could be Tax, so wait rather than start untaxed. The config's own
  // Tax and Coupons are known by their ids.
  const known: string[] = mounted.filter((id) => id === TAX_RUNTIME_ID || id === COUPONS_RUNTIME_ID);
  let rows: unknown[] = [];
  if (runtime.db) {
    try {
      rows = await runtime.db.selectFrom("_plugin_state").select(["plugin_id", "registry_slug"])
        .where("source", "=", "registry").where("status", "=", "active").execute();
    } catch {
      return { kind: "unavailable" };
    }
  } else if (ids.some((id) => id.startsWith("r_") && !known.includes(id) && isPost(runtime, id))) {
    return { kind: "unavailable" };
  }
  const installs = rows.flatMap((row) => {
    const { plugin_id: id, registry_slug: slug } = (row ?? {}) as { plugin_id?: unknown; registry_slug?: unknown };
    return slug === TAX_SLUG ? [id] : [];
  });
  // A Tax loaded by its own id (a local store), one the config mounts and a Registry install under another id are
  // different Taxes: checkout cannot tell which one keeps the owner's states, so it waits rather than ask the wrong one.
  const candidates = [...new Set([
    ...(ids.includes(TAX_SLUG) ? [TAX_SLUG] : []),
    ...(mounted.includes(TAX_RUNTIME_ID) ? [TAX_RUNTIME_ID] : []),
    ...installs,
  ])];
  if (!candidates.length) return { kind: "absent" };
  const [id] = candidates;
  return candidates.length === 1 && typeof id === "string" && ids.includes(id) && isPost(runtime, id) ? { kind: "found", id } : { kind: "unavailable" };
}

/** The cart's lines as the add-ons door names them: Commerce's line order (sorted by catalog item id), unit prices in cents. */
export function taxLines(page: ServerCartPage): TaxLine[] | null {
  const cart = page.result.cart?.lines ?? [];
  if (!cart.length || !page.snapshots) return null;
  const snapshots = new Map(page.snapshots.map((snapshot) => [snapshot.id, snapshot]));
  const lines: TaxLine[] = [];
  for (const { catalogItemId: item, quantity } of [...cart].sort((a, b) => a.catalogItemId.localeCompare(b.catalogItemId))) {
    const snapshot = snapshots.get(item);
    const price = snapshot?.found ? snapshot.price.unitMinor : null;
    if (!price || !/^\d{1,10}$/u.test(price)) return null;
    lines.push({ item, price, qty: quantity });
  }
  return lines;
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const rate = (value: unknown): value is string => typeof value === "string" && /^\d{1,6}$/u.test(value);

/** Tax's answer, checked before it goes on: every line, in the order sent, with the price and quantity sent. */
export function parseTaxAnswer(raw: unknown, lines: readonly TaxLine[]): { answer: TaxAnswer | null } | null {
  if (!record(raw) || !Object.hasOwn(raw, "answer")) return null;
  const answer = raw.answer;
  if (answer === null) return { answer: null };
  if (!record(answer) || answer.from !== TAX_SLUG || typeof answer.ref !== "string" || typeof answer.to !== "string" || !rate(answer.shipRate) ||
    !Array.isArray(answer.lines) || answer.lines.length !== lines.length) return null;
  // Codes as the add-ons door takes them: at most 6, each 1 to 64 printable characters without spaces.
  if (answer.codes !== undefined && !(Array.isArray(answer.codes) && answer.codes.length <= 6 &&
    answer.codes.every((code) => typeof code === "string" && /^[!-~]{1,64}$/u.test(code)))) return null;
  if (!answer.lines.every((line, index) => record(line) && line.item === lines[index]!.item && line.price === lines[index]!.price &&
    line.qty === lines[index]!.qty && line.off === "0" && rate(line.rate))) return null;
  return { answer: answer as TaxAnswer };
}

/**
 * What checkout does about sales tax. `none`: Tax is surely not installed, or it answered that the order's state is not
 * switched on, so checkout starts untaxed. `answer`: the rates go to Commerce beside the coupon answer, if there is one.
 * `unavailable`: Tax is or may be installed but did not answer, so checkout waits rather than starting without the tax
 * it may owe.
 */
export type TaxCheck = Readonly<{ kind: "none" }> | Readonly<{ kind: "answer"; answer: TaxAnswer }> | Readonly<{ kind: "unavailable" }>;

export async function checkTax(ctx: ServerCartContext, page: ServerCartPage, contact: GuestCheckoutContact): Promise<TaxCheck> {
  const origin = trustedStoreOrigin(ctx);
  const checked = await withStoreRuntime<TaxCheck>(async (runtime) => {
    const tax = await findTax(runtime);
    if (tax.kind !== "found") return { kind: tax.kind === "absent" ? "none" : "unavailable" };
    const { id } = tax;
    // The delivery address; billing when nothing ships, as Commerce names the address it taxes.
    const address = contact.delivery ?? contact.billing;
    const lines = taxLines(page);
    if (!address || !lines) return { kind: "unavailable" };
    try {
      const raw = await runtime.handlePluginApiRoute(id, "POST", ANSWER_ROUTE, new Request(new URL(`/_emdash/api/plugins/${id}/${ANSWER_ROUTE}`, origin), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address, lines }),
      }));
      const text = JSON.stringify(raw);
      if (typeof text !== "string" || new TextEncoder().encode(text).byteLength > MAX_ANSWER_BYTES) return { kind: "unavailable" };
      const body = JSON.parse(text) as unknown;
      const parsed = parseTaxAnswer(record(body) && body.success === true ? body.data : null, lines);
      // Untaxed only on Tax's own null: a reply that merely turns into null as JSON (NaN, Infinity) is out of shape.
      const said = record(raw) && record(raw.data) ? raw.data.answer : undefined;
      if (!parsed || (parsed.answer === null && said !== null)) return { kind: "unavailable" };
      return parsed.answer ? { kind: "answer", answer: parsed.answer } : { kind: "none" };
    } catch {
      return { kind: "unavailable" };
    }
  });
  // No store runtime: Commerce cannot be reached either, and whether Tax is installed is unknown.
  return checked ?? { kind: "unavailable" };
}

export const TAX_UNAVAILABLE = "Sales tax can't be worked out right now. Try again in a moment.";
