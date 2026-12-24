import { courierScheduled } from "@dinkuskit/courier/store";
import { emdashRuntime, type RunWithRuntime } from "./call.ts";
import { settleCheckout, startCheckout, type SettleCheckoutResult, type StartCheckoutInput, type StartCheckoutResult } from "./checkout-start.ts";
import { healthUnknown, readHostHealth, type HostHealth } from "./handshake.ts";
import { createMinute, type EmDashScheduled, type Minute, type Scheduled } from "./reconcile.ts";
import { handleWebhook } from "./webhook.ts";

export { PAY_PAGE_PATH, PLUGIN_IDS } from "./contract.ts";
export { readTrustedReturnOrigin, visitorIp } from "./request.ts";
export { createStoreServices } from "./services.ts";
export type { SettleCheckoutResult, StartCheckoutInput, StartCheckoutResult } from "./checkout-start.ts";
export type { HostBanner, HostCode, HostHealth, HostReadiness, HostState, HostWarning } from "./handshake.ts";
export type { StoreServiceResolver, StoreServices } from "./services.ts";

export interface StoreHostOptions {
  /** `createScheduledHandler()` from `@emdash-cms/cloudflare/worker`. */
  emdashScheduled: EmDashScheduled;
  /** For tests: stands in for `withEmDashRuntime` from `emdash/middleware`. */
  withEmDashRuntime?: RunWithRuntime;
}

export interface StoreHost {
  /** The Worker's `scheduled()`: EmDash's own work, then payments, Ship and the courier. */
  scheduled: Scheduled<Promise<void>>;
  /** Answers a payment provider's notice, or null when the request is for the site. */
  webhook(request: Request, env?: unknown, ctx?: Minute): Promise<Response> | null;
  /** Takes the shopper's cart to its payment page. Also run it on every visit to `PAY_PAGE_PATH`. */
  startCheckout(input: StartCheckoutInput): Promise<StartCheckoutResult>;
  /** Records the payment of a shopper who came back. */
  settleCheckout(input: Pick<StartCheckoutInput, "cartKey">): Promise<SettleCheckoutResult>;
  /** Whether checkout is open and what the owner should fix. */
  health(): Promise<HostHealth>;
}

const unavailable = { status: "pending", orderId: null, code: "STORE_UNAVAILABLE" } as const;

/** The store Worker's own code between Commerce, Payments, Ship and Courier. */
export function createStoreHost({ emdashScheduled, withEmDashRuntime: run = emdashRuntime }: StoreHostOptions): StoreHost {
  return {
    scheduled: createMinute({ run, emdashScheduled, courierScheduled }),
    webhook: (request, _env, ctx) => handleWebhook(run, request, ctx),
    startCheckout: (input) => run((runtime) => startCheckout(runtime, input)).catch((error: unknown) => {
      // That one is the store's own mistake. Anything else is a moment without a database.
      if (error instanceof Error && error.message.startsWith("BAD_RETURN_URL")) throw error;
      return unavailable;
    }),
    settleCheckout: (input) => run((runtime) => settleCheckout(runtime, input)).catch(() => unavailable),
    health: () => run((runtime) => readHostHealth(runtime)).catch(() => healthUnknown()),
  };
}
