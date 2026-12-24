import { describe, expect, it } from "vitest";
import { hasPolicyBody } from "../../starter/src/features/store-shell/policy-content.js";

const paragraph = (text: string) => ({
  _type: "block", _key: "paragraph",
  children: [{ _type: "span", _key: "span", text, marks: ["strong"] }],
});

describe("hasPolicyBody", () => {
  it("does not count empty or whitespace-only text blocks", () => {
    expect(hasPolicyBody([])).toBe(false);
    expect(hasPolicyBody([
      { _type: "block", _key: "empty", children: [] },
      { ...paragraph("  \n\u00a0"), style: "h2" },
      { ...paragraph(""), listItem: "bullet" },
    ])).toBe(false);
  });

  it("counts text surrounded by blank blocks", () => {
    expect(hasPolicyBody([paragraph(""), paragraph(" Ask the shop. ")])).toBe(true);
  });

  it("keeps media and custom content on its existing render path", () => {
    expect(hasPolicyBody([{ _type: "image", _key: "image", asset: { _ref: "media-id" } }])).toBe(true);
    expect(hasPolicyBody([{ _type: "dinkus.fact-rail", _key: "facts" }])).toBe(true);
  });
});
