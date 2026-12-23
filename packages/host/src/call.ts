import type { withEmDashRuntime } from "emdash/middleware";
import { isRecord, PLUGIN_IDS, READ_ROUTES, STORE_ROUTES, type StorePlugin, type StoreRoute } from "./contract.ts";

type EmDashRuntime = Parameters<Parameters<typeof withEmDashRuntime>[0]>[0];
/** The part of EmDash's runtime the host uses. */
export type HostRuntime = Pick<
  EmDashRuntime,
  "db" | "config" | "getPluginRouteMeta" | "handlePluginApiRoute" | "configuredPlugins" | "sandboxedPlugins" | "sandboxedPluginEntries"
>;
export type RunWithRuntime = <T>(run: (runtime: HostRuntime) => T | Promise<T>) => Promise<T>;

/** A plugin's answer, or the code of its refusal. A plugin's own words are dropped: they can quote what it was sent. */
export type CallResult = { ok: true; data: unknown } | { ok: false; code: string };

/** Every refusal the plugins document. Anything else is `CALL_FAILED`: nothing is known, so send it again. */
const KNOWN_CODES = new Set([
  "STORE_ONLY", "METHOD_NOT_ALLOWED",
  // Commerce
  "BAD_HOST_BINDING", "BAD_SESSION", "SESSION_REFUSED", "LOCK_NOT_FOUND", "BAD_PROOF", "BUSY", "BAD_FULFILLMENT",
  // Payments
  "NOT_CONNECTED", "KEYS_UNREADABLE", "HOST_KEY_MISSING", "ACCOUNT_MISMATCH", "MODE_MISMATCH", "ACCOUNT_NOT_READY", "REQUEST_CHANGED",
  "BAD_SIGNATURE", "WEBHOOK_NOT_SET_UP", "UNKNOWN_ATTEMPT", "NOT_PAID", "BAD_REQUEST", "BAD_RETURN_URL",
  "STRIPE_UNAVAILABLE", "AUTHORIZE_NET_UNAVAILABLE", "SETTLEMENT_UNAVAILABLE",
  // Ship
  "BAD_SYNC_REQUEST",
  // EmDash, before the plugin runs
  "NOT_FOUND", "STORAGE_INDEXES_NOT_READY", "INVALID_PLUGIN_REQUEST",
]);
export const CALL_FAILED = "CALL_FAILED";

/**
 * EmDash passes on only the message of a sandboxed plugin's error, as `ROUTE_ERROR`, and its Node sandbox puts words
 * in front of it. So the plugin's code is looked for anywhere in the message; the first one is the plugin's.
 */
export function refusalCode(error: unknown): string {
  const { code, message } = isRecord(error) || error instanceof Error ? error as { code?: unknown; message?: unknown } : {};
  const named = typeof message === "string" ? message.match(/\b[A-Z][A-Z0-9_]+\b/g)?.find((word) => KNOWN_CODES.has(word)) : undefined;
  return named ?? (typeof code === "string" && KNOWN_CODES.has(code) ? code : CALL_FAILED);
}

/** A plugin call needs some address; no plugin reads one that isn't given on purpose. */
const NO_ORIGIN = "https://store.invalid";

async function send(
  runtime: HostRuntime, pluginId: string, route: string, init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: BodyInit; search?: string },
  origin = NO_ORIGIN, person?: Parameters<HostRuntime["handlePluginApiRoute"]>[4],
): Promise<CallResult> {
  const { search = "", ...rest } = init;
  try {
    const request = new Request(new URL(`/_emdash/api/plugins/${pluginId}/${route}${search}`, origin), rest);
    const answer = await runtime.handlePluginApiRoute(pluginId, init.method, route, request, person);
    if (answer.success) return { ok: true, data: "data" in answer ? answer.data : undefined };
    return { ok: false, code: refusalCode("error" in answer ? answer.error : undefined) };
  } catch (error) {
    return { ok: false, code: refusalCode(error) };
  }
}

export interface StoreCall {
  /** Sent as JSON, unless `bytes` is given. */
  body?: unknown;
  bytes?: Uint8Array<ArrayBuffer>;
  headers?: Record<string, string>;
  /** The store's own address, for the one door that checks it (`checkout/addons/start`). */
  origin?: string;
}

