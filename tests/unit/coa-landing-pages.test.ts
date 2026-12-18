import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  DEMO_COA_BATCHES,
  buildCoaCanonicalUrl,
  buildCoaJsonLdGraph,
  evaluateCoaStatus,
  findCoaBatchBySlug,
  listCoaBatches,
  normalizeCoaBatchSlug,
  serializeCoaJsonLd,
  type CoaBatchRecord,
  type ContaminantCategory,
} from "../../src/features/coa-pages/index.js";

const MEDICAL_CLAIM_PATTERN =
  /\b(?:cure|cures|cured|treat|treats|treated|treatment|heal|heals|healing|diagnose|diagnosis|prevent|prevention|therapy|therapeutic|pain|anxiety|insomnia|relief|disease|symptom|symptoms|illness|medical|medicinal|remedy|smokyclub)\b/iu;

const EXPECTED_CONTAMINANT_CATEGORIES: readonly ContaminantCategory[] = [
  "heavy-metals",
  "pesticides",
  "residual-solvents",
  "microbials",
  "mycotoxins",
];

function collectStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  if (value && typeof value === "object") {
    return Object.values(value).flatMap(collectStrings);
  }
  return [];
}

describe("normalizeCoaBatchSlug", () => {
  it("accepts valid lowercase alphanumeric and single-hyphen batch slugs", () => {
    expect(normalizeCoaBatchSlug("batch-2026-dk01")).toBe("batch-2026-dk01");
    expect(normalizeCoaBatchSlug("lot42")).toBe("lot42");
    expect(normalizeCoaBatchSlug("a-b-c-123")).toBe("a-b-c-123");
    expect(normalizeCoaBatchSlug("a".repeat(64))).toBe("a".repeat(64));
  });

  it("rejects traversal, slashes, XSS payloads, whitespace, uppercase, empty, and overlong inputs", () => {
    const invalidInputs: unknown[] = [
      "",
      " ",
      " batch-2026-dk01",
      "batch-2026-dk01 ",
      "batch 2026",
      "BATCH-2026-DK01",
      "Batch-2026-dk01",
      "../etc/passwd",
      "..\\windows",
      "a/b",
      "batch-2026-dk01/extra",
      "<script>alert(1)</script>",
      "batch?foo=bar",
      "batch#hash",
      "-leading-hyphen",
      "trailing-hyphen-",
      "double--hyphen",
      "a".repeat(65),
      null,
      undefined,
      123,
    ];

    for (const candidate of invalidInputs) {
      expect(normalizeCoaBatchSlug(candidate)).toBeNull();
    }
  });
});

describe("synthetic COA catalog integrity", () => {
  it("contains synthetic demo batches with all 5 contaminant panels and compliant Delta-9 THC", () => {
    expect(DEMO_COA_BATCHES.length).toBeGreaterThanOrEqual(3);

    const slugs = new Set<string>();
    for (const batch of DEMO_COA_BATCHES) {
      expect(normalizeCoaBatchSlug(batch.batchSlug)).toBe(batch.batchSlug);
      expect(slugs.has(batch.batchSlug)).toBe(false);
      slugs.add(batch.batchSlug);

      expect(evaluateCoaStatus(batch)).toBe("pass");

      const categories = batch.contaminants.map((row) => row.category);
      for (const expectedCategory of EXPECTED_CONTAMINANT_CATEGORIES) {
        expect(categories).toContain(expectedCategory);
      }

      const delta9 = batch.cannabinoids.find(
        (item) => item.abbreviation === "Delta-9 THC",
      );
      expect(delta9).toBeDefined();
      expect(delta9!.percentage).toBeLessThanOrEqual(0.3);
    }
  });

  it("contains zero medical, therapeutic, or live-brand claims across all fixture strings", () => {
    const allStrings = collectStrings(DEMO_COA_BATCHES);
    expect(allStrings.length).toBeGreaterThan(0);

    for (const text of allStrings) {
      expect(text).not.toMatch(MEDICAL_CLAIM_PATTERN);
    }
  });

  it("returns null for unknown or malformed inputs and deep-cloned records for valid batches", () => {
    expect(findCoaBatchBySlug("nonexistent-batch")).toBeNull();
    expect(findCoaBatchBySlug("../batch-2026-dk01")).toBeNull();
    expect(findCoaBatchBySlug("BATCH-2026-DK01")).toBeNull();
    expect(findCoaBatchBySlug("<script>")).toBeNull();

    const firstBatch = findCoaBatchBySlug("batch-2026-dk01");
    expect(firstBatch).not.toBeNull();
    if (!firstBatch) throw new Error("Expected batch-2026-dk01");
    expect(firstBatch).toEqual(DEMO_COA_BATCHES[0]);
    expect(firstBatch).not.toBe(DEMO_COA_BATCHES[0]);

    const mutableCopy = firstBatch as unknown as {
      productName: string;
      lab: { name: string };
      cannabinoids: Array<{ percentage: number }>;
      contaminants: Array<{ status: string }>;
    };
    mutableCopy.productName = "Mutated";
    mutableCopy.lab.name = "Mutated Lab";
    mutableCopy.cannabinoids[0]!.percentage = 99;
    mutableCopy.contaminants[0]!.status = "fail";

    const refetched = findCoaBatchBySlug("batch-2026-dk01");
    expect(refetched).toEqual(DEMO_COA_BATCHES[0]);
    expect(listCoaBatches()).toEqual(DEMO_COA_BATCHES);
  });
});

