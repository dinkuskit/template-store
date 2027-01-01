import { BlockTypeRegistry, SchemaRegistry, type ApplySeedBlockTypeInput, type CreateFieldInput } from "emdash";
import { sql, type Kysely } from "kysely";

/** Product fields added after first setup; they mirror seed/seed.json (template-rich-product-page-20261027). */
export const ADDED_PRODUCT_FIELDS: readonly CreateFieldInput[] = [
  { slug: "summary", label: "Summary (shown beside the price)", type: "portableText", searchable: true },
  {
    slug: "details",
    label: "Product details (sections below the price)",
    type: "blocks",
    validation: { allowedTypes: ["collapsible_section", "spec_table", "rich_text"], maxItems: 30 },
  },
];

/** Block types the details field allows that an older seed never made; they mirror seed/seed.json. */
export const ADDED_PRODUCT_BLOCK_TYPES: readonly ApplySeedBlockTypeInput[] = [
  {
    slug: "collapsible_section",
    label: "Collapsible section",
    category: "Content",
    currentVersion: 1,
    versions: [{
      version: 1,
      fields: [
        { slug: "heading", label: "Heading", type: "string", required: true },
        { slug: "content", label: "Content", type: "portableText" },
        { slug: "open_by_default", label: "Open by default", type: "boolean" },
      ],
    }],
  },
  {
    slug: "spec_table",
    label: "Specification table",
    category: "Content",
    currentVersion: 1,
    versions: [{
      version: 1,
      fields: [
        { slug: "heading", label: "Heading", type: "string" },
        {
          slug: "rows",
          label: "Rows",
          type: "repeater",
          validation: {
            subFields: [
              { slug: "label", label: "Label", type: "string", required: true },
              { slug: "value", label: "Value", type: "string", required: true },
            ],
          },
        },
      ],
    }],
  },
];

/** Add rich product fields and their block types without re-seeding existing stores. */
export async function ensureStorefrontProductFields(db: unknown): Promise<void> {
  const kyselyDb = db as Kysely<never>;
  const registry = new SchemaRegistry(kyselyDb as never);
  if (!(await registry.getCollection("products"))) return;
  const blockTypes = new BlockTypeRegistry(kyselyDb as never);
  for (const blockType of ADDED_PRODUCT_BLOCK_TYPES) await blockTypes.applySeedBlockType(blockType, "skip");
  for (const field of ADDED_PRODUCT_FIELDS) {
    if (!(await registry.getField("products", field.slug))) await registry.createField("products", field);
  }
}

/** Step 011 also runs for stores that already recorded the earlier product-field upgrade. */
export async function upgradeStorefrontProductMedia(db: unknown): Promise<void> {
  const registry = new SchemaRegistry(db as never);
  if (!(await registry.getCollection("products"))) return;
  if (!(await registry.getField("products", "image"))) {
    await registry.createField("products", { slug: "image", label: "Editorial image", type: "image" });
  }
  const legacy = await registry.getField("products", "visual_label");
  if (!legacy || legacy.type !== "string") return;
  if (legacy.label === "Illustration style (TEE, HOODIE, CAP, or BEANIE)" ||
      legacy.label === "Placeholder art (optional, used only when Commerce has no image)") {
    // The default label doesn't imply the field is unused. Include trashed products,
    // drafts and historical snapshots; an unreadable snapshot also blocks deletion.
    const saved = await sql`
      select 1 from ec_products where trim(coalesce(visual_label, '')) <> ''
      union all
      select 1 from revisions where collection = 'products' and case
        when json_valid(data) then trim(coalesce(json_extract(data, '$.visual_label'), '')) <> ''
        else 1 end
      limit 1`.execute(db as Kysely<never>);
    if (!saved.rows.length) {
      await registry.deleteField("products", legacy.slug);
      return;
    }
  }
  if (legacy.required) {
    // Keep populated or renamed fields optional. EmDash's schema API cannot relax required.
    await sql`update _emdash_fields set required = 0 where id = ${legacy.id}`.execute(db as Kysely<never>);
  }
}

