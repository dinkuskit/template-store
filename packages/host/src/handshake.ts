import { OptionsRepository } from "emdash";
import { getPublicOrigin } from "emdash/api/route-utils";
import { callPlugin, hasDoors, isMounted, type HostRuntime } from "./call.ts";
import { HOST_CONTRACT, isRecord, isText, PROVIDER_KEYS_SETTING, STORE_ROUTES, type HostBinding, type PaymentAccount } from "./contract.ts";
import { secretSetting, syncHostProofKey } from "./proof-key.ts";
import { checkCourierSenders } from "./senders.ts";

/*
 * Before money moves the host makes sure of three things: Commerce and Payments hold the same proof key, Commerce is
 * bound to the account Payments uses, and Commerce speaks this version. If not, no new checkout opens. Payments
 * already taken are settled all the same; what doesn't fit goes to payment review, never to paid.
 */

const STORE_ID_OPTION = "dinkuskit:host:store_id";
const LAST_RUN_OPTION = "dinkuskit:host:last_run";
/** The minute run notes that it is alive this often, which spares D1 a write a minute. */
const NOTE_EVERY_MS = 4 * 60_000;
const STALE_AFTER_MS = 10 * 60_000;

export type HostState = "compatible" | "incompatible" | "missing" | "kid_mismatch";
export type HostWarning = "timer_stale" | "senders_invalid";
export type HostCode =
  | "COMMERCE_MISSING" | "PAYMENTS_MISSING" | "ENCRYPTION_KEY_MISSING" | "PAYMENTS_NOT_CONNECTED" | "PAYMENTS_KEYS_UNREADABLE"
  | "PAYMENTS_ACCOUNT_NOT_READY" | "LIVE_PAYMENTS_DISALLOWED" | "SITE_URL_MISSING" | "SITE_URL_NOT_HTTPS"
  | "PAYMENTS_INCOMPATIBLE" | "COMMERCE_INCOMPATIBLE" | "PROOF_KEY_MISMATCH" | "HOST_CHECK_FAILED";

export interface HostBanner {
  level: "error" | "warning";
  code: HostCode | "TIMER_STALE" | "SENDERS_INVALID";
  /** For the store's owner, in the admin. Holds no account, key or shopper detail. */
  message: string;
}
export interface HostReadiness {
  state: HostState;
  /** Whether a new checkout may start. Settling payments never waits for this. */
  checkoutOpen: boolean;
  code: HostCode | null;
}
export interface HostHealth extends HostReadiness {
  warnings: HostWarning[];
  banners: HostBanner[];
}

const MESSAGES: Record<HostBanner["code"], string> = {
  COMMERCE_MISSING: "Checkout is closed: DinkusKit Commerce is not installed or is turned off. Turn it on under Plugins.",
  PAYMENTS_MISSING: "Checkout is closed: DinkusKit Payments is not installed or is turned off. Turn it on under Plugins.",
  ENCRYPTION_KEY_MISSING: "Checkout is closed: the store has no usable EMDASH_ENCRYPTION_KEY. Restore the saved recovery key, then deploy again.",
  PAYMENTS_NOT_CONNECTED: "Checkout is closed: no payment account is connected. Add your keys under Store > Payment settings.",
  PAYMENTS_KEYS_UNREADABLE: "Checkout is closed: the saved payment keys can't be read. Paste them again under Store > Payment settings.",
  PAYMENTS_ACCOUNT_NOT_READY: "Checkout is closed: the payment account can't take payments yet. Finish it with your provider, then press Check under Store > Payment settings.",
  LIVE_PAYMENTS_DISALLOWED: "Checkout is closed: this storefront only allows test-mode payments, not a live payment account.",
  SITE_URL_MISSING: "Checkout is closed: the store doesn't know its own address. Set Site URL under Settings > General, then deploy the store again.",
  SITE_URL_NOT_HTTPS: "Checkout is closed: Authorize.net only sends shoppers back to an https:// address. Set one as Site URL under Settings > General, then deploy the store again.",
  PAYMENTS_INCOMPATIBLE: "Checkout is closed: this version of DinkusKit Payments doesn't work with the store's code. Update both to matching versions.",
  COMMERCE_INCOMPATIBLE: "Checkout is closed: this version of DinkusKit Commerce doesn't work with the store's code. Update both to matching versions. Payments already taken are still recorded.",
  PROOF_KEY_MISMATCH: "Checkout is closed: Commerce and Payments don't hold the same proof key. Deploy the store again. Payments already taken go to payment review.",
  HOST_CHECK_FAILED: "Checkout is closed: the store could not check its payment setup. It tries again every minute.",
  TIMER_STALE: "The store's one-minute timer isn't running, so late payments, shipping labels and order emails wait. Check the Worker's cron trigger.",
  SENDERS_INVALID: "Order news has no matching sender, so some order emails may not go out. Update the store's code.",
};