describe("evaluateCoaStatus", () => {
  it("returns pass when all contaminant rows pass and potency measurements are finite and non-negative", () => {
    const record = findCoaBatchBySlug("batch-2026-dk01")!;
    expect(evaluateCoaStatus(record)).toBe("pass");
  });

  it("returns fail when a contaminant row has status fail", () => {
    const base = findCoaBatchBySlug("batch-2026-dk01")!;
    const failingRecord: CoaBatchRecord = {
      ...base,
      contaminants: base.contaminants.map((row, index) =>
        index === 2 ? { ...row, status: "fail", resultLabel: "150 ppm" } : row,
      ),
    };
    expect(evaluateCoaStatus(failingRecord)).toBe("fail");
  });

  it("returns fail when potency measurements are negative, NaN, Infinity, or empty", () => {
    const base = findCoaBatchBySlug("batch-2026-dk02")!;

    const negativePotency: CoaBatchRecord = {
      ...base,
      cannabinoids: [
        { ...base.cannabinoids[0]!, percentage: -0.01 },
        ...base.cannabinoids.slice(1),
      ],
    };
    expect(evaluateCoaStatus(negativePotency)).toBe("fail");

    const nanPotency: CoaBatchRecord = {
      ...base,
      cannabinoids: [
        { ...base.cannabinoids[0]!, mgPerGram: Number.NaN },
        ...base.cannabinoids.slice(1),
      ],
    };
    expect(evaluateCoaStatus(nanPotency)).toBe("fail");

    const infPotency: CoaBatchRecord = {
      ...base,
      cannabinoids: [
        { ...base.cannabinoids[0]!, loqPercent: Number.POSITIVE_INFINITY },
        ...base.cannabinoids.slice(1),
      ],
    };
    expect(evaluateCoaStatus(infPotency)).toBe("fail");

    const emptyPotency: CoaBatchRecord = {
      ...base,
      cannabinoids: [],
    };
    expect(evaluateCoaStatus(emptyPotency)).toBe("fail");

    const emptyContaminants: CoaBatchRecord = {
      ...base,
      contaminants: [],
    };
    expect(evaluateCoaStatus(emptyContaminants)).toBe("fail");
  });
});

