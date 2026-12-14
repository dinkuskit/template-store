import { safeStoreLink } from "./links.js";

/**
 * The two store settings the bulk components read. Both are optional and off by default, so a store that sets
 * neither looks exactly as it did.
 *
 * - `DINKUS_FREE_SHIPPING_OVER_MINOR`: the subtotal, in USD minor units (7500 is $75.00), from which the store
 *   ships free. It only draws the cart's progress bar; set it to the same amount the store's shipping rule uses,
 *   because checkout prices shipping from that rule, not from this setting.
 * - `DINKUS_WHOLESALE_QUOTE_URL`: where a buyer asks for a quote past the largest pack size: a same-store path
 *   (/wholesale), an https address or a mailto address.
 */
export type BulkWedgeConfig = Readonly<{
  freeShippingOverMinor: string | null;
  wholesaleQuoteHref: string | null;
}>;

const FREE_SHIPPING_MINOR = /^[1-9][0-9]{0,8}$/u;

export function readBulkWedgeConfig(env: Record<string, unknown> = process.env): BulkWedgeConfig {
  const freeOver = typeof env.DINKUS_FREE_SHIPPING_OVER_MINOR === "string" ? env.DINKUS_FREE_SHIPPING_OVER_MINOR.trim() : "";
  return {
    freeShippingOverMinor: FREE_SHIPPING_MINOR.test(freeOver) ? freeOver : null,
    wholesaleQuoteHref: safeStoreLink(env.DINKUS_WHOLESALE_QUOTE_URL, { mailto: true }),
  };
}
