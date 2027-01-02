import { createStoreHost } from "@dinkuskit/host";
import { resolveStoreInventoryEngine } from "./inventory.js";

/**
 * The store's own code between Commerce, Payments, Ship and the courier (@dinkuskit/host), as the pages and routes use
 * it. The one-minute schedule is the Worker's (src/worker.ts), so this one has none.
 */
export const storeHost = createStoreHost({
  emdashScheduled: () => undefined,
  resolveInventoryEngine: resolveStoreInventoryEngine,
  requireInventoryEngine: false,
});

/** How long a page may trust the last look at whether the store can take payments. */
const OPEN_FOR_MS = 60_000;
/** Shorter while checkout is closed, so it opens soon after the owner connects an account. */
const CLOSED_FOR_MS = 10_000;
let looked: { open: boolean; until: number } | null = null;

/**
 * Whether the store can start a new checkout. Looking also gives Commerce the payment account it needs before it says
 * it is ready, so a store whose minute has not run yet opens too. Starting a checkout always checks again.
 */
export async function checkoutIsOpen(now = Date.now()): Promise<boolean> {
  if (looked && now < looked.until) return looked.open;
  const open = (await storeHost.health()).checkoutOpen;
  looked = { open, until: now + (open ? OPEN_FOR_MS : CLOSED_FOR_MS) };
  return open;
}

export function forgetCheckoutIsOpenForTest(): void {
  looked = null;
}
