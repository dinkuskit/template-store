import { getEmDashReferences } from "emdash";
import { sql, type Kysely } from "kysely";
import type { PublicCommerceProduct } from "../commerce-catalog/index.js";
import { readInstalledCommerceProduct, type InstalledCatalogContext } from "../commerce-catalog/installed.js";
import { SEEDED_PAGE_PRODUCTS } from "./seeded-page-products.js";

export { SEEDED_PAGE_PRODUCTS };

export type ProductEntry = Readonly<{
  id: string;
  slug: string;
  title: string;
  description: string;
  /** Optional placeholder art; most products have none and show Commerce's image. */
  visualLabel: string | null;
  commerceItemId: string;
  categorySlugs: readonly string[];
  categoryTitles: readonly string[];
  illustration: Illustration | null;
}>;

/** The template's own placeholder art; a store may sell anything (template-sells-anything-20261027). */
export type Illustration = "tee" | "hoodie" | "cap" | "beanie";

export type ProductCollection = Readonly<{
  slug: string;
  title: string;
  description: string;
  products: readonly ProductEntry[];
}>;

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PRODUCT_CATEGORIES_RELATION = "product_categories";

type ContentRecord = Readonly<{ id: string; data: Record<string, unknown> }>;

export type HydrateProductMembershipOptions = Readonly<{
  /** Published category entries to map against; enables one batched relation query on public reads. */
  categories?: readonly ContentRecord[];
  /** Optional entry filter; unselected entries are returned untouched. */
  include?: (id: string) => boolean;
  /** Optional Kysely database handle (defaults to the EmDash runtime DB). */
  db?: unknown;
}>;

type ReferenceEdgeRow = Readonly<{
  parent_group: string;
  child_group: string;
}>;

function translationGroupOf(entry: ContentRecord): string | null {
  const value = entry.data.translationGroup;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

async function isDraftOrPreviewRequest(): Promise<boolean> {
  try {
    const emdashModule = await import("emdash");
    const ctx = typeof emdashModule.getRequestContext === "function"
      ? emdashModule.getRequestContext()
      : undefined;
    return ctx?.editMode === true || ctx?.preview !== undefined;
  } catch {
    return false;
  }
}

/**
 * Resolve product-to-category edges in one query against `_emdash_content_references`.
 * Returns `null` when edit/preview staged references may apply, translation groups are
 * absent, or the runtime database is unavailable, letting the caller fall back safely.
 */
async function readBatchedProductCategories(
  entries: readonly ContentRecord[],
  selected: readonly boolean[],
  categories: readonly ContentRecord[],
  providedDb?: unknown,
): Promise<readonly ContentRecord[] | null> {
  if (await isDraftOrPreviewRequest()) return null;

  const categorySlugsByGroup = new Map<string, string[]>();
  for (const category of categories) {
    const group = translationGroupOf(category);
    if (!group) return null;
    const slugs = categorySlugsByGroup.get(group);
    if (slugs) {
      if (!slugs.includes(category.id)) slugs.push(category.id);
    } else {
      categorySlugsByGroup.set(group, [category.id]);
    }
  }

  const selectedGroups = new Set<string>();
  for (let index = 0; index < entries.length; index++) {
    if (!selected[index]) continue;
    const group = translationGroupOf(entries[index]!);
    if (!group) return null;
    selectedGroups.add(group);
  }

  let db = providedDb;
  if (!db) {
    try {
      db = await (await import("emdash/runtime")).getDb();
    } catch {
      return null;
    }
  }
  if (!db) return null;

  const kyselyDb = db as Kysely<never>;
  const onlyParentGroup = categorySlugsByGroup.size === 1
    ? categorySlugsByGroup.keys().next().value
    : undefined;

  let rows: readonly ReferenceEdgeRow[];
  try {
    const parentFilter = onlyParentGroup ? sql`and cr.parent_group = ${onlyParentGroup}` : sql``;
    rows = (await sql<ReferenceEdgeRow>`
      select cr.parent_group, cr.child_group
      from _emdash_content_references cr
      inner join _emdash_relations r on r.id = cr.relation_id
      where r.slug = ${PRODUCT_CATEGORIES_RELATION}
        and r.parent_collection = 'categories'
        and r.child_collection = 'products'
        ${parentFilter}
      order by cr.id asc
    `.execute(kyselyDb)).rows;
  } catch {
    return null;
  }

  const membershipsByChildGroup = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!selectedGroups.has(row.child_group)) continue;
    const slugs = categorySlugsByGroup.get(row.parent_group);
    if (!slugs) continue;
    let memberships = membershipsByChildGroup.get(row.child_group);
    if (!memberships) {
      memberships = new Set<string>();
      membershipsByChildGroup.set(row.child_group, memberships);
    }
    for (const slug of slugs) memberships.add(slug);
  }

  return entries.map((entry, index) => {
    if (!selected[index]) return entry;
    const group = translationGroupOf(entry)!;
    const memberships = membershipsByChildGroup.get(group);
    return {
      ...entry,
      data: { ...entry.data, categories: memberships ? [...memberships] : [] },
    };
  });
}

