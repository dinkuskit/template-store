import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  HOMEPAGE_SECTION_ALLOWED_TYPES,
  QUERY_CARD_HEADING_FIELD,
} from "../../starter/src/features/store-shell/product-schema-upgrade.js";

const read = (path: string) => readFileSync(path, "utf8");

describe("homepage section blocks and keyed Canvas markers", () => {
  it("allows collapsible_section and spec_table in pages.layout and optional heading on query_card v1", () => {
    const seed = JSON.parse(read("starter/seed/seed.json")) as {
      collections: Array<{ slug: string; fields: Array<{ slug: string; validation?: { allowedTypes?: string[] } }> }>;
      blockTypes: Array<{ slug: string; versions: Array<{ version: number; fields: Array<{ slug: string; type: string; required?: boolean }> }> }>;
    };
    const pages = seed.collections.find((c) => c.slug === "pages");
    const layout = pages?.fields.find((f) => f.slug === "layout");
    expect(layout?.validation?.allowedTypes).toEqual(
      expect.arrayContaining(["store_hero", "home_opener", "rich_text", "query_card", ...HOMEPAGE_SECTION_ALLOWED_TYPES]),
    );

    const queryCard = seed.blockTypes.find((b) => b.slug === "query_card");
    const v1 = queryCard?.versions.find((v) => v.version === 1);
    const heading = v1?.fields.find((f) => f.slug === QUERY_CARD_HEADING_FIELD.slug);
    expect(heading).toEqual(QUERY_CARD_HEADING_FIELD);
    expect(heading?.required).toBeUndefined();
  });

  it("mounts all homepage section components in pageLayoutComponents", () => {
    const blocksIndex = read("starter/src/features/store-shell/blocks/index.ts");
    const block = blocksIndex.match(/export const pageLayoutComponents\s*=\s*\{([\s\S]*?)\};/)?.[1] ?? "";
    for (const key of ["store_hero", "home_opener", "rich_text", "query_card", "collapsible_section", "spec_table"]) {
      expect(block).toContain(`${key}:`);
    }
  });

  it("emits keyed data-canvas-block and data-canvas-field markers across hero and section blocks", () => {
    const hero = read("starter/src/features/store-shell/blocks/StoreHero.astro");
    expect(hero).toContain("data-canvas-block={editable ? value._key : undefined}");
    expect(hero).toContain('data-canvas-field={editable ? "eyebrow" : undefined}');
    expect(hero).toContain('data-canvas-field={editable ? "headline" : undefined}');
    expect(hero).toContain('data-canvas-field={editable ? "deck" : undefined}');

    const queryCard = read("starter/src/features/store-shell/blocks/QueryCard.astro");
    expect(queryCard).toContain("blockKey");
    expect(queryCard).toContain('value._version === 1 && value._type === "query_card"');
    expect(queryCard).toContain("data-canvas-block={editable ? value._key : undefined}");
    expect(queryCard).toContain('data-canvas-field={editable ? "heading" : undefined}');
    expect(queryCard).toContain('{heading && <h2 class="blocks-query-card__heading"');

    const collapsible = read("starter/src/features/store-shell/blocks/CollapsibleSection.astro");
    expect(collapsible).toContain("blockKey");
    expect(collapsible).toContain('value._version === 1 && value._type === "collapsible_section"');
    expect(collapsible).toContain("data-canvas-block={editable ? value._key : undefined}");
    expect(collapsible).toContain('<summary data-canvas-field={editable ? "heading" : undefined}>{heading}</summary>');

    const specTable = read("starter/src/features/store-shell/blocks/SpecTable.astro");
    expect(specTable).toContain("blockKey");
    expect(specTable).toContain('value._version === 1 && value._type === "spec_table"');
    expect(specTable).toContain("data-canvas-block={editable ? value._key : undefined}");
    expect(specTable).toContain('<h2 data-canvas-field={editable ? "heading" : undefined}>{heading}</h2>');
  });

  it("keeps emdash-env.d.ts aligned with query_card heading and homepage section layout blocks", () => {
    const env = read("starter/emdash-env.d.ts");
    const queryInterface = env.match(/export interface PageLayoutQueryCardV1Block\s*\{([\s\S]*?)\}/)?.[1] ?? "";
    expect(queryInterface).toContain('"heading"?: string | null;');
    const union = env.match(/export type PageLayoutBlock\s*=([^;]+);/)?.[1] ?? "";
    expect(union).toContain("ProductDetailsCollapsibleSectionBlock");
    expect(union).toContain("ProductDetailsSpecTableBlock");
  });
});