/** Each product's one standard category; it mirrors seed/seed.json (template-product-category-field-20261124). */
export const PRODUCT_CATEGORY_FIELD_INPUT: CreateFieldInput = {
  slug: "product_category",
  label: "Standard category: a Shopify category id such as aa-2-17, or leave empty (for Google, Meta and tax)",
  type: "string",
  translatable: false,
  validation: { maxLength: 64, pattern: "^$|^[a-z]{2}(-[0-9]{1,4}){0,10}$" },
};

/**
 * Gives a store set up from an older seed the standard category field, empty,
 * so every product starts Uncategorized until the owner picks one. A store
 * without products, or with the field already, is not changed.
 */
export async function ensureStorefrontProductCategory(db: unknown): Promise<void> {
  const registry = new SchemaRegistry(db as never);
  if (!(await registry.getCollection("products"))) return;
  if (!(await registry.getField("products", PRODUCT_CATEGORY_FIELD_INPUT.slug))) {
    await registry.createField("products", PRODUCT_CATEGORY_FIELD_INPUT);
  }
}

/** The category field that lists its products; it mirrors seed/seed.json (template-store#118). */
export const CATEGORY_PRODUCTS_FIELD: CreateFieldInput = {
  slug: "products",
  label: "Products in this category",
  type: "reference",
  validation: { relation: "product_categories", relationSide: "parent" },
};

/**
 * Gives a store set up before template-store#118 its category editor's
 * "Products in this category" list, through the product_categories relation
 * the store already has, so existing product links show at once. A skip
 * re-seed never adds it. The collection's own label is left alone, as #118
 * left it; a store without the categories collection or the relation, or with
 * the field already, is not changed. Neither is one whose categories already
 * have another field picking products through the relation, since EmDash lets
 * only one field view a relation from each end.
 *
 * The field is stored with the collection it lists, which EmDash's seed and its
 * schema API both work out from the relation. The editor's product list and the
 * site's reference reads skip a reference field without it.
 */
export async function ensureStorefrontCategoryProducts(db: unknown): Promise<void> {
  const kyselyDb = db as Kysely<never>;
  const registry = new SchemaRegistry(kyselyDb as never);
  const categories = await registry.getCollectionWithFields("categories");
  if (!categories || categories.fields.some((field) => field.slug === CATEGORY_PRODUCTS_FIELD.slug)) return;
  const relationSlug = CATEGORY_PRODUCTS_FIELD.validation!.relation;
  const relation = (await sql<{ child_collection: string }>`
    select child_collection from _emdash_relations
    where slug = ${relationSlug} and parent_collection = 'categories'`.execute(kyselyDb)).rows[0];
  if (!relation) return;
  const picked = categories.fields.some((field) => field.type === "reference"
    && field.validation?.relation === relationSlug && field.validation?.relationSide !== "child");
  if (picked) return;
  await registry.createField("categories", {
    ...CATEGORY_PRODUCTS_FIELD,
    validation: { ...CATEGORY_PRODUCTS_FIELD.validation, targetCollection: relation.child_collection },
  });
}

/** The address of a published CMS page, matching src/pages/[slug].astro and seed/seed.json. */
export const PAGE_URL_PATTERN = "/{slug}";

/**
 * Gives an older store's Pages their storefront address, so the admin links to
 * each page and EmDash adds a redirect when a page's slug changes
 * (template-cms-pages-and-redirects-20261027). An address the owner already set is kept.
 */
export async function ensureStorefrontPageAddresses(db: unknown): Promise<void> {
  const registry = new SchemaRegistry(db as never);
  const pages = await registry.getCollection("pages");
  if (pages && !pages.urlPattern) await registry.updateCollection("pages", { urlPattern: PAGE_URL_PATTERN });
}

/** The products field older seeds made for the Commerce product a page sells (template-no-commerce-box-20261029). */
export const COMMERCE_PRODUCT_FIELD = "commerce_item_id";

/**
 * Takes the Commerce product box off a store set up from an older seed. Commerce
 * holds which page sells which product (template-no-commerce-box-20261029), and
 * the store no longer reads the field at all (template-drop-older-store-box-20261101),
 * so the field goes whatever it still says. A store without the field is not changed.
 */
