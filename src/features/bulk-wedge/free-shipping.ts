import { formatUsdMinor } from "../store-shell/price.js";

/**
 * The free-shipping progress bar on the cart: how far the cart's subtotal is from the store's free-shipping
 * amount. The amount is the store's own setting (`readBulkWedgeConfig`); checkout still prices shipping, so the
 * bar promises nothing the checkout does not confirm. Pure and browser-safe.
 */
export type FreeShippingProgressView = Readonly<{
  state: "progress" | "unlocked";
  /** Whole percent of the way there, rounded down; 100 only once unlocked. */
  percent: number;
  /** USD minor units still missing; "0" once unlocked. */
  remainingMinor: string;
  thresholdText: string;
  /** "$12.50 away from Free Shipping" or "Free Shipping unlocked". */
  message: string;
  detail: string;
}>;

const MINOR = /^(?:0|[1-9][0-9]{0,14})$/u;

/**
 * Null when there is nothing true to show: no free-shipping amount, a subtotal the cart could not confirm, or a
 * cart that ships nothing. Reaching the amount exactly unlocks it.
 */
export function freeShippingProgressView(input: Readonly<{
  subtotalMinor: string | null | undefined;
  thresholdMinor: string | null | undefined;
  needsDelivery?: boolean | undefined;
}>): FreeShippingProgressView | null {
  const { subtotalMinor, thresholdMinor } = input;
  if (input.needsDelivery === false) return null;
  if (typeof subtotalMinor !== "string" || typeof thresholdMinor !== "string") return null;
  if (!MINOR.test(subtotalMinor) || !MINOR.test(thresholdMinor)) return null;
  const subtotal = BigInt(subtotalMinor);
  const threshold = BigInt(thresholdMinor);
  if (threshold <= 0n) return null;
  const thresholdText = formatUsdMinor(thresholdMinor);
  const detail = `Orders of ${thresholdText} or more ship free. Checkout confirms shipping.`;
  if (subtotal >= threshold) {
    return { state: "unlocked", percent: 100, remainingMinor: "0", thresholdText, message: "Free Shipping unlocked", detail };
  }
  const remaining = (threshold - subtotal).toString();
  return {
    state: "progress",
    percent: Number((subtotal * 100n) / threshold),
    remainingMinor: remaining,
    thresholdText,
    message: `${formatUsdMinor(remaining)} away from Free Shipping`,
    detail,
  };
}
