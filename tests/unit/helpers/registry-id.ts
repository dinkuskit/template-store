import { createHash } from "node:crypto";

// DinkusKit's Registry publisher (docs/implementation/commerce-catalog.md).
const PUBLISHER = "did:plc:ekk4pjmkh3k3ql2kfoex3qt4";
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** The id EmDash gives a published DinkusKit plugin (emdash/src/registry/plugin-id.ts), worked out here on its own. */
export function registryId(slug: string): string {
  const bits = [...createHash("sha256").update(`${PUBLISHER}\n${slug}`).digest()].map((byte) => byte.toString(2).padStart(8, "0")).join("");
  return `r_${bits.match(/.{5}/gu)!.slice(0, 16).map((five) => BASE32[Number.parseInt(five, 2)]).join("")}`;
}