/**
 * The only way the host calls a plugin: one route of its list, with nobody signed in. A route outside the list is a
 * defect in the store's code and is refused before anything is sent.
 */
export async function callPlugin<P extends StorePlugin>(
  runtime: HostRuntime, plugin: P, route: StoreRoute<P>, { body = {}, bytes, headers, origin }: StoreCall = {},
): Promise<CallResult> {
  const routes: readonly string[] | undefined = Object.hasOwn(STORE_ROUTES, plugin) ? STORE_ROUTES[plugin] : undefined;
  if (!routes?.includes(route)) throw new Error("ROUTE_NOT_ALLOWED: the host does not call that plugin route.");
  return send(runtime, PLUGIN_IDS[plugin], route, {
    method: "POST",
    headers: bytes ? { ...headers } : { "content-type": "application/json", ...headers },
    body: bytes ?? JSON.stringify(body),
  }, origin);
}

/** Whether the store has the plugin and it is on. */
export function isMounted(runtime: Pick<HostRuntime, "getPluginRouteMeta">, plugin: StorePlugin): boolean {
  return runtime.getPluginRouteMeta(PLUGIN_IDS[plugin], STORE_ROUTES[plugin][0]) !== null;
}

/**
 * Whether the store's version of a plugin has these doors. For one a sandboxed plugin doesn't declare, EmDash still
 * answers "private", but it can't say which methods it takes.
 */
export function hasDoors<P extends StorePlugin>(runtime: Pick<HostRuntime, "getPluginRouteMeta">, plugin: P, routes: readonly StoreRoute<P>[]): boolean {
  return routes.every((route) => {
    const door = runtime.getPluginRouteMeta(PLUGIN_IDS[plugin], route);
    return door?.public === false && door.methods?.includes("POST") === true;
  });
}

/** Commerce's public catalog, one page or one item. These routes only read. */
export function readCatalog(runtime: HostRuntime, ask: { cursor?: string | undefined } | { itemId: string }): Promise<CallResult> {
  const [route, query] = "itemId" in ask ? [READ_ROUTES.catalogShow, new URLSearchParams({ itemId: ask.itemId })]
    : [READ_ROUTES.catalogList, new URLSearchParams(ask.cursor ? { cursor: ask.cursor } : {})];
  return send(runtime, PLUGIN_IDS.commerce, route, { method: "GET", search: query.size > 0 ? `?${query}` : "" });
}

/** The person an MCP token belongs to, as far as Commerce needs to know them. */
export interface Principal { id: string; role: number }

/**
 * Commerce's orders, one page or one order. Its `orders` door also changes orders, so the body is made here and can
 * only read. It is the one call that names a person, because Commerce checks their role itself; their name and email
 * stay behind.
 */
export function readOrders(runtime: HostRuntime, { id, role }: Principal, ask: { cursor?: string | undefined } | { orderId: string }): Promise<CallResult> {
  const body = "orderId" in ask ? { action: "show", orderId: ask.orderId }
    : { action: "list", order: "newest", ...(ask.cursor ? { cursor: ask.cursor } : {}) };
  return send(runtime, PLUGIN_IDS.commerce, READ_ROUTES.orders,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, undefined,
    { id, role, email: "", name: null, createdAt: new Date(0) });
}

/**
 * EmDash's own entry point for the store's code. Loaded when first used: the module exists only inside an EmDash site.
 * A warm isolate doesn't hear of a plugin turned off or on in another one, so it looks first and fails if it can't, as
 * EmDash does before a plugin route over HTTP.
 */
export const emdashRuntime: RunWithRuntime = async (run) => (await import("emdash/middleware")).withEmDashRuntime(async (runtime) => {
  await runtime.refreshPluginState();
  return run(runtime);
});

/** `work`, or `late` once `ms` have passed. What was started goes on by itself; every step of it is safe to repeat. */
export async function within<T, L>(ms: number, work: Promise<T>, late: L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  work.catch(() => {});
  try {
    return await Promise.race([work, new Promise<L>((resolve) => { timer = setTimeout(() => resolve(late), Math.max(0, ms)); })]);
  } finally {
    clearTimeout(timer);
  }
}
