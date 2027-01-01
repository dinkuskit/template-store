import { readFileSync } from "node:fs";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { applySeed } from "emdash/seed";
import { Kysely, sql } from "kysely";
import { upgradeStorefrontProductMedia } from "../../starter/src/features/store-shell/product-schema-upgrade.js";
import { expect, it } from "vitest";

it("adds Store hero to the library without changing a store's existing layout or pages", async () => {
  const db = new Kysely<never>({ dialect: createDialect({ url: ":memory:" }) });
  const seed = (path: string) => applySeed(db as never, JSON.parse(readFileSync(path, "utf8")), {
    onConflict: "skip", includeContent: true, skipMediaDownload: true,
  });
  const pages = async () => (await sql<{ layout: string }>`select * from ec_pages order by id`.execute(db)).rows;
  const layout = async () => (await sql`
    select f.validation from _emdash_fields f join _emdash_collections c on c.id = f.collection_id
    where c.slug = 'pages' and f.slug = 'layout'
  `.execute(db)).rows;
  try {
    await runMigrations(db as never);
    await seed("tests/fixtures/seed-before-product-categories.json");
    const original = await pages();
    const allowed = await layout();
    expect(original.some(({ layout }) => layout?.includes("home_opener"))).toBe(true);
    expect(allowed).toHaveLength(1);

    await upgradeStorefrontProductMedia(db);
    await seed("starter/seed/seed.json");
    const heroes = await sql`select slug from _emdash_block_types where slug in ('home_opener', 'store_hero')`.execute(db);
    expect(heroes.rows).toHaveLength(2);
    expect(await layout()).toEqual(allowed);
    expect(await pages()).toEqual(original);
  } finally {
    await db.destroy();
  }
});