const closed = (state: Exclude<HostState, "compatible">, code: HostCode): HostReadiness => ({ state, checkoutOpen: false, code });

type SavedAccount = { state: "none" | "unreadable" } | { state: "saved"; ready: boolean; account: PaymentAccount; revision: string | null };

/**
 * The account Payments takes payments with. No Payments route names it, so the host reads the encrypted setting and
 * keeps only what names the account. The keys beside it go no further than this function.
 */
export async function readPaymentAccount(runtime: Pick<HostRuntime, "db">): Promise<SavedAccount> {
  const setting = await secretSetting(runtime, "payments", PROVIDER_KEYS_SETTING).read();
  if (!setting || setting.value === "") return { state: "none" };
  let saved: unknown = null;
  // A JSON.parse message can quote its input, so the error is dropped.
  try { saved = JSON.parse(setting.value ?? "null"); } catch { /* unreadable */ }
  if (!isRecord(saved)) return { state: "unreadable" };
  const { provider, mode, ready } = saved;
  const id = provider === "authorize_net" ? saved.merchantId : saved.accountId;
  if ((provider !== "stripe" && provider !== "authorize_net") || (mode !== "test" && mode !== "live") ||
      typeof id !== "string" || !/^[^\s:]{1,200}$/.test(id)) return { state: "unreadable" };
  return {
    state: "saved",
    // Payments' own rule: Stripe's test mode works before the account is finished; nothing else does.
    ready: ready === true || (provider === "stripe" && mode === "test"),
    account: { provider, mode, merchantAccountId: id }, revision: setting.revision,
  };
}

/** The saved keys Payments last found in order, by their revision. */
let accepted: string | null = null;

/**
 * Lets Payments judge its own keys before Commerce hears whose they are: only Payments can tell that a key and the
 * account beside it belong together. It is asked after a checkout nobody has, so it reads its keys, calls no provider
 * and answers that there is no such checkout. EmDash logs that answer as an error, so it is asked once for each saved
 * set of keys.
 */
async function askPayments(runtime: HostRuntime, revision: string | null): Promise<HostReadiness | null> {
  if (revision !== null && revision === accepted) return null;
  const answer = await callPlugin(runtime, "payments", "settlement/verify", { body: { attemptId: "dinkus-host:handshake" } });
  switch (answer.ok ? "UNEXPECTED_ANSWER" : answer.code) {
    case "UNKNOWN_ATTEMPT": {
      // The keys may have been replaced in between, and then Payments judged other ones than those read before.
      const now = await readPaymentAccount(runtime);
      if (now.state !== "saved" || now.revision !== revision) return closed("incompatible", "HOST_CHECK_FAILED");
      accepted = revision;
      return null;
    }
    case "NOT_CONNECTED": return closed("missing", "PAYMENTS_NOT_CONNECTED");
    case "KEYS_UNREADABLE": return closed("missing", "PAYMENTS_KEYS_UNREADABLE");
    case "HOST_KEY_MISSING": return closed("kid_mismatch", "PROOF_KEY_MISMATCH");
    default: return closed("incompatible", "HOST_CHECK_FAILED");
  }
}

/** The store's own name in payment records, made once. EmDash has no public site id, and an address can change. */
export async function storeId(runtime: Pick<HostRuntime, "db">): Promise<string> {
  const options = new OptionsRepository(runtime.db);
  const saved = await options.get<unknown>(STORE_ID_OPTION);
  if (isText(saved, 200)) return saved;
  await options.setIfAbsent(STORE_ID_OPTION, `store_${crypto.randomUUID()}`);
  const made = await options.get<unknown>(STORE_ID_OPTION);
  if (!isText(made, 200)) throw new Error("STORE_ID_UNREADABLE: the store has no usable id.");
  return made;
}

const originOf = (value: unknown): string | null => {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const { protocol, hostname, origin } = new URL(value);
  return protocol === "https:" || (protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname)) ? origin : null;
};

/**
 * The store's address the way EmDash tells its plugins: the configured one, then Settings > General, then the one from
 * setup. Never a request's, so the checkout page and the schedule always name the same pay page.
 */
