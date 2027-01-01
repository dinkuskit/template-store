import { sql, type Kysely } from "kysely";
import { demoProductKind } from "../../../../../starter/src/features/demo-catalog/demo-products.js";
import {
  callCommerceRoute,
  type CommerceSeedRuntime,
} from "../../../../../starter/src/features/demo-catalog/demo-registry-seed.js";
import { DEMO_PRODUCTS, type DemoProductSeed } from "../../../../../starter/src/features/demo-catalog/demo-seed-policy.js";
import { PLAYGROUND_DEMO_MEDIA_ASSETS, type PlaygroundDemoMediaAsset } from "./playground-storage.js";

const PLAYGROUND_MEDIA_AUTHOR_ID = "playground-admin";

const REQUIRED_MEDIA_COLUMNS = [
  "id",
  "filename",
  "mime_type",
  "size",
  "width",
  "height",
  "focal_x",
  "focal_y",
  "alt",
  "caption",
  "storage_key",
  "content_hash",
  "blurhash",
  "dominant_color",
  "status",
  "created_at",
  "author_id",
  "folder_id",
] as const;

const DEMO_MEDIA_BY_KIND = new Map(
  PLAYGROUND_DEMO_MEDIA_ASSETS.filter((asset) => asset.group === "demo").map((asset) => [asset.kind, asset]),
);
const MERCH_MEDIA_BY_KIND = new Map(
  PLAYGROUND_DEMO_MEDIA_ASSETS.filter((asset) => asset.group === "merch").map((asset) => [asset.kind, asset]),
);

const SEEDED_MERCH_PRODUCT_KIND: readonly { slug: string; kind: string }[] = Object.freeze([
  { slug: "everyday-tee", kind: "tee" },
  { slug: "boxy-tee-preview", kind: "tee" },
  { slug: "pullover-hoodie-preview", kind: "hoodie" },
  { slug: "canvas-cap", kind: "cap" },
  { slug: "ribbed-beanie-preview", kind: "beanie" },
]);

export function playgroundMediaForDemoProduct(
  product: Pick<DemoProductSeed, "sku" | "variant">,
): PlaygroundDemoMediaAsset {
  const kind = demoProductKind(product);
  const asset = DEMO_MEDIA_BY_KIND.get(kind);
  if (!asset) {
    throw new Error(`Missing playground media manifest entry for demo product kind "${kind}"`);
  }
  return asset;
}

export function buildEmDashMediaFieldValue(asset: PlaygroundDemoMediaAsset) {
  return {
    provider: "local",
    id: asset.id,
    alt: asset.alt,
    width: asset.width,
    height: asset.height,
    mimeType: asset.contentType,
    filename: asset.filename,
    meta: { storageKey: asset.storageKey },
  };
}

/**
 * Verifies EmDash 1.8.0's `media` table columns before inserting deterministic
 * Playground Media Library records so schema drift fails loudly and early.
 */
async function assertMediaTableSchema(db: Kysely<never>): Promise<void> {
  const info = await sql<{ name: string }>`PRAGMA table_info(media)`.execute(db);
  const columns = new Set(info.rows.map((row) => row.name));
  if (columns.size === 0) {
    throw new Error("EmDash media table does not exist; run migrations before seeding playground media.");
  }
  const missing = REQUIRED_MEDIA_COLUMNS.filter((column) => !columns.has(column));
  if (missing.length > 0) {
    throw new Error(`EmDash media table schema drift: missing column(s) ${missing.join(", ")}`);
  }
}

/**
 * Registers the deterministic Playground product WebP entries into the visitor's
 * `media` table without calling `storage.upload()`. Idempotent on `id`; callers
 * must gate invocation behind the completion marker so visitor deletions stay final.
 */
export async function ensurePlaygroundMediaAssets(db: Kysely<never>): Promise<void> {
  await assertMediaTableSchema(db);
  const now = new Date().toISOString();
  for (const asset of PLAYGROUND_DEMO_MEDIA_ASSETS) {
    await db
      .insertInto("media" as never)
      .values({
        id: asset.id,
        filename: asset.filename,
        mime_type: asset.contentType,
        size: asset.size,
        width: asset.width,
        height: asset.height,
        focal_x: null,
        focal_y: null,
        alt: asset.alt,
        caption: null,
        storage_key: asset.storageKey,
        content_hash: asset.sha256,
        blurhash: null,
        dominant_color: null,
        status: "ready",
        created_at: now,
        author_id: PLAYGROUND_MEDIA_AUTHOR_ID,
        folder_id: null,
      } as never)
      .onConflict((oc) => oc.column("id" as never).doNothing())
      .execute();
  }

  for (const { slug, kind } of SEEDED_MERCH_PRODUCT_KIND) {
    const asset = MERCH_MEDIA_BY_KIND.get(kind);
    if (!asset) continue;
    const fieldValue = JSON.stringify(buildEmDashMediaFieldValue(asset));
    await sql`
      UPDATE ec_products
      SET image = ${fieldValue}
      WHERE slug = ${slug} AND deleted_at IS NULL AND image IS NULL
    `.execute(db);
  }
}

/**
 * Links each seeded Commerce demo product (and its `ec_products` CMS entry when
 * null) to its deterministic Media Library item via Commerce `op: "media"`.
 * Only runs before the completion marker commits; retries heal interrupted runs
 * where `op: "create"` succeeded before `op: "media"`.
 */
export async function linkPlaygroundDemoProductMedia(
  db: Kysely<never>,
  runtime: CommerceSeedRuntime,
  pluginId: string,
  origin: string,
  skus: ReadonlyMap<string, string>,
  createdSkus: ReadonlySet<string>,
): Promise<void> {
  await Promise.all(
    DEMO_PRODUCTS.map(async (product) => {
      const asset = playgroundMediaForDemoProduct(product);
      const slug = `demo-${demoProductKind(product)}`;
      const fieldValue = JSON.stringify(buildEmDashMediaFieldValue(asset));
      await sql`
        UPDATE ec_products
        SET image = ${fieldValue}
        WHERE slug = ${slug} AND deleted_at IS NULL AND image IS NULL
      `.execute(db);

      const catalogItemId = skus.get(product.sku.toUpperCase());
      if (!catalogItemId) return;

      let shouldLink = createdSkus.has(product.sku);
      if (!shouldLink) {
        const current = await callCommerceRoute<{ media?: { image?: unknown } }>(
          runtime,
          pluginId,
          origin,
          "catalog",
          { op: "get", catalogItemId },
        ).catch(() => null);
        if (current?.media !== undefined && current.media.image === null) {
          shouldLink = true;
        }
      }
      if (shouldLink) {
        await callCommerceRoute(runtime, pluginId, origin, "catalog", {
          op: "media",
          catalogItemId,
          image: asset.id,
          gallery: [],
        });
      }
    }),
  );
}
