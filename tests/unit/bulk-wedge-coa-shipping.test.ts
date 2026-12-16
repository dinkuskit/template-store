import { describe, expect, it } from "vitest";

import {
  coaBadgeView,
  coaEntryIndexFor,
  freeShippingProgressView,
  isPdfLink,
  readBulkWedgeConfig,
  readCoaRecords,
  safeStoreLink,
} from "../../src/features/bulk-wedge/index.js";

/** A product's details as EmDash stores them: the merchant's own Specification tables among other sections. */
const DETAILS = [
  { _type: "collapsible_section", _key: "a", heading: "Certificate of analysis", content: [] },
  { _type: "spec_table", _key: "b", heading: "Specifications", rows: [{ label: "Lot", value: "NOT-A-COA" }] },
  {
    _type: "spec_table",
    _key: "c",
    heading: "Certificate of analysis",
    rows: [
      { label: "Lot #", value: " SMC-2611-A " },
      { label: "Tested", value: "2026-11-02" },
      { label: "Purity", value: "99.2%" },
      { label: "Lab", value: "Ridge Analytical" },
      { label: "Report", value: "https://lab.example.test/coa/SMC-2611-A.pdf" },
      { label: "Lot", value: "A-LATER-ROW-IS-IGNORED" },
    ],
  },
  {
    _type: "spec_table",
    _key: "d",
    heading: "COA: 25g",
    rows: [
      { label: "Batch", value: "SMC-2611-B" },
      { label: "SKU", value: "ISO-25G" },
      { label: "Test date", value: "early November" },
      { label: "Report", value: "javascript:alert(1)" },
      { label: "Potency:", value: "" },
    ],
  },
  { _type: "spec_table", _key: "e", heading: "COA", rows: [{ label: "Purity", value: "98%" }] },
  { _type: "spec_table", _key: "f", heading: "Coating", rows: [{ label: "Lot", value: "NOT-A-COA-EITHER" }] },
];

const VARIANTS = [{ id: "v-5g", sku: "ISO-5G" }, { id: "v-25g", sku: "iso-25g" }, { id: "v-100g" }];

