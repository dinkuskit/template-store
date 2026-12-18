import { canonicalUrl } from "../store-shell/structured-data.js";
import type {
  CannabinoidMeasurement,
  CoaBatchRecord,
  CoaOverallStatus,
  ContaminantTestRow,
} from "./types.js";

const COA_BATCH_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const COA_BATCH_SLUG_MAX_LENGTH = 64;

const SYNTHETIC_LAB_PRIMARY = {
  name: "Cascade Reference Analytical Lab (Synthetic Demo)",
  accreditation: "ISO/IEC 17025 (Demo Fixture)",
  certificateNumber: "DEMO-ISO-17025-0412",
  city: "Portland",
  state: "OR",
  measurementTechnique: "HPLC-DAD, ICP-MS, LC-MS/MS, GC-MS/HS, and qPCR",
} as const;

const SYNTHETIC_LAB_SECONDARY = {
  name: "Northwind Testing Laboratory (Synthetic Demo)",
  accreditation: "ISO/IEC 17025 (Demo Fixture)",
  certificateNumber: "DEMO-ISO-17025-0889",
  city: "Denver",
  state: "CO",
  measurementTechnique: "HPLC-DAD, ICP-MS, LC-MS/MS, GC-MS/HS, and Plate Count",
} as const;

export const DEMO_COA_BATCHES: readonly CoaBatchRecord[] = [
  {
    batchSlug: "batch-2026-dk01",
    batchCode: "DK-BATCH-2026-01",
    productName: "DinkusKit Botanical Drops (Demo 30 mL)",
    sku: "DK-DEMO-BOT-01",
    productSummary:
      "Synthetic catalog demonstration bottle configured for QR batch verification and laboratory record inspection.",
    sampleDate: "2026-09-14",
    reportDate: "2026-09-18",
    lab: { ...SYNTHETIC_LAB_PRIMARY },
    cannabinoids: [
      { analyte: "Cannabidiol", abbreviation: "CBD", percentage: 3.42, mgPerGram: 34.2, loqPercent: 0.01 },
      { analyte: "Cannabigerol", abbreviation: "CBG", percentage: 0.28, mgPerGram: 2.8, loqPercent: 0.01 },
      { analyte: "Cannabinol", abbreviation: "CBN", percentage: 0.09, mgPerGram: 0.9, loqPercent: 0.01 },
      { analyte: "Cannabichromene", abbreviation: "CBC", percentage: 0.16, mgPerGram: 1.6, loqPercent: 0.01 },
      { analyte: "Delta-9 Tetrahydrocannabinol", abbreviation: "Delta-9 THC", percentage: 0.18, mgPerGram: 1.8, loqPercent: 0.01 },
    ],
    contaminants: [
      { category: "heavy-metals", label: "Heavy Metals", method: "ICP-MS", limitLabel: "< 0.50 ppm", resultLabel: "ND (< LOQ)", status: "pass" },
      { category: "pesticides", label: "Pesticides", method: "LC-MS/MS", limitLabel: "< 0.10 ppm", resultLabel: "ND (< LOQ)", status: "pass" },
      { category: "residual-solvents", label: "Residual Solvents", method: "GC-MS/HS", limitLabel: "< 100 ppm", resultLabel: "ND (< LOQ)", status: "pass" },
      { category: "microbials", label: "Microbials", method: "qPCR / Plate Count", limitLabel: "< 100 CFU/g", resultLabel: "ND (< 10 CFU/g)", status: "pass" },
      { category: "mycotoxins", label: "Mycotoxins", method: "LC-MS/MS", limitLabel: "< 20 ppb", resultLabel: "ND (< LOQ)", status: "pass" },
    ],
    notes:
      "Synthetic laboratory demonstration record for DK-BATCH-2026-01 summarizing cannabinoid potency and five contaminant screening panels.",
  },
  {
    batchSlug: "batch-2026-dk02",
    batchCode: "DK-BATCH-2026-02",
    productName: "DinkusKit Neutral Topical Balm (Demo 50 g)",
    sku: "DK-DEMO-BALM-02",
    productSummary:
      "Synthetic catalog demonstration jar prepared for structured laboratory reporting and QR link verification.",
    sampleDate: "2026-10-02",
    reportDate: "2026-10-06",
    lab: { ...SYNTHETIC_LAB_SECONDARY },
    cannabinoids: [
      { analyte: "Cannabidiol", abbreviation: "CBD", percentage: 2.15, mgPerGram: 21.5, loqPercent: 0.01 },
      { analyte: "Cannabigerol", abbreviation: "CBG", percentage: 0.14, mgPerGram: 1.4, loqPercent: 0.01 },
      { analyte: "Cannabinol", abbreviation: "CBN", percentage: 0.04, mgPerGram: 0.4, loqPercent: 0.01 },
      { analyte: "Cannabichromene", abbreviation: "CBC", percentage: 0.11, mgPerGram: 1.1, loqPercent: 0.01 },
      { analyte: "Delta-9 Tetrahydrocannabinol", abbreviation: "Delta-9 THC", percentage: 0.08, mgPerGram: 0.8, loqPercent: 0.01 },
    ],
    contaminants: [
      { category: "heavy-metals", label: "Heavy Metals", method: "ICP-MS", limitLabel: "< 0.50 ppm", resultLabel: "ND (< LOQ)", status: "pass" },
      { category: "pesticides", label: "Pesticides", method: "LC-MS/MS", limitLabel: "< 0.10 ppm", resultLabel: "ND (< LOQ)", status: "pass" },
      { category: "residual-solvents", label: "Residual Solvents", method: "GC-MS/HS", limitLabel: "< 100 ppm", resultLabel: "ND (< LOQ)", status: "pass" },
      { category: "microbials", label: "Microbials", method: "qPCR / Plate Count", limitLabel: "< 100 CFU/g", resultLabel: "ND (< 10 CFU/g)", status: "pass" },
      { category: "mycotoxins", label: "Mycotoxins", method: "LC-MS/MS", limitLabel: "< 20 ppb", resultLabel: "ND (< LOQ)", status: "pass" },
    ],
    notes:
      "Synthetic laboratory demonstration record for DK-BATCH-2026-02 summarizing cannabinoid potency and five contaminant screening panels.",
  },
  {
    batchSlug: "batch-2026-dk03",
    batchCode: "DK-BATCH-2026-03",
    productName: "DinkusKit Citrus Soft Chews (Demo 10-Pack)",
    sku: "DK-DEMO-CHW-03",
    productSummary:
      "Synthetic catalog demonstration pouch formatted for compliant cannabinoid potency and contaminant documentation.",
    sampleDate: "2026-10-20",
    reportDate: "2026-10-24",
    lab: { ...SYNTHETIC_LAB_PRIMARY },
    cannabinoids: [
      { analyte: "Cannabidiol", abbreviation: "CBD", percentage: 0.86, mgPerGram: 8.6, loqPercent: 0.01 },
      { analyte: "Cannabigerol", abbreviation: "CBG", percentage: 0.12, mgPerGram: 1.2, loqPercent: 0.01 },
      { analyte: "Cannabinol", abbreviation: "CBN", percentage: 0.06, mgPerGram: 0.6, loqPercent: 0.01 },
      { analyte: "Cannabichromene", abbreviation: "CBC", percentage: 0.05, mgPerGram: 0.5, loqPercent: 0.01 },
      { analyte: "Delta-9 Tetrahydrocannabinol", abbreviation: "Delta-9 THC", percentage: 0.21, mgPerGram: 2.1, loqPercent: 0.01 },
    ],
    contaminants: [
      { category: "heavy-metals", label: "Heavy Metals", method: "ICP-MS", limitLabel: "< 0.50 ppm", resultLabel: "ND (< LOQ)", status: "pass" },
      { category: "pesticides", label: "Pesticides", method: "LC-MS/MS", limitLabel: "< 0.10 ppm", resultLabel: "ND (< LOQ)", status: "pass" },
      { category: "residual-solvents", label: "Residual Solvents", method: "GC-MS/HS", limitLabel: "< 100 ppm", resultLabel: "ND (< LOQ)", status: "pass" },
      { category: "microbials", label: "Microbials", method: "qPCR / Plate Count", limitLabel: "< 100 CFU/g", resultLabel: "ND (< 10 CFU/g)", status: "pass" },
      { category: "mycotoxins", label: "Mycotoxins", method: "LC-MS/MS", limitLabel: "< 20 ppb", resultLabel: "ND (< LOQ)", status: "pass" },
    ],
    notes:
      "Synthetic laboratory demonstration record for DK-BATCH-2026-03 summarizing cannabinoid potency and five contaminant screening panels.",
  },
];