export async function siteOrigin(runtime: Pick<HostRuntime, "db" | "config">): Promise<string | null> {
  const none = "https://none.invalid";
  const configured = getPublicOrigin(new URL(none), runtime.config);
  if (configured !== none) return originOf(configured);
  const saved = await new OptionsRepository(runtime.db).getMany<unknown>(["site:url", "emdash:site_url"]);
  return originOf(saved.get("site:url")) ?? originOf(saved.get("emdash:site_url"));
}

/** Run before a checkout starts and at the start of each minute. Repeating it writes nothing. */
export async function ensureHostReady(runtime: HostRuntime, options?: { requiredMode?: "test" }): Promise<HostReadiness> {
  try {
    if (!isMounted(runtime, "commerce")) return closed("missing", "COMMERCE_MISSING");
    if (!isMounted(runtime, "payments")) return closed("missing", "PAYMENTS_MISSING");
    // First of all, because payments already taken need the key even when no new checkout can open.
    const key = await syncHostProofKey(runtime);
    if (!hasDoors(runtime, "commerce", STORE_ROUTES.commerce)) return closed("incompatible", "COMMERCE_INCOMPATIBLE");
    if (!hasDoors(runtime, "payments", STORE_ROUTES.payments)) return closed("incompatible", "PAYMENTS_INCOMPATIBLE");
    if (!key.ready) return closed("missing", "ENCRYPTION_KEY_MISSING");
    const origin = await siteOrigin(runtime);
    if (!origin) return closed("missing", "SITE_URL_MISSING");
    const saved = await readPaymentAccount(runtime);
    if (saved.state !== "saved") return closed("missing", saved.state === "none" ? "PAYMENTS_NOT_CONNECTED" : "PAYMENTS_KEYS_UNREADABLE");
    // Payments would refuse a new checkout, and once bound Commerce would lock carts for it.
    if (!saved.ready) return closed("missing", "PAYMENTS_ACCOUNT_NOT_READY");
    if (options?.requiredMode && saved.account.mode !== options.requiredMode) return closed("incompatible", "LIVE_PAYMENTS_DISALLOWED");
    if (saved.account.provider === "authorize_net" && !origin.startsWith("https:")) return closed("missing", "SITE_URL_NOT_HTTPS");
    const refusal = await askPayments(runtime, saved.revision);
    if (refusal) return refusal;
    const binding: HostBinding = { ...saved.account, storeId: await storeId(runtime) };
    const answer = await callPlugin(runtime, "commerce", "checkout/host", { body: { contract: HOST_CONTRACT, ...binding } });
    if (!answer.ok || !isRecord(answer.data) || answer.data.contract !== HOST_CONTRACT || answer.data.ready !== true) {
      return closed("incompatible", "COMMERCE_INCOMPATIBLE");
    }
    if (answer.data.kid !== key.kid) return closed("kid_mismatch", "PROOF_KEY_MISMATCH");
    return { state: "compatible", checkoutOpen: true, code: null };
  } catch {
    return closed("incompatible", "HOST_CHECK_FAILED");
  }
}

/** The minute run was here. */
export async function noteRun(runtime: Pick<HostRuntime, "db">, now = Date.now()): Promise<void> {
  const options = new OptionsRepository(runtime.db);
  const last = Date.parse(String(await options.get<unknown>(LAST_RUN_OPTION)));
  if (!(Math.abs(now - last) < NOTE_EVERY_MS)) await options.set(LAST_RUN_OPTION, new Date(now).toISOString());
}

const banner = (level: HostBanner["level"], code: HostBanner["code"]): HostBanner => ({ level, code, message: MESSAGES[code] });
/** When the store itself can't be reached. */
export const healthUnknown = (): HostHealth => ({ ...closed("incompatible", "HOST_CHECK_FAILED"), warnings: [], banners: [banner("error", "HOST_CHECK_FAILED")] });

/** Everything the owner should know, for the admin. */
export async function readHostHealth(runtime: HostRuntime, now = Date.now()): Promise<HostHealth> {
  const readiness = await ensureHostReady(runtime);
  const warnings: HostWarning[] = [];
  const last = await new OptionsRepository(runtime.db).get<unknown>(LAST_RUN_OPTION).then((at) => Date.parse(String(at)), () => Number.NaN);
  if (!(now - last < STALE_AFTER_MS)) warnings.push("timer_stale");
  if (await checkCourierSenders(runtime).then((problems) => problems.length > 0, () => true)) warnings.push("senders_invalid");
  return {
    ...readiness, warnings,
    banners: [
      ...(readiness.code ? [banner("error", readiness.code)] : []),
      ...warnings.map((warning) => banner("warning", warning === "timer_stale" ? "TIMER_STALE" : "SENDERS_INVALID")),
    ],
  };
}
