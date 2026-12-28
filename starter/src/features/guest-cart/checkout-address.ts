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

const US_ZIP_RE = /^(?:\d{5}(?:-\d{4})?|\d{9})$/u;
const US_STATES = new Set("AL|ALABAMA|AK|ALASKA|AZ|ARIZONA|AR|ARKANSAS|CA|CALIFORNIA|CO|COLORADO|CT|CONNECTICUT|DE|DELAWARE|FL|FLORIDA|GA|GEORGIA|HI|HAWAII|ID|IDAHO|IL|ILLINOIS|IN|INDIANA|IA|IOWA|KS|KANSAS|KY|KENTUCKY|LA|LOUISIANA|ME|MAINE|MD|MARYLAND|MA|MASSACHUSETTS|MI|MICHIGAN|MN|MINNESOTA|MS|MISSISSIPPI|MO|MISSOURI|MT|MONTANA|NE|NEBRASKA|NV|NEVADA|NH|NEW HAMPSHIRE|NJ|NEW JERSEY|NM|NEW MEXICO|NY|NEW YORK|NC|NORTH CAROLINA|ND|NORTH DAKOTA|OH|OHIO|OK|OKLAHOMA|OR|OREGON|PA|PENNSYLVANIA|RI|RHODE ISLAND|SC|SOUTH CAROLINA|SD|SOUTH DAKOTA|TN|TENNESSEE|TX|TEXAS|UT|UTAH|VT|VERMONT|VA|VIRGINIA|WA|WASHINGTON|WV|WEST VIRGINIA|WI|WISCONSIN|WY|WYOMING|DC|DISTRICT OF COLUMBIA".split("|"));

export function usDeliveryError(region: string, zip: string): [field: string, message: string] | null {
  if (!US_STATES.has(region.toUpperCase())) return ["delivery[region]", "Enter the full state name or its two-letter code."];
  if (!US_ZIP_RE.test(zip)) return ["delivery[postalCode]", "Enter a valid 5-digit or ZIP+4 US postal code."];
  return null;
}
