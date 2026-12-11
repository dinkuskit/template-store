import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Kysely, sql } from "kysely";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { applySeed } from "emdash/seed";

const { readReferences, requestContext } = vi.hoisted(() => ({
  readReferences: vi.fn(),
  requestContext: vi.fn<() => { editMode?: boolean; preview?: { collection: string; id: string } } | undefined>(() => undefined),
}));
vi.mock("emdash", () => ({
  getEmDashReferences: readReferences,
  getRequestContext: requestContext,
}));

import { buildMerchCollections } from "../../src/features/store-shell/merch-catalog.js";
import { hydrateProductCollectionMembership } from "../../src/features/store-shell/product-routes.js";

afterEach(() => {
  requestContext.mockReset().mockReturnValue(undefined);
});

it("follows a reference cursor even when no public categories resolved on the first page", async () => {
  const product = { id: "camp-mug", data: { title: "Camp mug" } };
  readReferences.mockReset()
    .mockResolvedValueOnce({ entries: [], nextCursor: "next" })
    .mockResolvedValueOnce({ entries: [{ id: "camp-kitchen" }] });

  expect(await hydrateProductCollectionMembership([product])).toEqual([
    { ...product, data: { ...product.data, categories: ["camp-kitchen"] } },
  ]);
  expect(readReferences.mock.calls).toEqual([
    ["products", "camp-mug", "categories", { cursor: undefined }],
    ["products", "camp-mug", "categories", { cursor: "next" }],
  ]);
});

it("reads only the selected product for a detail view, without dropping other catalog records", async () => {
  const mug = { id: "camp-mug", data: { title: "Camp mug" } };
  const pouch = { id: "trail-pouch", data: { title: "Trail pouch" } };
  const entries = [mug, pouch];
  const select = (id: string) => id === mug.id;
  readReferences.mockReset().mockImplementation(async (_collection, id, _field, { cursor }) => {
    if (id === pouch.id) return { entries: [{ id: "trail-bags" }] };
    return cursor ? { entries: [{ id: "camp-kitchen" }] } : { entries: [], nextCursor: "next" };
  });

  const [selected, sibling] = await hydrateProductCollectionMembership(entries, select);
  expect(readReferences.mock.calls).toEqual([
    ["products", "camp-mug", "categories", { cursor: undefined }],
    ["products", "camp-mug", "categories", { cursor: "next" }],
  ]);
  expect(selected).toEqual({ ...mug, data: { ...mug.data, categories: ["camp-kitchen"] } });
  expect(sibling).toBe(pouch);

  readReferences.mockClear();
  expect(await hydrateProductCollectionMembership(entries, () => false)).toEqual(entries);
  expect(readReferences).not.toHaveBeenCalled();
});

it("does not repeat a category or follow the same cursor twice", async () => {
  readReferences.mockReset()
    .mockResolvedValueOnce({ entries: [{ id: "camp-kitchen" }], nextCursor: "next" })
    .mockResolvedValueOnce({ entries: [{ id: "camp-kitchen" }], nextCursor: "next" });

  const [product] = await hydrateProductCollectionMembership([{ id: "camp-mug", data: {} }]);
  expect(product?.data).toEqual({ categories: ["camp-kitchen"] });
  expect(readReferences).toHaveBeenCalledTimes(2);
});

