import { GUEST_CART_MAX_LINES, GUEST_CART_MAX_QUANTITY } from "../guest-cart/intent.js";
import { formatUsdMinor } from "../store-shell/price.js";

/**
 * Order it again: a found order's lines beside what Commerce's catalog says about each one today, so a returning
 * buyer sees what changed in price or stock before one button adds every line that can still be bought. The
 * paid prices come from the order and today's from the catalog; the cart and checkout still price the new order.
 * Pure and browser-safe.
 */

/** A line of the earlier order; `OrderReorderLine` from the order lookup fits it. */
export type ReorderSourceLine = Readonly<{
  catalogItemId: string;
  name: string;
  options: string | null;
  quantity: number;
  /** USD minor units paid for one; null when unknown. */
  paidUnitMinor: string | null;
}>;

/** Today's catalog facts for one line; a cart catalog snapshot fits it. */
export type ReorderSnapshot =
  | Readonly<{ id: string; found: false }>
  | Readonly<{
      id: string;
      found: true;
      price: Readonly<{ listable: boolean; unitMinor?: string | null | undefined }>;
      availability: Readonly<{ status: string; sellable: boolean; listable: boolean }>;
    }>;

export type ReorderLineView = Readonly<{
  id: string;
  name: string;
  options: string | null;
  /** How many the button puts in the cart: the ordered quantity, held to what one cart line takes. */
  quantity: number;
  /** Said when the order held more than one cart line takes; null otherwise. */
  quantityNote: string | null;
  paidText: string | null;
  currentText: string | null;
  priceChange: "up" | "down" | "same" | "unknown";
  /** "Now $14.00, up $2.00 each" or "Now $10.00, down $2.00 each"; null when the price did not change or is unknown. */
  priceNote: string | null;
  /** "Out of stock", "No longer sold", "Available on backorder" or "Low stock"; null when it is simply in stock. */
  stockNote: string | null;
  addable: boolean;
}>;

export type ReorderView = Readonly<{
  lines: readonly ReorderLineView[];
  /** How many units the button adds across every line that can be bought. */
  addableUnits: number;
  skippedLines: number;
  /** Today's price of what the button adds; null when a line's price is unknown. */
  estimateText: string | null;
  canReorder: boolean;
  buttonLabel: string;
  /** Why the button is off, or what it leaves out; null when the whole order goes in. */
  note: string | null;
}>;

export const REORDER_TEXT = Object.freeze({
  UNCHECKED: "Today's prices and stock could not be checked, so this order cannot be added to your cart right now.",
  NOTHING: "None of these items can be bought right now.",
  TOO_MANY: `A cart holds up to ${GUEST_CART_MAX_LINES} different items, so this order cannot be added in one go.`,
});

const MINOR = /^(?:0|[1-9][0-9]{0,14})$/u;
const STOCK_NOTES: Readonly<Record<string, string>> = Object.freeze({
  "out-of-stock": "Out of stock",
  "available-on-backorder": "Available on backorder",
  "low-stock": "Low stock",
  "availability-unavailable": "Availability unavailable",
});

function minor(value: string | null | undefined): bigint | null {
  return typeof value === "string" && MINOR.test(value) ? BigInt(value) : null;
}

function lineView(line: ReorderSourceLine, snapshot: ReorderSnapshot | undefined, checked: boolean): ReorderLineView {
  const paid = minor(line.paidUnitMinor);
  const sold = snapshot?.found === true && (snapshot.price.listable || snapshot.availability.listable);
  const current = snapshot?.found === true && sold ? minor(snapshot.price.unitMinor) : null;
  const addable = snapshot?.found === true && sold && snapshot.availability.sellable;
  const difference = paid !== null && current !== null ? current - paid : null;
  const priceChange = difference === null ? "unknown" : difference > 0n ? "up" : difference < 0n ? "down" : "same";
  return {
    id: line.catalogItemId,
    name: line.name,
    options: line.options,
    quantity: Math.min(line.quantity, GUEST_CART_MAX_QUANTITY),
    quantityNote: line.quantity > GUEST_CART_MAX_QUANTITY
      ? `You ordered ${line.quantity}; a cart takes up to ${GUEST_CART_MAX_QUANTITY} of one item.`
      : null,
    paidText: paid === null ? null : formatUsdMinor(paid.toString()),
    currentText: current === null ? null : formatUsdMinor(current.toString()),
    priceChange,
    priceNote: current === null || difference === null || difference === 0n
      ? null
      : `Now ${formatUsdMinor(current.toString())}, ${difference > 0n ? "up" : "down"} ${formatUsdMinor((difference > 0n ? difference : -difference).toString())} each`,
    stockNote: !checked
      ? null
      : snapshot?.found === true && sold
        ? STOCK_NOTES[snapshot.availability.status] ?? (addable ? null : "Unavailable")
        : "No longer sold",
    addable,
  };
}

