import { describe, expect, it } from "vitest";

import {
  REORDER_TEXT,
  reorderAddableLines,
  reorderCartLines,
  reorderView,
  type ReorderSnapshot,
  type ReorderSourceLine,
} from "../../src/features/bulk-wedge/index.js";
import { orderLookupReorderLines, orderLookupView } from "../../src/features/order-lookup/index.js";

function line(catalogItemId: string, name: string, quantity: number, paidUnitMinor: string | null): ReorderSourceLine {
  return { catalogItemId, name, options: null, quantity, paidUnitMinor };
}

function snapshot(id: string, unitMinor: string | undefined, status: string, sellable: boolean): ReorderSnapshot {
  return {
    id,
    found: true,
    price: { listable: true, ...(unitMinor === undefined ? {} : { unitMinor }) },
    availability: { status, sellable, listable: true },
  };
}

/** Order #1004: what the buyer paid for each item then. */
const ORDER = [
  line("tee", "Trail Tee", 2, "1500"),
  line("cap", "Canvas Cap", 1, "2000"),
  line("hoodie", "Pullover Hoodie", 3, "6000"),
  line("beanie", "Ribbed Beanie", 1, "1800"),
  line("sticker", "Sticker Pack", 5, "300"),
];

/** What Commerce's catalog says today: the cap went up, the hoodie down and low, the beanie sold out, the stickers left. */
const TODAY: readonly ReorderSnapshot[] = [
  snapshot("tee", "1500", "in-stock", true),
  snapshot("cap", "2400", "in-stock", true),
  snapshot("hoodie", "5500", "low-stock", true),
  snapshot("beanie", "1800", "out-of-stock", false),
  { id: "sticker", found: false },
];