describe("certificate of analysis badge", () => {
  it("reads each tested lot from the product's Certificate of analysis tables and nothing else", () => {
    expect(readCoaRecords(DETAILS)).toEqual([
      {
        lot: "SMC-2611-A",
        tested: { text: "November 2, 2026", iso: "2026-11-02" },
        purity: { label: "Purity", value: "99.2%" },
        lab: "Ridge Analytical",
        report: { href: "https://lab.example.test/coa/SMC-2611-A.pdf", pdf: true },
        sku: null,
      },
      {
        lot: "SMC-2611-B",
        tested: { text: "early November", iso: null },
        purity: null,
        lab: null,
        report: null,
        sku: "ISO-25G",
      },
    ]);
  });

  it("shows nothing for details that hold no lot", () => {
    for (const details of [undefined, null, "Certificate of analysis", {}, [], [null, "x", 3], DETAILS.slice(0, 2), DETAILS.slice(4)]) {
      expect(readCoaRecords(details)).toEqual([]);
      expect(coaBadgeView({ records: readCoaRecords(details), productSku: "ISO" })).toBeNull();
    }
  });

  it("keeps a date that is not a real calendar day as the merchant wrote it", () => {
    const [record] = readCoaRecords([{ _type: "spec_table", heading: "Lab results", rows: [{ label: "Batch number", value: "L-9" }, { label: "Date tested", value: "2026-02-30" }] }]);
    expect(record?.tested).toEqual({ text: "2026-02-30", iso: null });
  });

  it("matches the lot to the selected variant's SKU and shows the general lot for a variant without its own", () => {
    const records = readCoaRecords(DETAILS);
    const forSku = coaBadgeView({ records, productSku: "ISO", variants: VARIANTS, selectedVariantId: "v-25g" });
    // v-100g has no SKU from Commerce, so it cannot be told apart from the variant lot B belongs to: no lot shows.
    expect(forSku?.entries.map((entry) => [entry.record.lot, entry.memberIds, entry.general, entry.active])).toEqual([
      ["SMC-2611-A", ["v-5g"], true, false],
      ["SMC-2611-B", ["v-25g"], false, true],
    ]);
    const active = (selectedVariantId: string | null) =>
      coaBadgeView({ records, productSku: "ISO", variants: VARIANTS, selectedVariantId })?.entries.map((entry) => entry.active);
    expect(active("v-5g")).toEqual([true, false]);
    expect(active("v-100g")).toEqual([false, false]);
    expect(active(null)).toEqual([false, false]);
  });

  it("never shows the first variant's lot for another size, though the product shares that variant's SKU", () => {
    const records = readCoaRecords([
      { _type: "spec_table", heading: "COA", rows: [{ label: "Lot", value: "LOT-5G" }, { label: "SKU", value: "KUSH" }] },
      { _type: "spec_table", heading: "COA", rows: [{ label: "Lot", value: "LOT-25G" }, { label: "SKU", value: "KUSH-25" }] },
    ]);
    const variants = [{ id: "v-5g", sku: "KUSH" }, { id: "v-25g", sku: "KUSH-25" }, { id: "v-100g", sku: "KUSH-100" }];
    const active = (selectedVariantId: string) =>
      coaBadgeView({ records, productSku: "KUSH", variants, selectedVariantId })?.entries.map((entry) => entry.active);
    expect(active("v-5g")).toEqual([true, false]);
    expect(active("v-25g")).toEqual([false, true]);
    expect(active("v-100g")).toEqual([false, false]);
  });

  it("shows a general lot for every variant only while no lot is written for a SKU", () => {
    const withoutSkus = [{ id: "v-5g" }, { id: "v-25g" }];
    const general = readCoaRecords(DETAILS).slice(0, 1);
    expect(coaBadgeView({ records: general, productSku: "ISO", variants: withoutSkus, selectedVariantId: "v-25g" })?.entries
      .map((entry) => [entry.memberIds, entry.active])).toEqual([[["v-5g", "v-25g"], true]]);
    // With a lot written for a SKU and no variant SKUs from Commerce, no selection can be matched to a lot.
    expect(coaBadgeView({ records: readCoaRecords(DETAILS), productSku: "ISO", variants: withoutSkus, selectedVariantId: "v-5g" })?.entries
      .map((entry) => [entry.memberIds, entry.active])).toEqual([[[], false], [[], false]]);
  });

  it("covers a product without variants with its general lot, or the lot written for its own SKU", () => {
    const records = readCoaRecords(DETAILS);
    expect(coaBadgeView({ records, productSku: "ISO" })?.entries.map((entry) => entry.active)).toEqual([true, false]);
    expect(coaBadgeView({ records: records.slice(1), productSku: "iso-25G" })?.entries.map((entry) => [entry.general, entry.active])).toEqual([[true, true]]);
    expect(coaBadgeView({ records: records.slice(1), productSku: "ISO" })?.entries.map((entry) => entry.active)).toEqual([false]);
  });

  it("gives the browser the same rule for the next selection", () => {
    const entries = [{ memberIds: ["v-5g"] }, { memberIds: ["v-25g"] }];
    expect(coaEntryIndexFor(entries, "v-25g")).toBe(1);
    expect(coaEntryIndexFor(entries, "v-5g")).toBe(0);
    expect(coaEntryIndexFor(entries, "v-100g")).toBe(-1);
    expect(coaEntryIndexFor(entries, null)).toBe(-1);
  });
});

describe("merchant links", () => {
  it("keeps a same-store path, an https address, and a mailto address only where asked for", () => {
    expect(safeStoreLink(" /media/coa/lot-7.pdf ")).toBe("/media/coa/lot-7.pdf");
    expect(safeStoreLink("https://lab.example.test/coa/7.pdf?download=1")).toBe("https://lab.example.test/coa/7.pdf?download=1");
    expect(safeStoreLink("mailto:sales@store.example.test?subject=Wholesale", { mailto: true })).toBe("mailto:sales@store.example.test?subject=Wholesale");
    expect(safeStoreLink("mailto:sales@store.example.test")).toBeNull();
  });

  it("drops everything else", () => {
    for (const value of [
      undefined, null, 7, "", "   ", "javascript:alert(1)", "JAVASCRIPT:alert(1)", "data:text/html,<p>x</p>", "http://lab.example.test/coa.pdf",
      "//evil.example.test/coa.pdf", "/\\evil.example.test", "https://user:secret@lab.example.test/coa.pdf", "/coa file.pdf",
      "/coa\n.pdf", "lab.example.test/coa.pdf", "ftp://lab.example.test/coa.pdf", "/coa\"onclick=\"x", `/${"a".repeat(2048)}`,
    ]) {
      expect(safeStoreLink(value, { mailto: true }), String(value)).toBeNull();
    }
  });

  it("says when a link is a PDF", () => {
    expect(isPdfLink("/media/COA.PDF?download=1")).toBe(true);
    expect(isPdfLink("https://lab.example.test/coa/7.pdf")).toBe(true);
    expect(isPdfLink("https://lab.example.test/report/7")).toBe(false);
    expect(isPdfLink("/pdf/viewer")).toBe(false);
  });
});

