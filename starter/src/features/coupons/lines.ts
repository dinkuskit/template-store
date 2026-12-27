import { getEmDashCollection, getEmDashReferences } from "emdash";

import { readCommerceCatalog } from "../commerce-catalog/index.js";
import type { ServerCartPage } from "../guest-cart/server-view.js";
import { COUPON_LINE_CATEGORIES_MAX, type CouponLine } from "./index.js";

type CatalogContext = Parameters<typeof readCommerceCatalog>[0];

const CATEGORY_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
/** EmDash's largest reference page; links are paged before drafts drop out, so a page can come back empty. */
const REFERENCE_PAGE_LIMIT = 100;
/** A product page's category walk stops here (2,000 links) rather than following a runaway cursor forever. */
const MAX_REFERENCE_PAGES = 20;

type CategorySet = Readonly<{ categories: readonly string[]; truncatedCategories: boolean }>;

/**
 * A product page's published collection slugs for Coupons: every reference page walked by cursor, drafts and
 * invalid slugs left out, repeats dropped, and the rest kept in the order the pages returned them. A list that
 * fits on a Coupons line is sorted. A longer list keeps the first COUPON_LINE_CATEGORIES_MAX slugs in that page
 * order and flags the overflow: sorting before the cut would drop a collection found on an earlier page.
 * Null when the walk cannot be trusted (a failed page, a repeated cursor, or still paging at the bound): never
 * a partial set from a walk that failed, which could wrongly refuse a collection code, and never more slugs
 * than Coupons takes, which would fail the whole ask.
 */
async function publishedCategories(entryId: string): Promise<CategorySet | null> {
  const found: string[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_REFERENCE_PAGES; page++) {
    const result = await getEmDashReferences<Record<string, unknown>>("products", entryId, "categories", {
      limit: REFERENCE_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
    }).catch(() => null);
    if (!result || result.error) return null;
    for (const category of result.entries) {
      // A public read resolves published references only; this keeps a draft out even if one is ever resolved here.
      const status = category.data?.status;
      if (typeof status === "string" && status !== "published") continue;
      if (!CATEGORY_SLUG.test(category.id) || seen.has(category.id)) continue;
      seen.add(category.id);
      found.push(category.id);
    }
    const next = result.nextCursor;
    if (next === undefined) {
      const truncatedCategories = found.length > COUPON_LINE_CATEGORIES_MAX;
      const categories = truncatedCategories
        ? found.slice(0, COUPON_LINE_CATEGORIES_MAX)
        : [...found].sort((a, b) => a.localeCompare(b));
      return { categories, truncatedCategories };
    }
    if (!next || cursors.has(next)) return null;
    cursors.add(next);
    cursor = next;
  }
  return null;
}

/**
 * The cart's lines as Coupons takes them, in Commerce's line order (cart lines sorted by catalog item id), with each
 * item's product, whether it is on sale, and its product page's categories. Null when a line's price is unknown or the
 * catalog or a product page can't be read: a code is never checked against lines missing what it may depend on.
 */
export async function couponLines(page: ServerCartPage, context: CatalogContext): Promise<CouponLine[] | null> {
  const cart = page.result.cart?.lines ?? [];
  if (!cart.length || !page.snapshots) return null;
  const snapshots = new Map(page.snapshots.map((snapshot) => [snapshot.id, snapshot]));
  const catalog = await readCommerceCatalog(context).catch(() => null);
  if (!catalog) return null;
  const productOf = (item: string) => catalog.find((product) => product.id === item || product.variants?.some((member) => member.id === item));
  const pages = await getEmDashCollection<"products", Record<string, unknown>>("products", { status: "published" }).catch(() => null);
  if (!pages || pages.error) return null;
  const categoriesOf = new Map<string, CategorySet>();
  const lines: CouponLine[] = [];
  for (const { catalogItemId: item, quantity } of [...cart].sort((a, b) => a.catalogItemId.localeCompare(b.catalogItemId))) {
    const snapshot = snapshots.get(item);
    const price = snapshot?.found ? snapshot.price.unitMinor : null;
    if (!snapshot?.found || !price || !/^\d{1,10}$/u.test(price)) return null;
    const product = productOf(item);
    let categories: readonly string[] = [];
    let truncatedCategories = false;
    if (product?.page) {
      if (!categoriesOf.has(product.page)) {
        const entry = pages.entries.find((candidate) => candidate.data.id === product.page);
        const set = entry ? await publishedCategories(entry.id) : { categories: [], truncatedCategories: false };
        if (!set) return null;
        categoriesOf.set(product.page, set);
      }
      const set = categoriesOf.get(product.page)!;
      categories = set.categories;
      truncatedCategories = set.truncatedCategories;
    }
    lines.push({
      item, product: product?.id ?? item, price, quantity, sale: snapshot.price.onSale === true, categories,
      ...(truncatedCategories ? { truncatedCategories: true as const } : {}),
    });
  }
  return lines;
}