/**
 * Hydrate category membership for the entries this view will render.
 * Passing published `categories` resolves memberships in a single batched query on public
 * requests; passing a predicate (like the product detail page) reads only matching entries.
 */
export async function hydrateProductCollectionMembership(
  entries: readonly ContentRecord[],
  includeOrOptions: ((id: string) => boolean) | HydrateProductMembershipOptions = () => true,
): Promise<readonly ContentRecord[]> {
  const options: HydrateProductMembershipOptions = typeof includeOrOptions === "function"
    ? { include: includeOrOptions }
    : includeOrOptions;
  const include = options.include ?? (() => true);
  const selected = entries.map((entry) => include(entry.id));
  if (!selected.some(Boolean)) return entries;

  if (options.categories !== undefined) {
    if (options.categories.length === 0) {
      return entries.map((entry, index) =>
        selected[index] ? { ...entry, data: { ...entry.data, categories: [] } } : entry,
      );
    }
    const batched = await readBatchedProductCategories(entries, selected, options.categories, options.db);
    if (batched) return batched;
  }

  const allowedCategories = options.categories
    ? new Set(options.categories.map((category) => category.id))
    : null;

  return Promise.all(entries.map(async (entry, index) => {
    if (!selected[index]) return entry;
    const memberships = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await getEmDashReferences("products", entry.id, "categories", { cursor });
      if (page.error) break;
      for (const category of page.entries) {
        if (!allowedCategories || allowedCategories.has(category.id)) memberships.add(category.id);
      }
      // A page can be empty after EmDash hides draft references and still have a next cursor.
      cursor = page.nextCursor;
      if (!cursor || seenCursors.has(cursor)) break;
      seenCursors.add(cursor);
    } while (cursor);
    return {
      ...entry,
      data: { ...entry.data, categories: [...memberships] },
    };
  }));
}

export function canonicalProductPath(slug: string): string {
  return `/products/${slug}`;
}

export function canonicalCategoryPath(slug: string): string {
  return `/categories/${slug}`;
}

export const canonicalCollectionPath = canonicalCategoryPath;

export function validProductSlug(slug: unknown): slug is string {
  return typeof slug === "string" && SLUG.test(slug) && !slug.includes("/");
}

