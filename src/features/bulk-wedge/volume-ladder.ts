/**
 * The volume pricing ladder: a product whose one option is a pack size (5g, 25g, 100g, 500g, 1kg) shows each
 * size with what one gram costs in it and how much that saves against the smallest size. Every price is the
 * Commerce price of that variant; the ladder only divides it by the size written on the option. Browser-safe
 * and pure, so the page and the unit tests share one set of rules.
 */

export const VOLUME_LADDER_MAX_TIERS = 12;

/** The part of a Commerce variant the ladder reads; `PublicCommerceVariant` fits it. */
export type VolumeLadderMember = Readonly<{
  id: string;
  /** Option label to value label, e.g. [["Weight", "25g"]]. */
  selections: readonly (readonly [string, string])[];
  /** USD minor units the shopper pays for this variant. */
  unitMinor: string;
  priceText: string;
  availability: Readonly<{ sellable: boolean }>;
}>;

export type VolumeLadderTier = Readonly<{
  id: string;
  /** The size as the merchant wrote it, e.g. "25g". */
  label: string;
  /** The option value exactly as Commerce sent it, which the page's option buttons carry. */
  value: string;
  priceText: string;
  /** What one base unit costs in this size, e.g. "$1.60/g". */
  perUnitText: string;
  /** Whole percent saved per unit against the smallest size, rounded down; 0 for none. */
  savingsPercent: number;
  savingsText: string | null;
  sellable: boolean;
  active: boolean;
  /** The buyable size with the largest saving. */
  bestValue: boolean;
}>;

export type VolumeLadderView = Readonly<{
  /** The option the sizes belong to, e.g. "Weight". */
  optionLabel: string;
  tiers: readonly VolumeLadderTier[];
}>;

export type WholesaleQuoteView = Readonly<{ href: string; label: string; note: string }>;

type MeasureFamily = "g" | "oz" | "ml" | "ct";
type MeasureUnit = Readonly<{ family: MeasureFamily; milli: bigint }>;

/** A size on an option label, in thousandths of its family's base unit (g, oz, ml or one piece). */
export type ParsedMeasure = Readonly<{ family: MeasureFamily; milli: bigint }>;

const GRAM: MeasureUnit = { family: "g", milli: 1000n };
const KILOGRAM: MeasureUnit = { family: "g", milli: 1_000_000n };
const OUNCE: MeasureUnit = { family: "oz", milli: 1000n };
const POUND: MeasureUnit = { family: "oz", milli: 16_000n };
const MILLILITRE: MeasureUnit = { family: "ml", milli: 1000n };
const LITRE: MeasureUnit = { family: "ml", milli: 1_000_000n };
const PIECE: MeasureUnit = { family: "ct", milli: 1000n };

const UNITS: ReadonlyMap<string, MeasureUnit> = new Map<string, MeasureUnit>([
  ["mg", { family: "g", milli: 1n }],
  ["g", GRAM], ["gram", GRAM], ["grams", GRAM],
  ["kg", KILOGRAM], ["kilo", KILOGRAM], ["kilos", KILOGRAM], ["kilogram", KILOGRAM], ["kilograms", KILOGRAM],
  ["oz", OUNCE], ["ounce", OUNCE], ["ounces", OUNCE],
  ["lb", POUND], ["lbs", POUND], ["pound", POUND], ["pounds", POUND],
  ["ml", MILLILITRE],
  ["l", LITRE], ["liter", LITRE], ["liters", LITRE], ["litre", LITRE], ["litres", LITRE],
  ["ct", PIECE], ["count", PIECE], ["pack", PIECE], ["pk", PIECE], ["pc", PIECE], ["pcs", PIECE],
  ["piece", PIECE], ["pieces", PIECE], ["unit", PIECE], ["units", PIECE],
]);

const MEASURE_LABEL = /^(\d{1,7})(?:\.(\d{1,3}))?[\s-]*([a-z]{1,9})\.?$/u;
const POSITIVE_MINOR = /^[1-9][0-9]{0,14}$/u;

