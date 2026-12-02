import type { GuestCartCatalogSnapshot } from "./present.js";
import type { ServerCart } from "./server-cart.js";

/**
 * The reviewed-cart snapshot (dinkuskit/template-store#287). A checkout form is
 * stamped with the exact cart the shopper reviewed; submitting a form whose
 * stamp no longer matches the cart Commerce holds is refused before an order
 * is placed, so a stale tab can never finalize a changed cart unreviewed.
 * Commerce keeps the price authority: the stamp is built from Commerce's own
 * cart revision (`cart.version`) and its catalog prices, never from the browser.
 */
export const REVIEWED_CART_FIELD = "reviewToken";

export const REVIEWED_CART_CHANGED_MESSAGE =
  "Your cart changed since this page was shown. Review the updated items below, then continue to place your order.";

const UNIT_MINOR = /^(0|[1-9][0-9]{0,15})$/u;
const TOKEN_SHAPE = /^review:[0-9a-f]{64}:\d+$/u;

function unitOf(snapshot: GuestCartCatalogSnapshot | undefined): string {
  if (snapshot?.found && snapshot.price.listable) {
    const unit = snapshot.price.unitMinor;
    if (typeof unit === "string" && UNIT_MINOR.test(unit)) return unit;
  }
  return "unpriced";
}

/** The canonical cart identity: revision, item ids, quantities, unit prices and total. */
function canonicalReview(cart: ServerCart, snapshots: readonly GuestCartCatalogSnapshot[]): string {
  const byId = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot]));
  const sorted = [...cart.lines].sort((a, b) =>
    a.catalogItemId < b.catalogItemId ? -1 : a.catalogItemId > b.catalogItemId ? 1 : 0,
  );
  let subtotal = 0n;
  let priced = true;
  const lines = sorted.map((line) => {
    const unit = unitOf(byId.get(line.catalogItemId));
    if (unit === "unpriced") priced = false;
    else subtotal += BigInt(unit) * BigInt(line.quantity);
    return `${line.catalogItemId}:${line.quantity}:${unit}`;
  });
  return `v2|${cart.version}|USD|${lines.join("|")}|${priced ? subtotal.toString() : "unpriced"}`;
}

/** The deterministic SHA-256 stamp for the cart as Commerce holds it now. */
export async function reviewedCartFingerprint(
  cart: ServerCart,
  snapshots: readonly GuestCartCatalogSnapshot[],
): Promise<string> {
  const canonical = canonicalReview(cart, snapshots);
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)),
  );
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) hex += bytes[i]!.toString(16).padStart(2, "0");
  return `review:${hex}:${cart.lines.length}`;
}

/** The stamp the checkout form submitted, or null when the form or the stamp is missing or malformed. */
export function readReviewedToken(form: FormData | null): string | null {
  if (form === null) return null;
  const value = form.get(REVIEWED_CART_FIELD);
  return typeof value === "string" && TOKEN_SHAPE.test(value.trim()) ? value.trim() : null;
}

/** A submission whose stamp is absent or differs from the current cart never places an order. */
export function reviewedCartStale(submitted: string | null, current: string): boolean {
  return submitted === null || submitted !== current;
}
