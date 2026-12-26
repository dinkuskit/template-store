import { describe, expect, it } from "vitest";

import { billingCountries, OBSOLETE_REGION_CODES } from "../../starter/src/features/guest-cart/billing-countries.js";

const CURRENT = {
  GB: "United Kingdom",
  RU: "Russia",
  CD: "Congo - Kinshasa",
  ZW: "Zimbabwe",
  DE: "Germany",
  CW: "Curaçao",
  FR: "France",
  MM: "Myanmar (Burma)",
  BJ: "Benin",
  BF: "Burkina Faso",
  RS: "Serbia",
  TL: "Timor-Leste",
  VU: "Vanuatu",
  VN: "Vietnam",
  YE: "Yemen",
} as const;

describe("billingCountries", () => {
  const countries = billingCountries();
  const codes = countries.map(({ code }) => code);
  const names = countries.map(({ name }) => name);

  it("lists each current country once under its ISO 3166-1 alpha-2 code", () => {
    expect(new Set(codes).size).toBe(codes.length);
    expect(new Set(names).size).toBe(names.length);
    for (const [code, name] of Object.entries(CURRENT)) {
      expect(countries.find((country) => country.code === code)?.name, code).toBe(name);
    }
  });

  it("drops obsolete and exceptionally reserved codes that used to duplicate a country", () => {
    for (const code of OBSOLETE_REGION_CODES) {
      expect(codes, code).not.toContain(code);
    }
  });
});