describe("batched SSR product-to-category hydration", () => {
  async function createTrackedDb() {
    const queries: string[] = [];
    const db = new Kysely<never>({
      dialect: createDialect({ url: ":memory:" }),
      log(event) {
        if (event.level === "query") queries.push(event.query.sql);
      },
    });
    await runMigrations(db as never);
    return { db, queries };
  }

  async function seedCatalog(db: Kysely<never>, productCount: number) {
    const now = "2026-12-01T00:00:00.000Z";
    const relationId = "rel_product_categories";
    const unrelatedRelationId = "rel_related_products";
    await sql`
      insert into _emdash_relations (
        id, slug, parent_collection, child_collection, parent_label, child_label, created_at, updated_at
      ) values
        (${relationId}, 'product_categories', 'categories', 'products', 'Products', 'Categories', ${now}, ${now}),
        (${unrelatedRelationId}, 'related_products', 'products', 'products', 'Related', 'Related', ${now}, ${now})
    `.execute(db);

    const publishedCategories = [
      { id: "tees", data: { title: "Tees", translationGroup: "tg_cat_tees" } },
      { id: "hats", data: { title: "Hats", translationGroup: "tg_cat_hats" } },
      { id: "empty-category", data: { title: "Empty Category", translationGroup: "tg_cat_empty" } },
    ];
    const draftCategoryGroup = "tg_cat_draft";
    const deletedCategoryGroup = "tg_cat_deleted";

    const products: Array<{ id: string; data: Record<string, unknown> }> = [];
    const expectedByProduct = new Map<string, string[]>();
    let edgeCounter = 0;
    const addEdge = async (relId: string, parentGroup: string, childGroup: string, sortOrder: number) => {
      edgeCounter += 1;
      const edgeId = `edge_${String(edgeCounter).padStart(4, "0")}`;
      await sql`
        insert into _emdash_content_references (id, relation_id, parent_group, child_group, sort_order, created_at)
        values (${edgeId}, ${relId}, ${parentGroup}, ${childGroup}, ${sortOrder}, ${now})
      `.execute(db);
    };

    for (let index = 1; index <= productCount; index++) {
      const slug = `product-${index}`;
      const group = `tg_prod_${index}`;
      products.push({ id: slug, data: { title: `Product ${index}`, translationGroup: group } });
      const expected: string[] = [];

      if (index % 3 === 1) {
        await addEdge(relationId, "tg_cat_tees", group, index);
        expected.push("tees");
      } else if (index % 3 === 2) {
        await addEdge(relationId, "tg_cat_tees", group, index);
        await addEdge(relationId, "tg_cat_hats", group, index);
        expected.push("tees", "hats");
      }
      // Every third product stays uncategorized (except draft/deleted/unrelated edges below).
      await addEdge(relationId, draftCategoryGroup, group, index);
      await addEdge(relationId, deletedCategoryGroup, group, index);
      await addEdge(unrelatedRelationId, "tg_cat_tees", group, index);

      expectedByProduct.set(slug, expected);
    }

    return { products, publishedCategories, expectedByProduct };
  }

  it("stays O(1) at 1 SQL query whether hydrating 2 products or 25 products across categories", async () => {
    readReferences.mockReset();

    const small = await createTrackedDb();
    const large = await createTrackedDb();
    try {
      const smallCatalog = await seedCatalog(small.db, 2);
      const largeCatalog = await seedCatalog(large.db, 25);

      small.queries.length = 0;
      const hydratedSmall = await hydrateProductCollectionMembership(smallCatalog.products, {
        categories: smallCatalog.publishedCategories,
        db: small.db,
      });
      const smallQueryCount = small.queries.length;

      large.queries.length = 0;
      const hydratedLarge = await hydrateProductCollectionMembership(largeCatalog.products, {
        categories: largeCatalog.publishedCategories,
        db: large.db,
      });
      const largeQueryCount = large.queries.length;

      // Query count stays constant O(1) as product count scales from 2 to 25.
      expect(smallQueryCount).toBe(1);
      expect(largeQueryCount).toBe(1);
      expect(readReferences).not.toHaveBeenCalled();

      for (const product of hydratedSmall) {
        expect(product.data.categories).toEqual(smallCatalog.expectedByProduct.get(product.id));
      }
      for (const product of hydratedLarge) {
        expect(product.data.categories).toEqual(largeCatalog.expectedByProduct.get(product.id));
      }

      // Empty published categories remain present with 0 items; draft/deleted categories never leak.
      const collections = buildMerchCollections(hydratedLarge, largeCatalog.publishedCategories);
      expect(collections.map((group) => group.slug)).toEqual(["empty-category", "hats", "tees"]);
      expect(collections.find((group) => group.slug === "empty-category")?.items).toEqual([]);
      expect(collections.find((group) => group.slug === "hats")?.items.map((item) => item.id)).toEqual(
        largeCatalog.products.filter((p) => largeCatalog.expectedByProduct.get(p.id)?.includes("hats")).map((p) => p.id),
      );
      expect(collections.find((group) => group.slug === "tees")?.items.map((item) => item.id)).toEqual(
        largeCatalog.products.filter((p) => largeCatalog.expectedByProduct.get(p.id)?.includes("tees")).map((p) => p.id),
      );
    } finally {
      await small.db.destroy();
      await large.db.destroy();
    }
  });

  it("stays O(1) at 1 filtered SQL query on single-category pages for 2 vs 25 products", async () => {
    readReferences.mockReset();

    const small = await createTrackedDb();
    const large = await createTrackedDb();
    try {
      const smallCatalog = await seedCatalog(small.db, 2);
      const largeCatalog = await seedCatalog(large.db, 25);
      const hatsSmall = smallCatalog.publishedCategories.find((c) => c.id === "hats")!;
      const hatsLarge = largeCatalog.publishedCategories.find((c) => c.id === "hats")!;

      small.queries.length = 0;
      const hydratedSmall = await hydrateProductCollectionMembership(smallCatalog.products, {
        categories: [hatsSmall],
        db: small.db,
      });
      const smallQueries = [...small.queries];

      large.queries.length = 0;
      const hydratedLarge = await hydrateProductCollectionMembership(largeCatalog.products, {
        categories: [hatsLarge],
        db: large.db,
      });
      const largeQueries = [...large.queries];

      expect(smallQueries).toHaveLength(1);
      expect(largeQueries).toHaveLength(1);
      expect(largeQueries[0]).toContain("cr.parent_group =");
      expect(readReferences).not.toHaveBeenCalled();

      expect(hydratedSmall.filter((p) => (p.data.categories as string[]).length > 0).map((p) => p.id)).toEqual(["product-2"]);
      expect(hydratedLarge.filter((p) => (p.data.categories as string[]).includes("hats")).map((p) => p.id)).toEqual(
        largeCatalog.products.filter((p) => largeCatalog.expectedByProduct.get(p.id)?.includes("hats")).map((p) => p.id),
      );
      // Products only in other categories receive [] when hydrating a single category page.
      expect(hydratedLarge.find((p) => p.id === "product-1")?.data.categories).toEqual([]);
    } finally {
      await small.db.destroy();
      await large.db.destroy();
    }
  });

  it("matches seeded EmDash product-to-category references from seed/seed.json in 1 SQL query", async () => {
    readReferences.mockReset();
    const { db, queries } = await createTrackedDb();
    try {
      const seed = JSON.parse(readFileSync("seed/seed.json", "utf8"));
      await applySeed(db as never, seed, { includeContent: true, onConflict: "skip", skipMediaDownload: true });

      const productRows = (await sql<{ slug: string; title: string; translation_group: string }>`
        select slug, title, translation_group from ec_products where status = 'published' order by slug asc
      `.execute(db)).rows;
      const categoryRows = (await sql<{ slug: string; title: string; translation_group: string }>`
        select slug, title, translation_group from ec_categories where status = 'published' order by slug asc
      `.execute(db)).rows;

      const productEntries = productRows.map((row) => ({
        id: row.slug,
        data: { title: row.title, translationGroup: row.translation_group },
      }));
      const categoryEntries = categoryRows.map((row) => ({
        id: row.slug,
        data: { title: row.title, translationGroup: row.translation_group },
      }));

      queries.length = 0;
      const hydrated = await hydrateProductCollectionMembership(productEntries, {
        categories: categoryEntries,
        db,
      });

      expect(queries).toHaveLength(1);
      expect(readReferences).not.toHaveBeenCalled();
      expect(Object.fromEntries(hydrated.map((entry) => [entry.id, entry.data.categories]))).toEqual({
        "boxy-tee-preview": ["tees"],
        "canvas-cap": ["hats"],
        "everyday-tee": ["tees"],
        "pullover-hoodie-preview": ["hoodies"],
        "ribbed-beanie-preview": ["hats"],
      });
    } finally {
      await db.destroy();
    }
  });

  it("issues 0 queries when there are no products or no published categories", async () => {
    readReferences.mockReset();
    const { db, queries } = await createTrackedDb();
    try {
      queries.length = 0;
      expect(await hydrateProductCollectionMembership([], {
        categories: [{ id: "hats", data: { title: "Hats", translationGroup: "tg_hats" } }],
        db,
      })).toEqual([]);

      const hydrated = await hydrateProductCollectionMembership(
        [{ id: "canvas-cap", data: { title: "Canvas Cap", translationGroup: "tg_cap" } }],
        { categories: [], db },
      );
      expect(hydrated).toEqual([
        { id: "canvas-cap", data: { title: "Canvas Cap", translationGroup: "tg_cap", categories: [] } },
      ]);
      expect(queries).toHaveLength(0);
      expect(readReferences).not.toHaveBeenCalled();
    } finally {
      await db.destroy();
    }
  });

  it("falls back to getEmDashReferences during edit/preview requests so staged edits stay visible", async () => {
    const { db, queries } = await createTrackedDb();
    try {
      const { products, publishedCategories } = await seedCatalog(db, 2);
      requestContext.mockReturnValue({ editMode: true });
      readReferences.mockReset().mockImplementation(async (_collection, id) => (
        id === "product-1"
          ? { entries: [{ id: "hats" }, { id: "tees" }] }
          : { entries: [{ id: "tees" }] }
      ));

      queries.length = 0;
      const hydrated = await hydrateProductCollectionMembership(products, {
        categories: [publishedCategories.find((c) => c.id === "hats")!],
        db,
      });

      expect(queries).toHaveLength(0);
      expect(readReferences).toHaveBeenCalledTimes(2);
      expect(hydrated.map((entry) => [entry.id, entry.data.categories])).toEqual([
        ["product-1", ["hats"]],
        ["product-2", []],
      ]);
    } finally {
      await db.destroy();
    }
  });

  it("wires storefront SSR routes to avoid N+1 per-product reference loops", () => {
    const home = readFileSync("src/pages/index.astro", "utf8");
    expect(home).not.toContain("hydrateProductCollectionMembership");

    const category = readFileSync("src/pages/categories/[slug].astro", "utf8");
    expect(category).toContain("hydrateProductCollectionMembership(productCollection.entries, { categories: [requestedCategory] })");

    const proof = readFileSync("src/pages/proof.astro", "utf8");
    expect(proof).toContain("hydrateProductCollectionMembership(productCollection.entries, { categories: categoryEntries.entries })");

    const productDetail = readFileSync("src/pages/products/[id].astro", "utf8");
    expect(productDetail).toContain("(id) => productPath(id) === Astro.url.pathname");
  });
});
