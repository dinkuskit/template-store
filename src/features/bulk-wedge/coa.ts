import { isPdfLink, safeStoreLink } from "./links.js";

/**
 * The certificate of analysis (COA) beside the Buy button. The merchant writes each tested lot as an ordinary
 * Specification table in the product's details, headed "Certificate of analysis" (or "COA", "Lab report",
 * "Lab results"), with rows such as Lot, Tested, Purity, Lab, Report and SKU. A table with a SKU row belongs to
 * the variant with that SKU, so the shopper sees the lot they are about to buy; a table without one is the
 * product's general lot. Nothing here checks the report itself: the store shows what the merchant published.
 */
export const COA_MAX_RECORDS = 12;
const MAX_DETAIL_BLOCKS = 30;
const MAX_ROWS = 40;

export type CoaRecord = Readonly<{
  lot: string;
  /** The test date as shown; `iso` is set when the merchant wrote YYYY-MM-DD. */
  tested: Readonly<{ text: string; iso: string | null }> | null;
  /** The merchant's own headline result, e.g. { label: "Purity", value: "99.2%" }. */
  purity: Readonly<{ label: string; value: string }> | null;
  lab: string | null;
  report: Readonly<{ href: string; pdf: boolean }> | null;
  /** The SKU this lot belongs to; null when the table covers the whole product. */
  sku: string | null;
}>;

export type CoaBadgeEntry = Readonly<{
  record: CoaRecord;
  /** The variants this lot shows for, by Commerce id. */
  memberIds: readonly string[];
  /** The product's general lot: a table without a SKU row. */
  general: boolean;
  active: boolean;
}>;

export type CoaBadgeView = Readonly<{ entries: readonly CoaBadgeEntry[] }>;

type RowKind = "lot" | "tested" | "purity" | "lab" | "report" | "sku";

const HEADING = /^(?:coa|certificates? of analysis|lab reports?|lab results?)(?![a-z0-9])/u;
const ROW_KINDS: readonly (readonly [RowKind, RegExp])[] = [
  ["lot", /^(?:lot|batch)(?: (?:code|number|no|id))?$/u],
  ["tested", /^(?:tested|tested on|test date|date tested|date of test|analysis date)$/u],
  ["purity", /^(?:purity|potency|assay|total cannabinoids|total cbd|cbd)$/u],
  ["lab", /^(?:lab|laboratory|tested by|testing lab)$/u],
  ["report", /^(?:report|report link|report url|lab report|coa|coa link|coa pdf|certificate|pdf|download)$/u],
  ["sku", /^(?:sku|variant sku|applies to sku)$/u],
];

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
}

function rowKind(label: string): RowKind | null {
  const normalized = label.toLowerCase().replace(/[#.:]/gu, "").replace(/\s+/gu, " ").trim();
  return ROW_KINDS.find(([, pattern]) => pattern.test(normalized))?.[0] ?? null;
}

function testedDate(value: string): NonNullable<CoaRecord["tested"]> {
  const time = /^\d{4}-\d{2}-\d{2}$/u.test(value) ? Date.parse(`${value}T00:00:00.000Z`) : NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) return { text: value, iso: null };
  return {
    text: new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(new Date(time)),
    iso: value,
  };
}

function normalizedSku(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function coaRecord(block: Record<string, unknown>): CoaRecord | null {
  const heading = text(block.heading, 120);
  if (block._type !== "spec_table" || !heading || !HEADING.test(heading.toLowerCase())) return null;
  const found = new Map<RowKind, Readonly<{ label: string; value: string }>>();
  for (const entry of (Array.isArray(block.rows) ? block.rows : []).slice(0, MAX_ROWS)) {
    const row = record(entry);
    const label = text(row?.label, 60);
    const value = text(row?.value, 2048);
    const kind = label ? rowKind(label) : null;
    // The first row of each kind is the one shown; a repeated label never replaces it.
    if (label && value && kind && !found.has(kind)) found.set(kind, { label, value });
  }
  const lot = text(found.get("lot")?.value, 64);
  if (!lot) return null;
  const tested = text(found.get("tested")?.value, 40);
  const purity = found.get("purity");
  const purityValue = text(purity?.value, 60);
  const href = safeStoreLink(found.get("report")?.value);
  return {
    lot,
    tested: tested ? testedDate(tested) : null,
    purity: purity && purityValue ? { label: purity.label.replace(/:$/u, "").trim(), value: purityValue } : null,
    lab: text(found.get("lab")?.value, 80),
    report: href ? { href, pdf: isPdfLink(href) } : null,
    sku: text(found.get("sku")?.value, 128),
  };
}

/** The lots a product's details name, in the order the merchant wrote them. Content that is not a COA table is skipped. */
export function readCoaRecords(details: unknown): readonly CoaRecord[] {
  if (!Array.isArray(details)) return [];
  const records: CoaRecord[] = [];
  for (const entry of details.slice(0, MAX_DETAIL_BLOCKS)) {
    const block = record(entry);
    const found = block ? coaRecord(block) : null;
    if (found && records.length < COA_MAX_RECORDS) records.push(found);
  }
  return records;
}

/**
 * Which lot each selection shows; null when the product names no lot at all. The rule never shows one
 * variant's lot for another:
 *
 * - A table with a SKU row shows only for the variants with that SKU. A product's own SKU is often its first
 *   variant's too, so such a table is that variant's lot, not the whole product's, unless the product has no
 *   variants.
 * - A table without a SKU row is the product's general lot. It shows for a product without variants, and for
 *   each variant that has no lot of its own. Once the product has a lot written for a SKU, a variant whose SKU
 *   Commerce does not send shows no lot, because it cannot be told apart from the one that lot belongs to.
 */
export function coaBadgeView(input: Readonly<{
  records: readonly CoaRecord[];
  productSku?: string | null | undefined;
  variants?: readonly Readonly<{ id: string; sku?: string | undefined }>[] | undefined;
  selectedVariantId?: string | null | undefined;
}>): CoaBadgeView | null {
  if (!input.records.length) return null;
  const productSku = normalizedSku(input.productSku);
  const variants = input.variants ?? [];
  const drafts = input.records.map((entry) => {
    const sku = normalizedSku(entry.sku);
    const general = !sku || (variants.length === 0 && sku === productSku);
    return {
      record: entry,
      memberIds: general ? [] : variants.filter((member) => normalizedSku(member.sku) === sku).map((member) => member.id),
      general,
    };
  });
  const firstGeneral = drafts.findIndex((draft) => draft.general);
  const hasSkuLots = drafts.some((draft) => !draft.general);
  const claimed = new Set(drafts.flatMap((draft) => draft.memberIds));
  const entries = drafts.map((draft, index) => (index === firstGeneral
    ? {
        ...draft,
        memberIds: variants
          .filter((member) => !claimed.has(member.id) && (!hasSkuLots || normalizedSku(member.sku) !== ""))
          .map((member) => member.id),
      }
    : draft));
  const active = variants.length === 0 ? firstGeneral : coaEntryIndexFor(entries, input.selectedVariantId ?? null);
  return { entries: entries.map((entry, index) => ({ ...entry, active: index === active })) };
}

/**
 * The entry to show for a selected variant, or -1 for none; the browser uses the same rule when the shopper
 * picks another variant.
 */
export function coaEntryIndexFor(
  entries: readonly Readonly<{ memberIds: readonly string[] }>[],
  memberId: string | null,
): number {
  return memberId === null ? -1 : entries.findIndex((entry) => entry.memberIds.includes(memberId));
}