function withoutRepeats(lines: readonly ReorderSourceLine[]): readonly ReorderSourceLine[] {
  const byId = new Map<string, ReorderSourceLine>();
  for (const line of lines) {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) continue;
    const earlier = byId.get(line.catalogItemId);
    byId.set(line.catalogItemId, earlier ? { ...earlier, quantity: earlier.quantity + line.quantity } : line);
  }
  return [...byId.values()];
}

/**
 * The preview of an earlier order against today's catalog. `snapshots` is null when the catalog could not be
 * read: the lines still show, and the button stays off instead of adding items nobody could check.
 */
export function reorderView(
  source: readonly ReorderSourceLine[],
  snapshots: readonly ReorderSnapshot[] | null,
): ReorderView {
  const byId = new Map((snapshots ?? []).map((snapshot) => [snapshot.id, snapshot]));
  const lines = withoutRepeats(source).map((line) => lineView(line, byId.get(line.catalogItemId), snapshots !== null));
  const addable = lines.filter((line) => line.addable);
  const addableUnits = addable.reduce((sum, line) => sum + line.quantity, 0);
  const skippedLines = lines.length - addable.length;
  let estimate: bigint | null = 0n;
  for (const line of addable) {
    const snapshot = byId.get(line.id);
    const unit = snapshot?.found === true ? minor(snapshot.price.unitMinor) : null;
    estimate = estimate === null || unit === null ? null : estimate + unit * BigInt(line.quantity);
  }
  const tooMany = addable.length > GUEST_CART_MAX_LINES;
  const canReorder = snapshots !== null && addable.length > 0 && !tooMany;
  return {
    lines,
    addableUnits,
    skippedLines,
    estimateText: canReorder && estimate !== null ? formatUsdMinor(estimate.toString()) : null,
    canReorder,
    buttonLabel: !canReorder
      ? "Add order to cart"
      : skippedLines > 0
        ? `Add ${addable.length} available ${addable.length === 1 ? "item" : "items"} to cart`
        : `Add all ${addable.length} ${addable.length === 1 ? "item" : "items"} to cart`,
    note: snapshots === null
      ? REORDER_TEXT.UNCHECKED
      : addable.length === 0
        ? REORDER_TEXT.NOTHING
        : tooMany
          ? REORDER_TEXT.TOO_MANY
          : skippedLines > 0
            ? `${skippedLines} ${skippedLines === 1 ? "item is" : "items are"} left out because ${skippedLines === 1 ? "it" : "they"} cannot be bought right now.`
            : null,
  };
}

/** The lines the button adds: every line Commerce's catalog says can be bought today, with its quantity. */
export function reorderAddableLines(
  source: readonly ReorderSourceLine[],
  snapshots: readonly ReorderSnapshot[] | null,
): readonly Readonly<{ catalogItemId: string; quantity: number }>[] {
  const view = reorderView(source, snapshots);
  if (!view.canReorder) return [];
  return view.lines.filter((line) => line.addable).map((line) => ({ catalogItemId: line.id, quantity: line.quantity }));
}

/**
 * The cart once it holds the order. Each ordered item ends at no less than its ordered quantity: an item the
 * cart lacks is added, one it holds fewer of is raised, and one it already holds as many of is left alone. So
 * pressing the button twice, or sending the form again, changes nothing the second time. Other items in the
 * cart stay. Null when the cart would hold more different items than it takes.
 */
export function reorderCartLines(
  current: readonly Readonly<{ catalogItemId: string; quantity: number }>[],
  added: readonly Readonly<{ catalogItemId: string; quantity: number }>[],
): readonly Readonly<{ catalogItemId: string; quantity: number }>[] | null {
  const quantities = new Map(current.map((line) => [line.catalogItemId, line.quantity]));
  for (const line of added) {
    const wanted = Math.min(GUEST_CART_MAX_QUANTITY, line.quantity);
    quantities.set(line.catalogItemId, Math.max(quantities.get(line.catalogItemId) ?? 0, wanted));
  }
  if (quantities.size > GUEST_CART_MAX_LINES) return null;
  return [...quantities].map(([catalogItemId, quantity]) => ({ catalogItemId, quantity }));
}