function text(data: Record<string, unknown>, key: string): string | null {
  const value = data[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Placeholder art named by the optional field, or none for every other value. */
export function illustration(value: string | null | undefined): Illustration | null {
  const normalized = value?.trim().toLowerCase();
  return normalized === "tee" || normalized === "hoodie" || normalized === "cap" || normalized === "beanie"
    ? normalized
    : null;
}

/** Each page's product as Commerce lists it: page entry id to Commerce product id. */
export function commercePageLinks(products: readonly { id: string; page?: string }[]): Map<string, string> {
  return new Map(products.flatMap((product) => (product.page ? [[product.page, product.id] as const] : [])));
}

/**
 * The Commerce product a page sells: the one Commerce links to the page (keyed
 * by the page's entry id, `data.id`), else the seed's demonstration for that
 * slug. Empty when none is known. The store never reads an older store's
 * Commerce product field (template-drop-older-store-box-20261101).
 */
export function pageCommerceItemId(
  entry: { id: string; data: Record<string, unknown> },
  links: ReadonlyMap<string, string> = new Map(),
): string {
  const pageId = typeof entry.data.id === "string" ? entry.data.id : "";
  return (pageId && links.get(pageId)) || SEEDED_PAGE_PRODUCTS[entry.id] || "";
}

export type ValidatedCategory = Readonly<{
  id: string;
  title: string;
  description: string;
}>;

export type ValidatedProductFields = Omit<ProductEntry, "commerceItemId"> & Readonly<{
  pageId: string;
}>;

export function validateCategoryEntry(
  entry: { id: string; data: Record<string, unknown> },
): ValidatedCategory | null {
  const title = text(entry.data, "title");
  if (!validProductSlug(entry.id) || !title) return null;
  return {
    id: entry.id,
    title,
    description: text(entry.data, "description") ?? "",
  };
}

export function validateProductEntry(
  entry: { id: string; data: Record<string, unknown> },
  categoryMap: ReadonlyMap<string, { title: string; description?: string }>,
): ValidatedProductFields | null {
  const title = text(entry.data, "title");
  const description = text(entry.data, "description") ?? "";
  const visualLabel = text(entry.data, "visual_label");
  const categorySlugs = (Array.isArray(entry.data.categories)
    ? entry.data.categories
    : [])
    .filter(validProductSlug);
  if (
    !validProductSlug(entry.id) ||
    !title ||
    categorySlugs.some((slug) => !categoryMap.has(slug))
  ) {
    return null;
  }
  const categoryTitles = categorySlugs.map((slug) => categoryMap.get(slug)!.title);
  return {
    id: entry.id,
    slug: entry.id,
    title,
    description,
    visualLabel,
    pageId: typeof entry.data.id === "string" ? entry.data.id : "",
    categorySlugs,
    categoryTitles,
    illustration: illustration(visualLabel),
  };
}

/**
 * The published product pages with the product each sells. A page whose
 * product is not known (it sells nothing on the shop, or was never linked) is
 * listed in `unlinked`, not in `errors`, and is left out like an invalid one.
 */
export function readProductEntries(
  entries: readonly { id: string; data: Record<string, unknown> }[],
  categories: readonly { id: string; data: Record<string, unknown> }[],
  links: ReadonlyMap<string, string> = new Map(),
): { products: ProductEntry[]; errors: string[]; unlinked: string[] } {
  const categoryMap = new Map<string, { title: string; description: string }>();
  for (const entry of categories) {
    const validated = validateCategoryEntry(entry);
    if (validated) {
      categoryMap.set(validated.id, {
        title: validated.title,
        description: validated.description,
      });
    }
  }

  const errors: string[] = [];
  const unlinked: string[] = [];
  const itemIds = new Map(entries.map((entry) => [entry, pageCommerceItemId(entry, links)]));
  const linkCounts = new Map<string, number>();
  for (const link of itemIds.values()) {
    if (link) linkCounts.set(link, (linkCounts.get(link) ?? 0) + 1);
  }
  const products: ProductEntry[] = [];
  for (const entry of entries) {
    const validated = validateProductEntry(entry, categoryMap);
    const commerceItemId = itemIds.get(entry) ?? "";
    if (!validated) {
      errors.push(`invalid product entry: ${entry.id}`);
      continue;
    }
    if (!commerceItemId) {
      unlinked.push(entry.id);
      continue;
    }
    if ((linkCounts.get(commerceItemId) ?? 0) > 1) {
      errors.push(`duplicate published Commerce itemId: ${commerceItemId}`);
      continue;
    }
    const { pageId: _pageId, ...productFields } = validated;
    products.push({
      ...productFields,
      commerceItemId,
    });
  }
  return { products, errors, unlinked };
}

export function buildProductCategories(
  entries: readonly ProductEntry[],
): ProductCollection[] {
  const groups = new Map<string, ProductCollection>();
  for (const product of entries) {
    for (const [index, categorySlug] of product.categorySlugs.entries()) {
      const current = groups.get(categorySlug);
      if (current) {
        groups.set(categorySlug, { ...current, products: [...current.products, product] });
      } else {
        groups.set(categorySlug, {
          slug: categorySlug,
          title: product.categoryTitles[index]!,
          description: "",
          products: [product],
        });
      }
    }
  }
  return [...groups.values()].sort((a, b) => a.title.localeCompare(b.title));
}

export const buildProductCollections = buildProductCategories;

export async function resolvePublishedProduct(
  product: ProductEntry,
  context: InstalledCatalogContext,
): Promise<PublicCommerceProduct | null> {
  try {
    return await readInstalledCommerceProduct(product.commerceItemId, context);
  } catch {
    return null;
  }
}

/**
 * Product pages offer Add to cart wherever the shop sells: a shipping storefront, and the demo store, whose
 * guest cart is browser-only intent that stays honest about its closed checkout (hosted-demo-007). Every
 * product sells from its page on Commerce's Registry build (template-one-build-registry-20261031), so the
 * page is the one place to add to the cart. A demo visitor's store offers it only once DINKUS_CHECKOUT_ENABLED
 * turns its sandbox checkout on; otherwise its page shows the cart-and-checkout-unavailable notice instead.
 */
export function productPageOffersCart(input: Readonly<{ isDemoStore: boolean; checkoutAvailable: boolean }>): boolean {
  return !input.isDemoStore || input.checkoutAvailable;
}