/** Read a size such as "25g", "3.5 g", "1 kg", "2 lb" or "10-pack"; null for a label that is not one size. */
export function parseMeasureLabel(label: string): ParsedMeasure | null {
  const match = MEASURE_LABEL.exec(label.trim().toLowerCase());
  if (!match) return null;
  const whole = match[1];
  const unit = UNITS.get(match[3] ?? "");
  if (!whole || !unit) return null;
  const thousandths = BigInt(whole) * 1000n + BigInt((match[2] ?? "").padEnd(3, "0"));
  const scaled = thousandths * unit.milli;
  // A size finer than a thousandth of the base unit (0.5 mg) is not compared.
  if (scaled <= 0n || scaled % 1000n !== 0n) return null;
  return { family: unit.family, milli: scaled / 1000n };
}

/** What one base unit costs, to the nearest hundredth of a cent: "$8.00/g", "$0.035/g", "$2.50 each". */
function perUnitText(minor: bigint, measure: ParsedMeasure): string {
  const tenThousandths = (minor * 100_000n * 2n + measure.milli) / (measure.milli * 2n);
  const dollars = tenThousandths / 10_000n;
  const decimals = (tenThousandths % 10_000n).toString().padStart(4, "0").replace(/0{1,2}$/u, "");
  const amount = `$${dollars}.${decimals}`;
  return measure.family === "ct" ? `${amount} each` : `${amount}/${measure.family}`;
}

type Row = Readonly<{ member: VolumeLadderMember; value: string; measure: ParsedMeasure; minor: bigint }>;

/** Whole percent a size saves per unit against the smallest size, rounded down so it never overstates. */
function savingsPercent(base: Row, row: Row): number {
  const atBaseRate = base.minor * row.measure.milli;
  const actual = row.minor * base.measure.milli;
  if (atBaseRate <= 0n || actual >= atBaseRate) return 0;
  return Number(((atBaseRate - actual) * 100n) / atBaseRate);
}

/**
 * The ladder for a product's variants, smallest size first; null when the variants are not one priced list of
 * sizes in one unit family. A product with a second option (a strain beside the weight) shows no ladder.
 */
export function volumeLadderView(
  members: readonly VolumeLadderMember[],
  activeId: string | null,
): VolumeLadderView | null {
  if (members.length < 2 || members.length > VOLUME_LADDER_MAX_TIERS) return null;
  const optionLabel = members[0]?.selections[0]?.[0];
  if (!optionLabel) return null;
  const rows: Row[] = [];
  for (const member of members) {
    const selection = member.selections.length === 1 ? member.selections[0] : undefined;
    if (!selection || selection[0] !== optionLabel || !POSITIVE_MINOR.test(member.unitMinor)) return null;
    const measure = parseMeasureLabel(selection[1]);
    if (!measure) return null;
    rows.push({ member, value: selection[1], measure, minor: BigInt(member.unitMinor) });
  }
  const family = rows[0]?.measure.family;
  if (rows.some((row) => row.measure.family !== family)) return null;
  if (new Set(rows.map((row) => row.measure.milli)).size !== rows.length) return null;
  rows.sort((left, right) => (left.measure.milli < right.measure.milli ? -1 : left.measure.milli > right.measure.milli ? 1 : 0));
  const base = rows[0];
  if (!base) return null;
  const savings = rows.map((row) => savingsPercent(base, row));
  // The buyable size with the lowest exact per-unit price, when it beats the smallest size; a tie goes to the larger.
  let best: Row | null = null;
  for (const row of rows) {
    if (!row.member.availability.sellable || row.minor * base.measure.milli >= base.minor * row.measure.milli) continue;
    if (!best || row.minor * best.measure.milli <= best.minor * row.measure.milli) best = row;
  }
  return {
    optionLabel,
    tiers: rows.map((row, index) => {
      const percent = savings[index] ?? 0;
      return {
        id: row.member.id,
        label: row.value.trim(),
        value: row.value,
        priceText: row.member.priceText,
        perUnitText: perUnitText(row.minor, row.measure),
        savingsPercent: percent,
        savingsText: percent > 0 ? `Save ${percent}%` : null,
        sellable: row.member.availability.sellable,
        active: row.member.id === activeId,
        bestValue: row === best,
      };
    }),
  };
}

/** The quote link shown under the ladder for orders past its largest size; null without a ladder or a link. */
export function wholesaleQuoteView(ladder: VolumeLadderView | null, href: string | null): WholesaleQuoteView | null {
  const largest = ladder?.tiers[ladder.tiers.length - 1];
  if (!largest || !href) return null;
  return { href, label: "Request a wholesale quote", note: `Need more than ${largest.label}?` };
}
