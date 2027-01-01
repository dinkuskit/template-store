import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Kysely, sql } from "kysely";
import { BlockTypeRegistry, OptionsRepository, SchemaRegistry } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { applySeed } from "emdash/seed";
import { PAGE_URL_PATTERN, PRODUCT_CATEGORY_FIELD_INPUT, STORE_FOLDER_GROUP } from "../../starter/src/features/store-shell/product-schema-upgrade.js";
import {
  STOREFRONT_UPGRADES,
  STOREFRONT_UPGRADES_OPTION,
  storeIsSetUp,
  storefrontUpgrader,
  upgradeStorefront,
} from "../../starter/src/features/store-shell/storefront-upgrades.js";

const options = { includeContent: true, onConflict: "skip", skipMediaDownload: true } as const;
const ALL = STOREFRONT_UPGRADES.map((upgrade) => upgrade.name);

// template-store-self-upgrade-20261028: a running store takes the template's newer schema itself.
describe("storefront upgrades a store runs on its own", () => {
  let db: Kysely<never>;
  const recorded = () => new OptionsRepository(db as never).get(STOREFRONT_UPGRADES_OPTION);
  const products = async () => Object.fromEntries((await sql<{ slug: string; required: number; label: string }>`
    select f.slug, f.required, f.label from _emdash_fields f join _emdash_collections c on c.id = f.collection_id
    where c.slug = 'products'`.execute(db)).rows.map((row) => [row.slug, row]));
  const groups = async () => Object.fromEntries((await sql<{ slug: string; nav_group: string | null }>`
    select slug, nav_group from _emdash_collections`.execute(db)).rows.map((row) => [row.slug, row.nav_group]));
  const seoFlags = async () => Object.fromEntries((await sql<{ slug: string; has_seo: number }>`
    select slug, has_seo from _emdash_collections`.execute(db)).rows.map((row) => [row.slug, row.has_seo]));
  const pageAddress = async () => (await sql<{ url_pattern: string | null }>`
    select url_pattern from _emdash_collections where slug = 'pages'`.execute(db)).rows[0]?.url_pattern;

  beforeEach(async () => {
    db = new Kysely<never>({ dialect: createDialect({ url: ":memory:" }) });
    await runMigrations(db as never);
    // A store set up from the older apparel-only seed, as the beta store was.
    await applySeed(db as never, JSON.parse(readFileSync("tests/fixtures/seed-before-product-categories.json", "utf8")), options);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.destroy();
  });

  it("runs each upgrade an older store hasn't run, in order, records it, and then runs none", async () => {
    expect(await recorded()).toBeNull();
    expect((await products()).visual_label?.required).toBe(1);

    expect(await upgradeStorefront(db)).toEqual(["001_storefront_search", "002_product_fields", "003_page_addresses", "004_category_products", "005_commerce_box_off", "006_store_folder", "007_start_in_staging", "008_product_category", "009_collection_seo", "010_homepage_section_blocks", "011_product_media"]);
    expect(await recorded()).toEqual(ALL);
    // template-site-visibility-20261122: an upgraded store that never chose starts in staging.
    expect((await sql<{ value: string }>`select value from options where name = 'site:staging'`.execute(db)).rows[0]?.value).toBe("true");
    const after = await products();
    expect(after.visual_label?.required).toBe(0);
    expect(after.summary && after.details).toBeTruthy();
    // The seed's demonstrations name no Commerce product, so the box comes off.
    expect(after.commerce_item_id).toBeUndefined();
    // template-product-category-field-20261124: the standard category arrives empty, so every product is Uncategorized.
    expect(after.product_category).toMatchObject({ required: 0, label: PRODUCT_CATEGORY_FIELD_INPUT.label });
    expect((await sql<{ n: number }>`select count(*) as n from ec_products where coalesce(product_category, '') <> ''`.execute(db)).rows[0]?.n).toBe(0);
    expect(await pageAddress()).toBe(PAGE_URL_PATTERN);
    // admin-one-store-folder-128: the catalog joins the Store folder; Pages stays inline.
    expect(await groups()).toMatchObject({ products: STORE_FOLDER_GROUP, categories: STORE_FOLDER_GROUP, pages: null });
    expect(await seoFlags()).toMatchObject({ products: 1, categories: 1, pages: 0 });

    // Recorded steps never run again, so an owner's later change stays.
    await sql`update _emdash_collections set url_pattern = null where slug = 'pages'`.execute(db);
    expect(await upgradeStorefront(db)).toEqual([]);
    expect(await pageAddress()).toBeNull();
  });

  // Model a store that never used artwork. Isolate current values from revision-only values.
  const defaultArtLabel = "Placeholder art (optional, used only when Commerce has no image)";
  async function prepareUnusedArtwork() {
    await upgradeStorefront(db, { upgrades: STOREFRONT_UPGRADES.slice(0, 10) });
    await sql`update _emdash_fields set required = 0, label = ${defaultArtLabel}
      where slug = 'visual_label'`.execute(db);
    await sql`update ec_products set visual_label = '   '`.execute(db);
    await sql`update revisions set data = json_remove(data, '$.visual_label') where collection = 'products'`.execute(db);
  }

  it("keeps a merchant's saved artwork even when the field still has its default label", async () => {
    await prepareUnusedArtwork();
    await sql`update ec_products set visual_label = 'Supplier artwork A17' where slug = 'canvas-cap'`.execute(db);
    expect(await upgradeStorefront(db)).toEqual(["011_product_media"]);
    expect((await products()).visual_label).toMatchObject({ required: 0, label: defaultArtLabel });
    expect((await sql`select visual_label from ec_products where slug = 'canvas-cap'`.execute(db)).rows)
      .toEqual([{ visual_label: "Supplier artwork A17" }]);
    expect(await upgradeStorefront(db)).toEqual([]);
  });

  it("keeps artwork saved only in a product draft revision", async () => {
    await prepareUnusedArtwork();
    await sql`insert into revisions (id, collection, entry_id, data)
      select 'art-draft', 'products', id, json_object('visual_label', 'Draft artwork')
      from ec_products where slug = 'canvas-cap'`.execute(db);
    await sql`update ec_products set draft_revision_id = 'art-draft' where slug = 'canvas-cap'`.execute(db);
    expect(await upgradeStorefront(db)).toEqual(["011_product_media"]);
    expect((await products()).visual_label).toMatchObject({ required: 0, label: defaultArtLabel });
    expect((await sql`select json_extract(data, '$.visual_label') as art from revisions where id = 'art-draft'`.execute(db)).rows)
      .toEqual([{ art: "Draft artwork" }]);
  });

  it("removes the empty artwork field on a pre-011 store and keeps its products intact on rerun", async () => {
    await prepareUnusedArtwork();
    const rows = async () => (await sql`select id, title, slug, description from ec_products order by id`.execute(db)).rows;
    const before = await rows();
    expect(before.length).toBeGreaterThan(0);
    expect(await upgradeStorefront(db)).toEqual(["011_product_media"]);
    expect((await products()).visual_label).toBeUndefined();
    expect((await sql`select name from pragma_table_info('ec_products') where name = 'visual_label'`.execute(db)).rows).toEqual([]);
    expect((await products()).image?.required).toBe(0);
    expect(await rows()).toEqual(before);
    expect(await upgradeStorefront(db)).toEqual([]);
    expect((await products()).visual_label).toBeUndefined();
    expect(await rows()).toEqual(before);
  });

  it("lists products and categories in EmDash's sitemap, and keeps an owner's No index and later switch-off (template-store#312)", async () => {
    const seo = async () => Object.fromEntries((await sql<{ slug: string; has_seo: number; supports: string }>`
      select slug, has_seo, supports from _emdash_collections`.execute(db)).rows.map((row) => [row.slug, [row.has_seo, (JSON.parse(row.supports) as string[]).includes("seo")]]));
    const noIndex = async () => (await sql<{ seo_no_index: number }>`select seo_no_index from _emdash_seo`.execute(db)).rows;
    expect(await seo()).toMatchObject({ products: [0, false], categories: [0, false], pages: [0, false] });
    await sql`insert into _emdash_seo (collection, content_id, seo_no_index) select 'products', id, 1 from ec_products limit 1`.execute(db);

    await upgradeStorefront(db);
    // Pages stay out: the homepage is one of them, and /home is not its address.
    expect(await seo()).toMatchObject({ products: [1, true], categories: [1, true], pages: [0, false] });
    expect(await noIndex()).toEqual([{ seo_no_index: 1 }]);

    // The owner turns it off for categories; not even a full rerun turns it back on.
    await new SchemaRegistry(db as never).updateCollection("categories", { hasSeo: false });
    await upgradeStorefront(db, { all: true });
    expect(await seo()).toMatchObject({ products: [1, true], categories: [0, true] });
  });

  it("keeps a folder the owner already gave a collection", async () => {
    await sql`update _emdash_collections set nav_group = 'Catalog' where slug = 'categories'`.execute(db);
    await upgradeStorefront(db);
    expect(await groups()).toMatchObject({ products: STORE_FOLDER_GROUP, categories: "Catalog" });
    // Running it again, as pnpm search:upgrade does, changes nothing.
    await upgradeStorefront(db, { all: true });
    expect(await groups()).toMatchObject({ products: STORE_FOLDER_GROUP, categories: "Catalog" });
  });

  it("keeps the Live or staging choice an older store's owner already saved", async () => {
    const staging = async () => (await sql<{ value: string }>`select value from options where name = 'site:staging'`.execute(db)).rows[0]?.value;
    const options = new OptionsRepository(db as never);
    // The owner pressed Go live before this upgrade ran.
    await options.set("site:staging", false);
    await upgradeStorefront(db);
    expect(await staging()).toBe("false");
    // Switched back to staging, then every step run again (pnpm search:upgrade): still staging.
    await options.set("site:staging", true);
    await upgradeStorefront(db, { all: true });
    expect(await staging()).toBe("true");
    // And Live again stays Live through a full rerun.
    await options.set("site:staging", false);
    await upgradeStorefront(db, { all: true });
    expect(await staging()).toBe("false");
  });

  it("allows the new homepage sections without editing a merchant's active Query card v2", async () => {
    const blocks = new BlockTypeRegistry(db as never);
    const v1 = (await blocks.getBlockType("query_card"))!.versions[0]!;
    await blocks.updateBlockType("query_card", {
      expectedFingerprint: v1.fingerprint,
      fields: [...v1.fields, { slug: "section_name", label: "Section name", type: "string", required: true }],
      breaking: true,
    });
    const custom = await blocks.activateVersion("query_card", 2, v1.fingerprint);

    expect(await upgradeStorefront(db)).toEqual(ALL);
    expect(await recorded()).toEqual(ALL);
    const layout = await new SchemaRegistry(db as never).getField("pages", "layout");
    expect(layout?.validation?.allowedTypes).toEqual(
      expect.arrayContaining(["query_card", "collapsible_section", "spec_table"]),
    );
    expect(await blocks.getBlockType("query_card")).toEqual(custom);
    expect(await upgradeStorefront(db, { all: true })).toEqual(ALL);
    expect(await blocks.getBlockType("query_card")).toEqual(custom);
  });

  it("stops at a failed step without recording it, and the next run starts from that step", async () => {
    const order: string[] = [];
    let fail = true;
    const upgrades = [
      { name: "a", run: async () => { order.push("a"); } },
      { name: "b", run: async () => { order.push("b"); if (fail) throw new Error("D1 was busy"); } },
      { name: "c", run: async () => { order.push("c"); } },
    ];
    await expect(upgradeStorefront(db, { upgrades })).rejects.toThrow("D1 was busy");
    expect(await recorded()).toEqual(["a"]);
    fail = false;
    expect(await upgradeStorefront(db, { upgrades })).toEqual(["b", "c"]);
    expect(order).toEqual(["a", "b", "b", "c"]);
    expect(await recorded()).toEqual(["a", "b", "c"]);
    // pnpm search:upgrade reruns every step to repair a local database.
    expect(await upgradeStorefront(db, { upgrades, all: true })).toEqual(["a", "b", "c"]);
  });

  it("upgrades once per isolate, never fails the request, waits before trying again, and stays off when EmDash migrations are manual", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    await new OptionsRepository(db as never).set("emdash:setup_complete", true);
    const upgrade = storefrontUpgrader(60_000);
    let opened = 0;
    let broken = true;
    const open = async () => {
      opened += 1;
      if (broken) throw new Error("no database yet");
      return db;
    };

    await upgrade(open, { mode: "manual", now: 0 });
    await upgrade(open, { mode: "check", now: 0 });
    expect(opened).toBe(0);

    await expect(upgrade(open, { now: 1_000 })).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    await upgrade(open, { now: 30_000 });
    expect(opened).toBe(1);

    broken = false;
    // Requests that arrive together share one run.
    await Promise.all([upgrade(open, { now: 61_000 }), upgrade(open, { now: 61_000 })]);
    expect(opened).toBe(2);
    expect(await recorded()).toEqual(ALL);
    await upgrade(open, { now: 200_000 });
    expect(opened).toBe(2);
  });

  it("leaves a store EmDash hasn't seeded and nobody has set up until one of them has", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const options = new OptionsRepository(db as never);
    const upgrade = storefrontUpgrader(60_000);
    const open = async () => db;

    expect(await storeIsSetUp(db)).toBe(false);
    await upgrade(open, { now: 0 });
    expect(await recorded()).toBeNull();
    expect((await products()).visual_label?.required).toBe(1);
    // A store EmDash seeded on its first request is ready, even before its owner finishes setup.
    await options.set("emdash:seed_complete", true);
    await upgrade(open, { now: 30_000 });
    expect(await recorded()).toBeNull();
    expect(await storeIsSetUp(db)).toBe(true);
    await upgrade(open, { now: 60_000 });
    expect(await recorded()).toEqual(ALL);
  });
});

