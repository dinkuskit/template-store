/** Obsolete or exceptionally reserved ISO 3166-1 alpha-2 codes that still have English names. */
export const OBSOLETE_REGION_CODES = Object.freeze([
  "AN", "BU", "CS", "DD", "DY", "FX", "HV", "NH", "RH", "SU", "TP", "UK", "VD", "YD", "YU", "ZR",
] as const);

const NOT_COUNTRIES = new Set(["EU", "EZ", "UN", "QO", "XA", "XB", "ZZ"]);
const OBSOLETE = new Set<string>(OBSOLETE_REGION_CODES);

/** Current ISO 3166-1 countries for a billing address, each name once. */
export function billingCountries(
  regionNames: Pick<Intl.DisplayNames, "of"> = new Intl.DisplayNames(["en"], { type: "region" }),
): { code: string; name: string }[] {
  return Array.from({ length: 26 * 26 }, (_, i) => String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26)))
    .flatMap((code) => {
      if (NOT_COUNTRIES.has(code) || OBSOLETE.has(code)) return [];
      const name = regionNames.of(code);
      return name && name !== code ? [{ code, name }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
}