export async function removeStorefrontCommerceBox(db: unknown): Promise<void> {
  const registry = new SchemaRegistry(db as never);
  if (!(await registry.getCollection("products")) || !(await registry.getField("products", COMMERCE_PRODUCT_FIELD))) return;
  await registry.deleteField("products", COMMERCE_PRODUCT_FIELD);
}

/** The admin sidebar folder the store's catalog shares with DinkusKit's plugin pages (admin-one-store-folder-128 in dinkuskit/dinkuskit). */
export const STORE_FOLDER_GROUP = "Store";
/** The collections the template puts in that folder, matching seed/seed.json. */
export const STORE_FOLDER_COLLECTIONS = ["products", "categories"] as const;

/**
 * Puts an older store's Products and Product categories in the Store sidebar
 * folder, where Commerce, Payments and Ship put their pages. A collection the
 * owner already placed in a folder keeps it; re-running changes nothing.
 */
export async function ensureStorefrontStoreFolder(db: unknown): Promise<void> {
  const registry = new SchemaRegistry(db as never);
  for (const slug of STORE_FOLDER_COLLECTIONS) {
    const collection = await registry.getCollection(slug);
    if (collection && !collection.group?.trim()) await registry.updateCollection(slug, { group: STORE_FOLDER_GROUP });
  }
}

/**
 * Enables built-in SEO (and therefore sitemap inclusion) on an older store's
 * Products and Product categories collections, matching seed/seed.json. It is
 * recorded in `supports` as the seed does, so a full rerun leaves it off for an
 * owner who switched it off.
 */
export async function ensureStorefrontCollectionSeo(db: unknown): Promise<void> {
  const registry = new SchemaRegistry(db as never);
  for (const slug of STORE_FOLDER_COLLECTIONS) {
    const collection = await registry.getCollection(slug);
    if (!collection || collection.hasSeo || collection.supports.includes("seo")) continue;
    await registry.updateCollection(slug, { supports: [...collection.supports, "seo"] });
  }
}

/** Homepage section block types added to `pages.layout.validation.allowedTypes`; mirrors seed/seed.json. */
export const HOMEPAGE_SECTION_ALLOWED_TYPES = ["collapsible_section", "spec_table"] as const;
/** Optional section heading added to `query_card` v1; mirrors seed/seed.json. */
export const QUERY_CARD_HEADING_FIELD = {
  slug: "heading",
  label: "Heading",
  type: "string",
} as const;

/**
 * Allow `collapsible_section` and `spec_table` in `pages.layout`. EmDash only
 * edits the active version, so add `heading` only while `query_card` v1 is
 * active. Keep custom types, labels and saved entries intact on every run.
 */
export async function ensureStorefrontHomepageSectionBlocks(db: unknown): Promise<void> {
  const kyselyDb = db as Kysely<never>;
  const blockTypes = new BlockTypeRegistry(kyselyDb as never);
  for (const blockType of ADDED_PRODUCT_BLOCK_TYPES) {
    await blockTypes.applySeedBlockType(blockType, "skip");
  }
  const queryCard = await blockTypes.getBlockType("query_card");
  const queryCardV1 = queryCard?.versions.find((version) => version.active && version.version === 1);
  if (queryCardV1 && !queryCardV1.fields.some((field) => field.slug === QUERY_CARD_HEADING_FIELD.slug)) {
    await blockTypes.updateBlockType("query_card", {
      expectedFingerprint: queryCardV1.fingerprint,
      fields: [QUERY_CARD_HEADING_FIELD, ...queryCardV1.fields],
    });
  }
  const registry = new SchemaRegistry(kyselyDb as never);
  const layout = await registry.getField("pages", "layout");
  if (!layout?.validation || !Array.isArray(layout.validation.allowedTypes)) return;
  const currentAllowed = layout.validation.allowedTypes.filter((item): item is string => typeof item === "string");
  const missing = HOMEPAGE_SECTION_ALLOWED_TYPES.filter((slug) => !currentAllowed.includes(slug));
  if (missing.length === 0) return;
  await registry.updateField("pages", "layout", {
    validation: {
      ...layout.validation,
      allowedTypes: [...currentAllowed, ...missing],
    },
  });
}