describe("a fresh store from the current seed", () => {
  it("starts with Products and Product categories in the Store folder and SEO enabled, so 006 and 009 have nothing to do", async () => {
    const db = new Kysely<never>({ dialect: createDialect({ url: ":memory:" }) });
    try {
      await runMigrations(db as never);
      await applySeed(db as never, JSON.parse(readFileSync("starter/seed/seed.json", "utf8")), options);
      const rows = (await sql<{ slug: string; nav_group: string | null; has_seo: number }>`
        select slug, nav_group, has_seo from _emdash_collections order by slug`.execute(db)).rows;
      expect(Object.fromEntries(rows.map((row) => [row.slug, row.nav_group]))).toMatchObject({
        products: STORE_FOLDER_GROUP,
        categories: STORE_FOLDER_GROUP,
        pages: null,
      });
      expect(Object.fromEntries(rows.map((row) => [row.slug, row.has_seo]))).toMatchObject({
        products: 1,
        categories: 1,
        pages: 0,
      });
    } finally {
      await db.destroy();
    }
  });

  it("upgrades a persisted on-disk pre-009 store across two startups while preserving products, categories, and settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dinkus-upgrade-009-"));
    const url = `file:${join(dir, "content.db")}`;
    try {
      // Seed an older on-disk store with 001..008 already recorded and merchant state saved.
      const beforeDb = new Kysely<never>({ dialect: createDialect({ url }) });
      try {
        await runMigrations(beforeDb as never);
        await applySeed(beforeDb as never, JSON.parse(readFileSync("tests/fixtures/seed-before-product-categories.json", "utf8")), options);
        await upgradeStorefront(beforeDb, { upgrades: STOREFRONT_UPGRADES.slice(0, 8) });
        const opts = new OptionsRepository(beforeDb as never);
        await opts.set("emdash:setup_complete", true);
        await opts.set("site:staging", false);
        const beforeSeo = (await sql<{ slug: string; has_seo: number }>`
          select slug, has_seo from _emdash_collections where slug in ('products', 'categories') order by slug`.execute(beforeDb)).rows;
        expect(beforeSeo).toEqual([
          { slug: "categories", has_seo: 0 },
          { slug: "products", has_seo: 0 },
        ]);
      } finally {
        await beforeDb.destroy();
      }

      // First startup on the new code runs steps 009 onward and keeps persisted rows + settings.
      const startup1 = new Kysely<never>({ dialect: createDialect({ url }) });
      let productSlugsBefore: string[];
      try {
        productSlugsBefore = (await sql<{ slug: string }>`select slug from ec_products where status = 'published' order by slug`.execute(startup1)).rows.map((r) => r.slug);
        expect(productSlugsBefore.length).toBeGreaterThan(0);
        expect(await upgradeStorefront(startup1)).toEqual(["009_collection_seo", "010_homepage_section_blocks", "011_product_media"]);
        const afterSeo = (await sql<{ slug: string; has_seo: number; routable: number }>`
          select slug, has_seo, routable from _emdash_collections where slug in ('products', 'categories') order by slug`.execute(startup1)).rows;
        expect(afterSeo).toEqual([
          { slug: "categories", has_seo: 1, routable: 1 },
          { slug: "products", has_seo: 1, routable: 1 },
        ]);
        const productSlugsAfter = (await sql<{ slug: string }>`select slug from ec_products where status = 'published' order by slug`.execute(startup1)).rows.map((r) => r.slug);
        expect(productSlugsAfter).toEqual(productSlugsBefore);
        expect(await new OptionsRepository(startup1 as never).get("site:staging")).toBe(false);
      } finally {
        await startup1.destroy();
      }

      // Second startup on the same persisted DB is a strict no-op.
      const startup2 = new Kysely<never>({ dialect: createDialect({ url }) });
      try {
        expect(await upgradeStorefront(startup2)).toEqual([]);
        const productSlugsReopen = (await sql<{ slug: string }>`select slug from ec_products where status = 'published' order by slug`.execute(startup2)).rows.map((r) => r.slug);
        expect(productSlugsReopen).toEqual(productSlugsBefore);
        expect(await new OptionsRepository(startup2 as never).get("site:staging")).toBe(false);
      } finally {
        await startup2.destroy();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds homepage section block types and query_card heading while preserving custom allowedTypes and saved page layouts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dinkus-upgrade-010-"));
    const url = `file:${join(dir, "content.db")}`;
    const legacyLayout = [
      { _type: "home_opener", _version: 1, _key: "legacy-opener", headline: "Original opener" },
      { _type: "query_card", _version: 1, _key: "legacy-query", source: "pages", limit: 2 },
    ];
    try {
      const beforeDb = new Kysely<never>({ dialect: createDialect({ url }) });
      try {
        await runMigrations(beforeDb as never);
        await applySeed(beforeDb as never, JSON.parse(readFileSync("tests/fixtures/seed-before-product-categories.json", "utf8")), options);
        await new BlockTypeRegistry(beforeDb as never).createBlockType({
          slug: "merchant_custom",
          label: "Merchant custom",
          category: "Content",
          fields: [{ slug: "title", label: "Title", type: "string" }],
        });
        const registry = new SchemaRegistry(beforeDb as never);
        const beforeLayout = await registry.getField("pages", "layout");
        await registry.updateField("pages", "layout", {
          validation: {
            ...beforeLayout!.validation,
            allowedTypes: [...(beforeLayout!.validation!.allowedTypes as string[]), "merchant_custom"],
            maxItems: 42,
          },
        });
        await sql`
          insert into ec_pages (id, slug, status, title, layout, locale)
          values ('legacy-home-010', 'legacy-home-010', 'published', 'Legacy Home', ${JSON.stringify(legacyLayout)}, 'en')
        `.execute(beforeDb);
      } finally {
        await beforeDb.destroy();
      }

      const startup1 = new Kysely<never>({ dialect: createDialect({ url }) });
      const extendedLayout = [
        ...legacyLayout,
        { _type: "query_card", _version: 1, _key: "headed-query", heading: "Featured notes", source: "pages", limit: 1 },
        { _type: "collapsible_section", _version: 1, _key: "faq-010", heading: "Care instructions", open_by_default: false },
        { _type: "spec_table", _version: 1, _key: "specs-010", heading: "Materials", rows: [{ label: "Weight", value: "240g" }] },
      ];
      try {
        expect(await upgradeStorefront(startup1)).toEqual(ALL);
        const registry = new SchemaRegistry(startup1 as never);
        const afterLayout = await registry.getField("pages", "layout");
        expect(afterLayout?.validation?.allowedTypes).toEqual(
          expect.arrayContaining(["home_opener", "rich_text", "query_card", "merchant_custom", "collapsible_section", "spec_table"]),
        );
        expect(afterLayout?.validation?.maxItems).toBe(42);
        const qRow = (await sql<{ current_version: number; fields: string }>`
          select t.current_version, v.fields
          from _emdash_block_types t
          join _emdash_block_type_versions v on v.block_type_id = t.id and v.version = t.current_version
          where t.slug = 'query_card'
        `.execute(startup1)).rows[0]!;
        expect(qRow.current_version).toBe(1);
        const qFields = JSON.parse(qRow.fields) as Array<{ slug: string; type: string; required?: boolean }>;
        expect(qFields.find((f) => f.slug === "heading")).toMatchObject({ slug: "heading", type: "string" });

        // Existing saved page layout (including heading-less query_card v1) survives verbatim.
        const savedBefore = (await sql<{ layout: string }>`select layout from ec_pages where id = 'legacy-home-010'`.execute(startup1)).rows[0]!;
        expect(JSON.parse(savedBefore.layout)).toEqual(legacyLayout);

        // Updated layout using heading-less legacy query_card, headed query_card, collapsible_section, and spec_table persists cleanly.
        const allowed = new Set(afterLayout!.validation!.allowedTypes as string[]);
        expect(extendedLayout.every((block) => allowed.has(block._type))).toBe(true);
        await sql`update ec_pages set layout = ${JSON.stringify(extendedLayout)} where id = 'legacy-home-010'`.execute(startup1);
        expect(await upgradeStorefront(startup1, { all: true })).toEqual(ALL);
        const qRowAgain = (await sql<{ fields: string }>`
          select v.fields
          from _emdash_block_types t
          join _emdash_block_type_versions v on v.block_type_id = t.id and v.version = 1
          where t.slug = 'query_card'
        `.execute(startup1)).rows[0]!;
        expect((JSON.parse(qRowAgain.fields) as Array<{ slug: string }>).filter((f) => f.slug === "heading")).toHaveLength(1);
      } finally {
        await startup1.destroy();
      }

      const startup2 = new Kysely<never>({ dialect: createDialect({ url }) });
      try {
        expect(await upgradeStorefront(startup2)).toEqual([]);
        const savedAfter = (await sql<{ layout: string }>`select layout from ec_pages where id = 'legacy-home-010'`.execute(startup2)).rows[0]!;
        expect(JSON.parse(savedAfter.layout)).toEqual(extendedLayout);
      } finally {
        await startup2.destroy();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