describe("order it again preview", () => {
  it("flags each line's price and stock change against today's catalog", () => {
    const view = reorderView(ORDER, TODAY);
    expect(view.lines).toEqual([
      { id: "tee", name: "Trail Tee", options: null, quantity: 2, quantityNote: null, paidText: "$15.00", currentText: "$15.00", priceChange: "same", priceNote: null, stockNote: null, addable: true },
      { id: "cap", name: "Canvas Cap", options: null, quantity: 1, quantityNote: null, paidText: "$20.00", currentText: "$24.00", priceChange: "up", priceNote: "Now $24.00, up $4.00 each", stockNote: null, addable: true },
      { id: "hoodie", name: "Pullover Hoodie", options: null, quantity: 3, quantityNote: null, paidText: "$60.00", currentText: "$55.00", priceChange: "down", priceNote: "Now $55.00, down $5.00 each", stockNote: "Low stock", addable: true },
      { id: "beanie", name: "Ribbed Beanie", options: null, quantity: 1, quantityNote: null, paidText: "$18.00", currentText: "$18.00", priceChange: "same", priceNote: null, stockNote: "Out of stock", addable: false },
      { id: "sticker", name: "Sticker Pack", options: null, quantity: 5, quantityNote: null, paidText: "$3.00", currentText: null, priceChange: "unknown", priceNote: null, stockNote: "No longer sold", addable: false },
    ]);
  });

  it("adds only what can be bought today and says what it leaves out", () => {
    const view = reorderView(ORDER, TODAY);
    // 2 x $15.00 + 1 x $24.00 + 3 x $55.00 = $219.00 at today's prices.
    expect(view).toMatchObject({
      addableUnits: 6,
      skippedLines: 2,
      estimateText: "$219.00",
      canReorder: true,
      buttonLabel: "Add 3 available items to cart",
      note: "2 items are left out because they cannot be bought right now.",
    });
    expect(reorderAddableLines(ORDER, TODAY)).toEqual([
      { catalogItemId: "tee", quantity: 2 },
      { catalogItemId: "cap", quantity: 1 },
      { catalogItemId: "hoodie", quantity: 3 },
    ]);
  });

  it("adds the whole order when every line can still be bought", () => {
    expect(reorderView(ORDER.slice(0, 2), TODAY)).toMatchObject({ addableUnits: 3, skippedLines: 0, estimateText: "$54.00", canReorder: true, buttonLabel: "Add all 2 items to cart", note: null });
    expect(reorderView(ORDER.slice(0, 1), TODAY)).toMatchObject({ buttonLabel: "Add all 1 item to cart", note: null });
    expect(reorderView(ORDER.slice(0, 4), TODAY).note).toBe("1 item is left out because it cannot be bought right now.");
  });

  it("keeps the button off when today's catalog could not be read, or nothing can be bought", () => {
    const unchecked = reorderView(ORDER, null);
    expect(unchecked).toMatchObject({ canReorder: false, addableUnits: 0, estimateText: null, buttonLabel: "Add order to cart", note: REORDER_TEXT.UNCHECKED });
    expect(unchecked.lines.map((entry) => [entry.addable, entry.stockNote, entry.priceChange])).toEqual(ORDER.map(() => [false, null, "unknown"]));
    expect(reorderAddableLines(ORDER, null)).toEqual([]);

    const gone = reorderView(ORDER.slice(3), TODAY);
    expect(gone).toMatchObject({ canReorder: false, estimateText: null, note: REORDER_TEXT.NOTHING });
    expect(reorderAddableLines(ORDER.slice(3), TODAY)).toEqual([]);
    // A line today's catalog did not answer for is treated as gone, not guessed at.
    expect(reorderView([line("unknown", "Mystery", 1, "500")], TODAY).lines[0]).toMatchObject({ addable: false, stockNote: "No longer sold" });
  });

  it("still adds a backorder line, holds a quantity to the cart's limit, and merges a repeated item", () => {
    const view = reorderView(
      [line("tee", "Trail Tee", 150, "1500"), line("cap", "Canvas Cap", 2, "2400"), line("cap", "Canvas Cap", 3, "2400")],
      [snapshot("tee", "1500", "available-on-backorder", true), snapshot("cap", "2400", "in-stock", true)],
    );
    expect(view.lines.map((entry) => [entry.id, entry.quantity, entry.stockNote, entry.addable])).toEqual([
      ["tee", 99, "Available on backorder", true],
      ["cap", 5, null, true],
    ]);
    expect(view.lines.map((entry) => entry.quantityNote)).toEqual(["You ordered 150; a cart takes up to 99 of one item.", null]);
    // 99 x $15.00 + 5 x $24.00 = $1,605.00.
    expect(view.estimateText).toBe("$1605.00");
  });

  it("shows no price change or estimate when a price is unknown, and skips a line with a broken quantity", () => {
    const view = reorderView(
      [line("tee", "Trail Tee", 1, null), line("cap", "Canvas Cap", 1, "2000"), line("bad", "Broken", 1.5, "100")],
      [snapshot("tee", "1500", "in-stock", true), snapshot("cap", undefined, "in-stock", true), snapshot("bad", "100", "in-stock", true)],
    );
    expect(view.lines.map((entry) => [entry.id, entry.paidText, entry.currentText, entry.priceChange, entry.priceNote])).toEqual([
      ["tee", null, "$15.00", "unknown", null],
      ["cap", "$20.00", null, "unknown", null],
    ]);
    expect(view).toMatchObject({ canReorder: true, estimateText: null, addableUnits: 2 });
  });

  it("refuses an order with more different items than a cart takes", () => {
    const many = Array.from({ length: 41 }, (_, index) => line(`item-${index}`, `Item ${index}`, 1, "100"));
    const view = reorderView(many, many.map((entry) => snapshot(entry.catalogItemId, "100", "in-stock", true)));
    expect(view).toMatchObject({ canReorder: false, note: REORDER_TEXT.TOO_MANY });
    expect(reorderAddableLines(many, many.map((entry) => snapshot(entry.catalogItemId, "100", "in-stock", true)))).toEqual([]);
  });
});