describe("free-shipping progress", () => {
  const DETAIL = "Orders of $75.00 or more ship free. Checkout confirms shipping.";

  it("says exactly how far the subtotal is from the store's amount", () => {
    expect(freeShippingProgressView({ subtotalMinor: "6250", thresholdMinor: "7500" })).toEqual({
      state: "progress",
      percent: 83,
      remainingMinor: "1250",
      thresholdText: "$75.00",
      message: "$12.50 away from Free Shipping",
      detail: DETAIL,
    });
    expect(freeShippingProgressView({ subtotalMinor: "0", thresholdMinor: "7500" })).toMatchObject({ state: "progress", percent: 0, message: "$75.00 away from Free Shipping" });
    // One cent short is still short: never shown as 100%.
    expect(freeShippingProgressView({ subtotalMinor: "7499", thresholdMinor: "7500" })).toMatchObject({ state: "progress", percent: 99, remainingMinor: "1", message: "$0.01 away from Free Shipping" });
  });

  it("unlocks at the amount exactly, and stays unlocked above it", () => {
    for (const subtotalMinor of ["7500", "7501", "250000"]) {
      expect(freeShippingProgressView({ subtotalMinor, thresholdMinor: "7500", needsDelivery: true })).toEqual({
        state: "unlocked",
        percent: 100,
        remainingMinor: "0",
        thresholdText: "$75.00",
        message: "Free Shipping unlocked",
        detail: DETAIL,
      });
    }
  });

  it("draws nothing without a set amount, a confirmed subtotal, or something to ship", () => {
    expect(freeShippingProgressView({ subtotalMinor: "6250", thresholdMinor: null })).toBeNull();
    expect(freeShippingProgressView({ subtotalMinor: "6250", thresholdMinor: "0" })).toBeNull();
    expect(freeShippingProgressView({ subtotalMinor: "6250", thresholdMinor: "75.00" })).toBeNull();
    expect(freeShippingProgressView({ subtotalMinor: "6250", thresholdMinor: "-7500" })).toBeNull();
    expect(freeShippingProgressView({ subtotalMinor: null, thresholdMinor: "7500" })).toBeNull();
    expect(freeShippingProgressView({ subtotalMinor: undefined, thresholdMinor: "7500" })).toBeNull();
    expect(freeShippingProgressView({ subtotalMinor: "62.50", thresholdMinor: "7500" })).toBeNull();
    expect(freeShippingProgressView({ subtotalMinor: "6250", thresholdMinor: "7500", needsDelivery: false })).toBeNull();
  });
});

describe("bulk store settings", () => {
  it("are off unless the store sets them", () => {
    expect(readBulkWedgeConfig({})).toEqual({ freeShippingOverMinor: null, wholesaleQuoteHref: null });
  });

  it("read the free-shipping amount in minor units and a safe wholesale link", () => {
    expect(readBulkWedgeConfig({ DINKUS_FREE_SHIPPING_OVER_MINOR: " 7500 ", DINKUS_WHOLESALE_QUOTE_URL: "/wholesale" }))
      .toEqual({ freeShippingOverMinor: "7500", wholesaleQuoteHref: "/wholesale" });
    expect(readBulkWedgeConfig({ DINKUS_WHOLESALE_QUOTE_URL: "mailto:sales@store.example.test" }).wholesaleQuoteHref)
      .toBe("mailto:sales@store.example.test");
  });

  it("ignore values that are not an amount or a safe link", () => {
    for (const amount of ["0", "75.00", "$75", "-7500", "7500 USD", "", 7500, "1234567890"]) {
      expect(readBulkWedgeConfig({ DINKUS_FREE_SHIPPING_OVER_MINOR: amount }).freeShippingOverMinor, String(amount)).toBeNull();
    }
    for (const link of ["javascript:alert(1)", "http://store.example.test/wholesale", "//evil.example.test", 7]) {
      expect(readBulkWedgeConfig({ DINKUS_WHOLESALE_QUOTE_URL: link }).wholesaleQuoteHref, String(link)).toBeNull();
    }
  });
});