describe("buildCoaJsonLdGraph and serializeCoaJsonLd", () => {
  it("builds a linked Schema.org Dataset and Product @graph with variableMeasured PropertyValue entries", () => {
    const record = findCoaBatchBySlug("batch-2026-dk01")!;
    const canonical = "https://store.example.test/coa/batch-2026-dk01";
    const graph = buildCoaJsonLdGraph(record, {
      canonicalUrl: canonical,
      storeUrl: "https://store.example.test/",
    });

    expect(graph["@context"]).toBe("https://schema.org");
    expect(graph["@graph"]).toHaveLength(2);

    const [dataset, product] = graph["@graph"];
    expect(dataset["@type"]).toBe("Dataset");
    expect(dataset["@id"]).toBe(`${canonical}#coa-dataset`);
    expect(dataset.identifier).toBe(record.batchCode);
    expect(dataset.url).toBe(canonical);
    expect(dataset.datePublished).toBe(record.reportDate);
    expect(dataset.creator["@type"]).toBe("Organization");
    expect(dataset.creator.name).toBe(record.lab.name);
    expect(dataset.creator.identifier).toBe(record.lab.accreditation);
    expect(dataset.measurementTechnique).toBe(record.lab.measurementTechnique);
    expect(dataset.isPartOf?.url).toBe("https://store.example.test/");

    expect(dataset.variableMeasured.length).toBe(
      1 + record.cannabinoids.length + record.contaminants.length,
    );
    for (const property of dataset.variableMeasured) {
      expect(property["@type"]).toBe("PropertyValue");
    }

    expect(product["@type"]).toBe("Product");
    expect(product.name).toBe(record.productName);
    expect(product.sku).toBe(record.sku);
    expect(product.identifier).toBe(record.batchCode);
    expect(product.url).toBe(canonical);
    expect(product.subjectOf["@id"]).toBe(dataset["@id"]);
  });

  it("escapes HTML/script breakout characters safely while preserving valid JSON", () => {
    const base = findCoaBatchBySlug("batch-2026-dk03")!;
    const injected: CoaBatchRecord = {
      ...base,
      productName: 'Demo </script><script>alert("xss")</script> & More',
      notes: "Line sep \u2028 paragraph sep \u2029 <tag>",
    };
    const graph = buildCoaJsonLdGraph(injected, {
      canonicalUrl: "https://store.example.test/coa/batch-2026-dk03",
    });

    const serialized = serializeCoaJsonLd(graph);
    expect(serialized).not.toContain("<");
    expect(serialized).not.toContain(">");
    expect(serialized).not.toContain("&");
    expect(serialized).not.toContain("</script>");
    expect(serialized).not.toContain("\u2028");
    expect(serialized).not.toContain("\u2029");
    expect(serialized).toContain("\\u003c/script\\u003e");

    const parsed = JSON.parse(serialized) as typeof graph;
    expect(parsed["@graph"][1].name).toBe(injected.productName);
    expect(parsed["@graph"][0].description).toBe(injected.notes);
  });
});

describe("buildCoaCanonicalUrl", () => {
  it("produces deterministic QR-friendly /coa/<slug> canonical URLs", () => {
    const site = new URL("https://demo.dinkuskit.test/");
    const fromSite = buildCoaCanonicalUrl(
      "batch-2026-dk01",
      site,
      "http://localhost:4321/coa/batch-2026-dk01?qr=1",
    );
    expect(fromSite).toBe("https://demo.dinkuskit.test/coa/batch-2026-dk01");

    const fromRequest = buildCoaCanonicalUrl(
      "batch-2026-dk02",
      undefined,
      "https://preview.example.test/coa/batch-2026-dk02?source=qr",
    );
    expect(fromRequest).toBe("https://preview.example.test/coa/batch-2026-dk02");
  });

  it("throws when asked to build a canonical URL from an invalid batch slug", () => {
    expect(() =>
      buildCoaCanonicalUrl("../secret", undefined, "https://example.test/"),
    ).toThrow(/Invalid COA batch slug/);
  });
});

describe("COA Astro route contracts", () => {
  const root = resolve(import.meta.dirname, "../..");

  it("keeps directory and batch routes free of standalone forbidden identifier and medical claims", () => {
    for (const relPath of [
      "src/pages/coa/index.astro",
      "src/pages/coa/[batch].astro",
      "src/features/coa-pages/types.ts",
      "src/features/coa-pages/catalog.ts",
      "src/features/coa-pages/jsonld.ts",
      "src/features/coa-pages/index.ts",
    ]) {
      const source = readFileSync(resolve(root, relPath), "utf8");
      expect(source).not.toMatch(/\bany\b/u);
    }

    const batchPage = readFileSync(resolve(root, "src/pages/coa/[batch].astro"), "utf8");
    expect(batchPage).toContain('Astro.response.status = 404');
    expect(batchPage).toContain('name="robots" content="noindex"');
    expect(batchPage).toContain("data-coa-qr-url={canonical}");
    expect(batchPage).toContain("data-coa-batch={record.batchSlug}");
    expect(batchPage).toContain("data-coa-cannabinoids");
    expect(batchPage).toContain("data-coa-contaminants");
    expect(batchPage).toContain('<th scope="col">');
  });
});
