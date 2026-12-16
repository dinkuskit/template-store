import { describe, expect, it } from "vitest";

import {
  parseMeasureLabel,
  volumeLadderView,
  wholesaleQuoteView,
  type VolumeLadderMember,
} from "../../src/features/bulk-wedge/index.js";

function member(id: string, size: string, unitMinor: string, priceText: string, sellable = true): VolumeLadderMember {
  return { id, selections: [["Weight", size]], unitMinor, priceText, availability: { sellable } };
}

/**
 * A bulk isolate in five pack sizes. The expected per-gram prices and savings are worked by hand:
 * $40/5g = $8.00, $150/25g = $6.00, $450/100g = $4.50, $1,500/500g = $3.00, $2,000/1,000g = $2.00;
 * against $8.00 that is 25%, 43.75%, 62.5% and 75% off, shown rounded down.
 */
const ISOLATE = [
  member("iso-1kg", "1kg", "200000", "$2,000.00"),
  member("iso-5g", "5g", "4000", "$40.00"),
  member("iso-100g", "100g", "45000", "$450.00"),
  member("iso-25g", "25g", "15000", "$150.00"),
  member("iso-500g", "500 g", "150000", "$1,500.00"),
];

describe("volume pricing ladder", () => {
  it("lists every pack size smallest first with its Commerce price, per-gram price and saving", () => {
    const view = volumeLadderView(ISOLATE, "iso-25g");
    expect(view?.optionLabel).toBe("Weight");
    expect(view?.tiers.map((tier) => [tier.id, tier.label, tier.priceText, tier.perUnitText, tier.savingsPercent, tier.savingsText])).toEqual([
      ["iso-5g", "5g", "$40.00", "$8.00/g", 0, null],
      ["iso-25g", "25g", "$150.00", "$6.00/g", 25, "Save 25%"],
      ["iso-100g", "100g", "$450.00", "$4.50/g", 43, "Save 43%"],
      ["iso-500g", "500 g", "$1,500.00", "$3.00/g", 62, "Save 62%"],
      ["iso-1kg", "1kg", "$2,000.00", "$2.00/g", 75, "Save 75%"],
    ]);
  });

  it("keeps the option value as Commerce sent it, so a size finds its option button", () => {
    const view = volumeLadderView([member("a", " 5g ", "4000", "$40.00"), member("b", "25g", "15000", "$150.00")], null);
    expect(view?.tiers.map((tier) => [tier.label, tier.value])).toEqual([["5g", " 5g "], ["25g", "25g"]]);
  });

  it("highlights the selected size and flags the buyable size that saves the most", () => {
    const view = volumeLadderView(ISOLATE, "iso-25g");
    expect(view?.tiers.filter((tier) => tier.active).map((tier) => tier.id)).toEqual(["iso-25g"]);
    expect(view?.tiers.filter((tier) => tier.bestValue).map((tier) => tier.id)).toEqual(["iso-1kg"]);

    const kiloSoldOut = volumeLadderView(ISOLATE.map((entry) => (entry.id === "iso-1kg"
      ? { ...entry, availability: { sellable: false } }
      : entry)), null);
    expect(kiloSoldOut?.tiers.find((tier) => tier.id === "iso-1kg")).toMatchObject({ sellable: false, bestValue: false, savingsText: "Save 75%" });
    expect(kiloSoldOut?.tiers.filter((tier) => tier.bestValue).map((tier) => tier.id)).toEqual(["iso-500g"]);
    expect(kiloSoldOut?.tiers.some((tier) => tier.active)).toBe(false);
  });

  it("picks best value by the exact per-unit price, not the rounded saving", () => {
    // 80 g at $29.70 is 37.125 cents a gram (62.875% off); 100 g at $37.90 is 37.9 cents (62.1% off). Both show 62%.
    const view = volumeLadderView([member("a", "10g", "1000", "$10.00"), member("b", "80g", "2970", "$29.70"), member("c", "100g", "3790", "$37.90")], null);
    expect(view?.tiers.map((tier) => [tier.id, tier.savingsPercent, tier.bestValue])).toEqual([["a", 0, false], ["b", 62, true], ["c", 62, false]]);
  });

  it("shows no saving, and no best value, for a size that costs the same or more per unit", () => {
    const view = volumeLadderView([member("a", "10g", "1000", "$10.00"), member("b", "20g", "2000", "$20.00"), member("c", "30g", "3300", "$33.00")], "a");
    expect(view?.tiers.map((tier) => tier.savingsText)).toEqual([null, null, null]);
    expect(view?.tiers.some((tier) => tier.bestValue)).toBe(false);
  });

  it("keeps fractions of a cent per unit and rounds to the nearest hundredth of a cent", () => {
    // $35.00 for 1,000 g is 3.5 cents a gram; $10.00 for 7 g is $1.428571..., shown as $1.4286.
    const view = volumeLadderView([member("a", "7g", "1000", "$10.00"), member("b", "1kg", "3500", "$35.00")], null);
    expect(view?.tiers.map((tier) => tier.perUnitText)).toEqual(["$1.4286/g", "$0.035/g"]);
  });

  it("compares ounces with pounds, millilitres with litres, and packs by the piece", () => {
    // 8 oz at $12.00 is $1.50 an ounce; 1 lb (16 oz) at $20.00 is $1.25 an ounce, 16.67% less.
    expect(volumeLadderView([member("a", "8 oz", "1200", "$12.00"), member("b", "1 lb", "2000", "$20.00")], null)?.tiers
      .map((tier) => [tier.perUnitText, tier.savingsPercent])).toEqual([["$1.50/oz", 0], ["$1.25/oz", 16]]);
    expect(volumeLadderView([member("a", "500ml", "1000", "$10.00"), member("b", "1 L", "1500", "$15.00")], null)?.tiers
      .map((tier) => tier.perUnitText)).toEqual(["$0.02/ml", "$0.015/ml"]);
    expect(volumeLadderView([member("a", "1 pack", "300", "$3.00"), member("b", "10-pack", "2500", "$25.00")], null)?.tiers
      .map((tier) => [tier.perUnitText, tier.savingsText])).toEqual([["$3.00 each", null], ["$2.50 each", "Save 16%"]]);
  });

  it("draws nothing unless the variants are one priced list of sizes in one unit family", () => {
    const fiveGrams = member("a", "5g", "4000", "$40.00");
    const refused: readonly (readonly VolumeLadderMember[])[] = [
      [],
      [fiveGrams],
      // Sizes that are not measures, like a tee's.
      [member("s", "Small", "2400", "$24.00"), member("m", "Medium", "2400", "$24.00")],
      // Grams beside ounces.
      [fiveGrams, member("b", "1 oz", "20000", "$200.00")],
      // The same size written twice.
      [member("a", "1kg", "200000", "$2,000.00"), member("b", "1000 g", "190000", "$1,900.00")],
      // A size with no usable price.
      [fiveGrams, member("b", "25g", "0", "$0.00")],
      [fiveGrams, member("b", "25g", "15.00", "$15.00")],
      // A second option beside the weight.
      [
        { ...fiveGrams, selections: [["Weight", "5g"], ["Strain", "Sour"]] },
        { ...member("b", "25g", "15000", "$150.00"), selections: [["Weight", "25g"], ["Strain", "Sour"]] },
      ],
      // Two different options.
      [fiveGrams, { ...member("b", "25g", "15000", "$150.00"), selections: [["Size", "25g"]] }],
      // More sizes than the ladder lists.
      Array.from({ length: 13 }, (_, index) => member(`m-${index}`, `${index + 1}g`, String((index + 1) * 100), "$1.00")),
    ];
    for (const members of refused) expect(volumeLadderView(members, null)).toBeNull();
  });

  it("reads sizes as written and refuses what is not one size", () => {
    expect(parseMeasureLabel("25g")).toEqual({ family: "g", milli: 25_000n });
    expect(parseMeasureLabel(" 3.5 G ")).toEqual({ family: "g", milli: 3_500n });
    expect(parseMeasureLabel("250mg")).toEqual({ family: "g", milli: 250n });
    expect(parseMeasureLabel("1 kg")).toEqual({ family: "g", milli: 1_000_000n });
    expect(parseMeasureLabel("2 lbs")).toEqual({ family: "oz", milli: 32_000n });
    expect(parseMeasureLabel("1 Liter")).toEqual({ family: "ml", milli: 1_000_000n });
    expect(parseMeasureLabel("10-pack")).toEqual({ family: "ct", milli: 10_000n });
    for (const label of ["", "Large", "g", "0g", "0.5 mg", "5 g / 10 g", "1,000 g", "5 grapes", "-5g", "5e3g"]) {
      expect(parseMeasureLabel(label), label).toBeNull();
    }
  });

  it("offers a wholesale quote past the largest size only when the store set a link", () => {
    const view = volumeLadderView(ISOLATE, null);
    expect(wholesaleQuoteView(view, "/wholesale")).toEqual({
      href: "/wholesale",
      label: "Request a wholesale quote",
      note: "Need more than 1kg?",
    });
    expect(wholesaleQuoteView(view, null)).toBeNull();
    expect(wholesaleQuoteView(null, "/wholesale")).toBeNull();
  });
});