function cloneCannabinoid(item: CannabinoidMeasurement): CannabinoidMeasurement {
  return { ...item };
}

function cloneContaminant(row: ContaminantTestRow): ContaminantTestRow {
  return { ...row };
}

function cloneCoaBatchRecord(record: CoaBatchRecord): CoaBatchRecord {
  return {
    ...record,
    lab: { ...record.lab },
    cannabinoids: record.cannabinoids.map(cloneCannabinoid),
    contaminants: record.contaminants.map(cloneContaminant),
  };
}

/**
 * Validates and normalizes a COA batch URL slug.
 * Accepts lowercase alphanumeric segments separated by single hyphens (max 64 chars)
 * and returns null for uppercase, whitespace, traversal, slashes, or query characters.
 */
export function normalizeCoaBatchSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > COA_BATCH_SLUG_MAX_LENGTH) return null;
  if (!COA_BATCH_SLUG_PATTERN.test(raw)) return null;
  return raw;
}

/**
 * Deterministically evaluates overall pass/fail status from cannabinoid potency
 * measurements and contaminant screening rows.
 */
export function evaluateCoaStatus(record: CoaBatchRecord): CoaOverallStatus {
  if (!Array.isArray(record.cannabinoids) || record.cannabinoids.length === 0) {
    return "fail";
  }
  if (!Array.isArray(record.contaminants) || record.contaminants.length === 0) {
    return "fail";
  }
  const hasValidPotency = record.cannabinoids.every(
    (entry) =>
      Number.isFinite(entry.percentage) &&
      entry.percentage >= 0 &&
      Number.isFinite(entry.mgPerGram) &&
      entry.mgPerGram >= 0 &&
      Number.isFinite(entry.loqPercent) &&
      entry.loqPercent >= 0,
  );
  if (!hasValidPotency) {
    return "fail";
  }
  return record.contaminants.every((row) => row.status === "pass")
    ? "pass"
    : "fail";
}

export function listCoaBatches(): readonly CoaBatchRecord[] {
  return DEMO_COA_BATCHES.map(cloneCoaBatchRecord);
}

export function findCoaBatchBySlug(rawSlug: unknown): CoaBatchRecord | null {
  const normalized = normalizeCoaBatchSlug(rawSlug);
  if (!normalized) return null;
  const matched = DEMO_COA_BATCHES.find(
    (entry) => entry.batchSlug === normalized,
  );
  return matched ? cloneCoaBatchRecord(matched) : null;
}

export function buildCoaCanonicalUrl(
  slug: string,
  site: URL | undefined | null,
  requestUrl: URL | string,
): string {
  const normalized = normalizeCoaBatchSlug(slug);
  if (!normalized) {
    throw new Error("Invalid COA batch slug for canonical URL construction.");
  }
  return canonicalUrl(`/coa/${normalized}`, site, requestUrl);
}
