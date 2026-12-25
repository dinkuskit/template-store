/**
 * What the store's own code may say to its plugins, and to nobody else. Every
 * plugin id and route the host uses is written here; a request can never name one.
 */

/** The version of the messages between the host, Commerce and Payments (Commerce's docs/contracts/host-seam.md). */
export const HOST_CONTRACT = 1;

/**
 * `r_` and the first 16 base32 characters of SHA-256(publisher DID, newline, slug): the id EmDash gives a Registry plugin.
 * A beta store installs Commerce, Payments and Ship from their `-beta` listings, so they run under other ids there.
 */
const STABLE_PLUGIN_IDS = Object.freeze({
  commerce: "r_gshdrqaldna3r7sn", // dinkus-commerce
  payments: "r_3brsc2on3bu673rn", // dinkus-payments
  email: "r_u4r5iuhb2q7onxac",
  ship: "r_ehdlg5cxkb3ffqvr", // dinkus-ship
  tax: "r_mzfpqg3qrtx5yhul",
  coupons: "r_7cua2iofljiwi4na",
} as const);
export type HostPlugin = keyof typeof STABLE_PLUGIN_IDS;
export type PluginIds = Readonly<Record<HostPlugin, string>>;

/** The reviewed ids of each operator build profile (`DINKUS_COMMERCE_PROFILE`). No request can pick one. */
export const PLUGIN_ID_PROFILES = Object.freeze({
  stable: STABLE_PLUGIN_IDS,
  beta: Object.freeze({
    ...STABLE_PLUGIN_IDS,
    commerce: "r_fjzjvld3ssb4j63o", // dinkus-commerce-beta
    payments: "r_sffx6l4z6mpqliki", // dinkus-payments-beta
    ship: "r_nhb4yqdnowdmkxyu", // dinkus-ship-beta
  } as const),
}) satisfies Readonly<Record<string, PluginIds>>;
export type CommerceProfile = keyof typeof PLUGIN_ID_PROFILES;

/** Vite's `define` in the store's server and Worker bundles (the starter's commerceProfileDefine). */
declare const __DINKUS_COMMERCE_PROFILE__: string | undefined;

/**
 * The store's build profile: the one Vite defines into the bundle, or, where nothing is bundled (Node scripts and
 * tests), the operator's `DINKUS_COMMERCE_PROFILE`. Unset is stable; anything but stable or beta fails closed.
 */
export function selectedCommerceProfile(): CommerceProfile {
  const name = typeof __DINKUS_COMMERCE_PROFILE__ === "undefined"
    ? (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.DINKUS_COMMERCE_PROFILE
    : __DINKUS_COMMERCE_PROFILE__;
  if (name === undefined) return "stable";
  if (name !== "stable" && name !== "beta") throw new Error("Invalid DINKUS_COMMERCE_PROFILE; expected stable or beta");
  return name;
}

/**
 * The ids this store calls its plugins by, for its build profile. Each one is looked up when read, so a Node config that
 * sets the profile after importing this still gets its own; a bundle's profile never changes.
 */
export const PLUGIN_IDS: PluginIds = Object.freeze(Object.defineProperties({} as PluginIds, Object.fromEntries(
  (Object.keys(STABLE_PLUGIN_IDS) as HostPlugin[]).map((plugin) => [plugin, {
    enumerable: true,
    get: () => PLUGIN_ID_PROFILES[selectedCommerceProfile()][plugin],
  }]),
)));

/** The private doors the host calls with nobody signed in. All take POST and refuse a call that carries a person. */
export const STORE_ROUTES = Object.freeze({
  commerce: Object.freeze(["checkout/host", "checkout/addons/start", "checkout/session", "checkout/financial-event", "fulfillment"] as const),
  payments: Object.freeze([
    "settlement/start", "settlement/verify", "settlement/webhook", "settlement/reverse", "settlement/reconcile", "settlement/ack",
  ] as const),
  ship: Object.freeze(["sync"] as const),
});
export type StorePlugin = keyof typeof STORE_ROUTES;
export type StoreRoute<P extends StorePlugin = StorePlugin> = (typeof STORE_ROUTES)[P][number];

/** Commerce's reads behind the MCP tools. `orders` also takes writes, so call.ts writes its whole body itself. */
export const READ_ROUTES = Object.freeze({
  catalogList: "catalog/public",
  catalogShow: "catalog/public/item",
  orders: "orders",
} as const);

/** Both plugins hold the same key ring in this encrypted setting (D10). */
export const HOST_PROOF_KEY_SETTING = "host_proof_key";
/** Payments' encrypted setting with the provider keys. No Payments route names the account, so the host reads it here. */
export const PROVIDER_KEYS_SETTING = "provider_keys";

/** The addresses Payments registers with each provider, and the only signature headers passed on. */
export const WEBHOOK_PATHS = Object.freeze({
  "/webhooks/payments/stripe": Object.freeze(["stripe-signature"] as const),
  "/webhooks/payments/authorize-net": Object.freeze(["x-anet-signature", "x-anet-notification-id"] as const),
});
export const WEBHOOK_MAX_BYTES = 256 * 1024;

/**
 * Where the store posts Authorize.net's form token from. Payments answers no address for it, and Commerce refuses a
 * session whose address changes, so the checkout and the schedule both have to name exactly this page.
 */
export const PAY_PAGE_PATH = "/checkout/pay";

/** The most ledger ids one `settlement/ack` takes. */
export const MAX_ACKS = 8;
/** The most orders or label ids one Ship `sync` takes. */
export const MAX_SYNC = 8;

/** The account a store takes payments with. */
export interface PaymentAccount {
  provider: "stripe" | "authorize_net";
  mode: "test" | "live";
  merchantAccountId: string;
}
export interface HostBinding extends PaymentAccount {
  storeId: string;
}

/** Commerce's frozen payment request. Payments reads all of it; the host only needs to know which attempt it is. */
export interface CheckoutLock extends HostBinding {
  orderId: string;
  lockVersion: number;
  payment: { attemptId: string } & Record<string, unknown>;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const isText = (value: unknown, max = 1024): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

export function readLock(value: unknown): CheckoutLock | null {
  if (!isRecord(value) || !isText(value.orderId) || !Number.isSafeInteger(value.lockVersion) || !isText(value.provider) ||
      !isRecord(value.payment) || !isText(value.payment.attemptId)) return null;
  return value as unknown as CheckoutLock;
}