describe("order it again cart lines", () => {
  it("brings each ordered item up to its ordered quantity and leaves the rest of the cart alone", () => {
    expect(reorderCartLines(
      [{ catalogItemId: "tee", quantity: 1 }, { catalogItemId: "mug", quantity: 4 }, { catalogItemId: "hoodie", quantity: 7 }],
      [{ catalogItemId: "tee", quantity: 2 }, { catalogItemId: "cap", quantity: 1 }, { catalogItemId: "hoodie", quantity: 3 }],
    )).toEqual([
      { catalogItemId: "tee", quantity: 2 },
      { catalogItemId: "mug", quantity: 4 },
      { catalogItemId: "hoodie", quantity: 7 },
      { catalogItemId: "cap", quantity: 1 },
    ]);
    expect(reorderCartLines([], [{ catalogItemId: "cap", quantity: 150 }])).toEqual([{ catalogItemId: "cap", quantity: 99 }]);
  });

  it("changes nothing when the same order is sent a second time", () => {
    const order = [{ catalogItemId: "tee", quantity: 2 }, { catalogItemId: "cap", quantity: 1 }];
    const once = reorderCartLines([{ catalogItemId: "mug", quantity: 1 }], order);
    expect(once).toEqual([{ catalogItemId: "mug", quantity: 1 }, { catalogItemId: "tee", quantity: 2 }, { catalogItemId: "cap", quantity: 1 }]);
    expect(reorderCartLines(once ?? [], order)).toEqual(once);
  });

  it("refuses when the cart would hold more different items than it takes", () => {
    const full = Array.from({ length: 40 }, (_, index) => ({ catalogItemId: `item-${index}`, quantity: 1 }));
    expect(reorderCartLines(full, [{ catalogItemId: "item-0", quantity: 1 }])).toHaveLength(40);
    expect(reorderCartLines(full, [{ catalogItemId: "one-more", quantity: 1 }])).toBeNull();
  });
});

/** Commerce's order lookup answer, as tests/unit/order-lookup.test.ts builds it. */
const COMMERCE_ORDER = {
  orderId: "order:ord_1004",
  number: 1004,
  status: "completed",
  paidAt: "2026-11-20T15:30:00.000Z",
  total: { currency: "USD", minor: "3700" },
  lines: [
    { catalogItemId: "item-tee-m", quantity: 2, name: "Trail Tee", unitPrice: { currency: "USD", minor: "1500" } },
    { catalogItemId: "item-gift", quantity: 1, name: "Gift", unitPrice: { currency: "EUR", minor: "900" } },
  ],
  choices: [
    { catalogItemId: "item-tee-m", productId: "tee", selections: [{ optionId: "o1", optionLabel: "Size", valueId: "v1", valueLabel: "M" }] },
  ],
  pricing: {},
};

describe("order lookup lines for ordering again", () => {
  it("keeps each line's Commerce item, quantity and paid unit price beside the order view, not on it", () => {
    const view = orderLookupView(COMMERCE_ORDER);
    expect(view).not.toBeNull();
    if (!view) return;
    expect(orderLookupReorderLines(view)).toEqual([
      { catalogItemId: "item-tee-m", name: "Trail Tee", options: "Size: M", quantity: 2, paidUnitMinor: "1500" },
      // A price that is not in USD is never compared with today's USD price.
      { catalogItemId: "item-gift", name: "Gift", options: null, quantity: 1, paidUnitMinor: null },
    ]);
    expect(Object.keys(view).sort()).toEqual(["address", "carrier", "lines", "number", "paidOn", "recipient", "status", "totals", "tracking"]);
    expect(Object.keys(view.lines[0] ?? {}).sort()).toEqual(["amount", "id", "options", "text"]);
  });

  it("has no lines for an order view made somewhere else", () => {
    const view = orderLookupView(COMMERCE_ORDER);
    expect(view && orderLookupReorderLines({ ...view })).toEqual([]);
  });
});
