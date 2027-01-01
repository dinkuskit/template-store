import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dev } from "astro";
import { ContentRepository, OptionsRepository, RevisionRepository, SchemaRegistry } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { applySeed, type SeedFile } from "emdash/seed";
import { LocalStorage } from "emdash/storage/local";
import { Kysely, sql } from "kysely";
import { expect, it, vi } from "vitest";
import {
  STOREFRONT_UPGRADES,
  STOREFRONT_UPGRADES_OPTION,
  upgradeStorefront,
} from "../../starter/src/features/store-shell/storefront-upgrades.js";

const defaultLabel = "Placeholder art (optional, used only when Commerce has no image)";
const previous = STOREFRONT_UPGRADES.slice(0, 10);
const previousNames = previous.map(({ name }) => name);
const recorded = (db: Kysely<never>) => new OptionsRepository(db as never).get(STOREFRONT_UPGRADES_OPTION);

async function seedPre011(db: Kysely<never>, uploads: string) {
  await runMigrations(db as never);
  const seed: SeedFile = JSON.parse(readFileSync("tests/fixtures/seed-before-product-categories.json", "utf8"));
  const fields = seed.collections!.find(({ slug }) => slug === "products")!.fields;
  Object.assign(fields.find(({ slug }) => slug === "visual_label")!, { label: defaultLabel, required: false });
  // This merchant added an image field before the template supplied one.
  fields.push({ slug: "image", type: "image", label: "Supplier photo" });
  for (const product of seed.content!.products) {
    product.data.visual_label = product.slug === "everyday-tee" ? "Supplier artwork A17" : "";
    if (product.slug === "ribbed-beanie-preview") {
      product.data.image = { $media: { file: "merch/beanie.svg", alt: "Supplier beanie" } };
    }
  }
  // Query Cards read the URL from a published entry in their source collection.
  seed.collections!.push({ slug: "notices", label: "Notices", fields: [
    { slug: "title", label: "Title", type: "string" }, { slug: "image", label: "Image URL", type: "string" },
  ] });
  seed.content!.notices = [{ id: "cap", slug: "cap", status: "published", data: { title: "Cap notice", image: "/merch/cap.svg" } }];
  seed.content!.pages.push({ id: "lookbook", slug: "lookbook", status: "published", data: {
    title: "Lookbook", layout: [{ _type: "query_card", _version: 1, _key: "caps", source: "notices", limit: 1 }],
  } });
  await applySeed(db as never, seed, {
    includeContent: true, mediaBasePath: resolve("starter/seed"),
    storage: new LocalStorage({ directory: uploads, baseUrl: "/_emdash/api/media/file" }),
  });
  await upgradeStorefront(db, { upgrades: previous });
  const options = new OptionsRepository(db as never);
  await options.set("emdash:setup_complete", true);
  await options.set("emdash:seed_complete", true);
  await options.set("site:staging", false);

  const content = new ContentRepository(db as never);
  const revisions = new RevisionRepository(db as never);
  const tee = await content.findBySlug("products", "everyday-tee");
  await revisions.create({
    collection: "products", entryId: tee!.id, data: { ...tee!.data, visual_label: "Archived artwork A16" },
  });
  const boxy = await content.findBySlug("products", "boxy-tee-preview");
  const draft = await revisions.create({
    collection: "products", entryId: boxy!.id, data: { ...boxy!.data, title: "Unpublished title", visual_label: "Draft artwork B24" },
  });
  await content.setDraftRevision("products", boxy!.id, draft.id);
}

// Compare the stored values, revision pointers and complete snapshots, not just the public projection.
async function snapshot(db: Kysely<never>) {
  const products = (await sql<{ slug: string; title: string; visual_label: string; storage_key: string | null }>`
    select p.id, p.slug, p.title, p.visual_label, p.image, p.live_revision_id, p.draft_revision_id, m.storage_key,
      json_extract(live.data, '$.visual_label') as published, json_extract(draft.data, '$.visual_label') as draft
    from ec_products p join revisions live on live.id = p.live_revision_id
    left join revisions draft on draft.id = p.draft_revision_id
    left join media m on m.id = json_extract(p.image, '$.id') and m.status = 'ready'
    where p.status = 'published' order by p.slug`.execute(db)).rows;
  const revisions = (await sql<{ id: string; data: string }>`
    select id, entry_id, data from revisions where collection = 'products' order by id`.execute(db)).rows;
  return { products, revisions };
}

async function loadStorefront(url: string, dir: string, products: Awaited<ReturnType<typeof snapshot>>["products"]) {
  // Astro otherwise skips installing its HTTP handlers inside Vitest. The development
  // profile serves the historical sample slugs without creating a fresh demo catalog.
  vi.stubEnv("VITEST", undefined);
  vi.stubEnv("ASTRO_TELEMETRY_DISABLED", "1");
  vi.stubEnv("DINKUS_TEMPLATE_DB_URL", url);
  vi.stubEnv("DINKUS_TEMPLATE_UPLOADS_DIR", join(dir, "uploads"));
  vi.stubEnv("DINKUS_STOREFRONT_PROFILE", "development");
  vi.stubEnv("DINKUS_PAIRED_COMMERCE_DIR", "");
  vi.stubEnv("DINKUS_VERIFY_SYSTEM_FONTS", "1");
  vi.stubEnv("EMDASH_MIGRATIONS_MODE", "auto");
  const server = await dev({
    configFile: "apps/proof/astro.config.mjs", server: { host: "127.0.0.1", port: 0 }, logLevel: "error",
    cacheDir: join(dir, "astro-cache"), vite: { cacheDir: join(dir, "vite-cache") },
  });
  try {
    const get = async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${server.address.port}${path}`, { redirect: "manual" });
      expect(response.status, path).toBe(200);
      return response.text();
    };
    for (const product of products) {
      const page = await get(`/products/${product.slug}`);
      expect(page).toContain(`data-product-page="${product.slug}"`);
      expect(page).toContain(product.title);
      expect(page).not.toMatch(/Supplier artwork A17|Archived artwork A16|Draft artwork B24|Unpublished title/);
      if (product.slug === "ribbed-beanie-preview") {
        expect(product.storage_key).toBeTruthy();
        const src = `/_emdash/api/media/file/${product.storage_key}`;
        expect(page).toContain(`src="${src}"`);
        expect(page).toContain('alt="Supplier beanie"');
        expect(await get(src)).toContain("<svg");
      } else {
        expect(page).toContain("No image");
      }
    }
    const lookbook = await get("/lookbook");
    expect(lookbook).toContain('data-dinkus-block="query-card"');
    expect(lookbook).toContain('src="/merch/cap.svg"');
    expect(await get("/merch/cap.svg")).toContain("<svg");
  } finally {
    await server.stop();
  }
}

it("serves a pre-011 SQLite store after upgrading, preserving artwork, drafts, Media and saved Query Card URLs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "store-pre-011-"));
  const url = `file:${join(dir, "content.db")}`;
  const open = () => new Kysely<never>({ dialect: createDialect({ url }) });
  try {
    const original = open();
    let before;
    try {
      await seedPre011(original, join(dir, "uploads"));
      expect(await recorded(original)).toEqual(previousNames);
      before = await snapshot(original);
      expect(before.products).toHaveLength(5);
      expect(before.products).toEqual(expect.arrayContaining([
        expect.objectContaining({ slug: "everyday-tee", visual_label: "Supplier artwork A17", published: "Supplier artwork A17", draft: null }),
        expect.objectContaining({ slug: "boxy-tee-preview", visual_label: "", published: "", draft: "Draft artwork B24" }),
        expect.objectContaining({ slug: "canvas-cap", visual_label: "", published: "", draft: null }),
      ]));
      expect(before.revisions.map(({ data }) => JSON.parse(data).visual_label)).toContain("Archived artwork A16");
    } finally {
      await original.destroy();
    }

    // The first startup runs 011 through the real starter middleware, without a re-seed.
    await loadStorefront(url, dir, before.products);

    const reopened = open();
    try {
      expect(await recorded(reopened)).toEqual([...previousNames, "011_product_media"]);
      const schema = new SchemaRegistry(reopened as never);
      expect(await schema.getField("products", "visual_label")).toMatchObject({ label: defaultLabel, required: false });
      expect(await schema.getField("products", "image")).toMatchObject({ label: "Supplier photo", type: "image" });
      expect(await snapshot(reopened)).toEqual(before);
      expect(await upgradeStorefront(reopened)).toEqual([]);
      expect(await snapshot(reopened)).toEqual(before);
    } finally {
      await reopened.destroy();
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
