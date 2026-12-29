import { getEmDashCollection } from "emdash";
import { readCommerceCatalog } from "../commerce-catalog/index.js";
import type { InstalledCatalogContext } from "../commerce-catalog/installed.js";
import { readDemonstrations } from "./demonstrations.js";
import { commercePageLinks, readProductEntries } from "./product-routes.js";
import { readStorefrontProfile } from "./profile.js";
import { isSearchProductVisibleOnStorefront, type SearchProductVisibilityOptions } from "./search-visibility.js";

/** EmDash's sitemap index, which lists a child sitemap per collection. */
const SITEMAP_INDEX_PATH = "/sitemap.xml";
/** The products child sitemap and its later pages (`/sitemap-products-2.xml`). */
const PRODUCT_SITEMAP_PATH = /^\/sitemap-products(?:-[1-9][0-9]*)?\.xml$/u;
const PRODUCT_PAGE_PATH = /^\/products\/([^/]+)$/u;

const XML_ENTITIES: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

/** Whether a path is one of EmDash's sitemaps that can name product pages. */
export function isProductSitemapPath(pathname: string): boolean {
  return pathname === SITEMAP_INDEX_PATH || PRODUCT_SITEMAP_PATH.test(pathname);
}

/** The path in a sitemap block's own `<loc>`, or null when it has none that can be read. */
function locationPath(block: string): string | null {
  const loc = /<loc>\s*([^<]*?)\s*<\/loc>/u.exec(block)?.[1];
  if (!loc) return null;
  try {
    const { pathname } = new URL(loc.replace(/&(?:amp|lt|gt|quot|apos);/gu, (entity) => XML_ENTITIES[entity] ?? entity));
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

/**
 * Makes EmDash's built-in sitemap list a product only while the storefront
 * shows it (template-store#312). EmDash knows whether a page is published;
 * Commerce knows whether its product is on the shop. A published page whose
 * product is a draft, archived, hidden, unpriced or sold on no page answers 404,
 * so it is taken out here, by the same rule as public search.
 *
 * It only ever takes entries out, so a page EmDash left out (unpublished, or the
 * owner's own No index choice) stays out. When what is visible can't be read
 * (backend/Commerce outage), it answers 503 Service Unavailable with
 * Cache-Control: no-store so crawlers do not treat an outage as a genuinely
 * empty catalog. It returns 200 with an empty product list only when Commerce
 * answers and genuinely has 0 visible products. The answer is never cached:
 * EmDash allows an hour, which would keep a hidden product listed.
 */
const loadSitemapVisibleProductSlugs = async (
  context: InstalledCatalogContext,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReadonlySet<string>> => {
  const [productCollection, categoryCollection, demonstrations] = await Promise.all([
    getEmDashCollection<"products", Record<string, unknown>>("products", {
      status: "published",
    }),
    getEmDashCollection<"categories", Record<string, unknown>>("categories", {
      status: "published",
    }),
    readDemonstrations(env).catch(() => null),
  ]);

  const profile = readStorefrontProfile(env);
  const catalogAvailable = true;
  const commerceProducts =
    profile === "proof" && typeof context.runtime?.handlePublicPluginApiRoute !== "function"
      ? []
      : await readCommerceCatalog(context);

  // Commerce keeps which page sells each product (template-no-commerce-box-20261029).
  const { products } = readProductEntries(
    productCollection.entries,
    categoryCollection.entries,
    commercePageLinks(commerceProducts),
  );
  const activeCommerceIds = new Set(commerceProducts.map((item) => item.id));

  const visible = new Set<string>();
  const visibilityOptions: SearchProductVisibilityOptions = {
    profile,
    catalogAvailable: profile === "proof" && typeof context.runtime?.handlePublicPluginApiRoute !== "function"
      ? false
      : catalogAvailable,
    activeCommerceIds,
    managedListable: demonstrations?.managed.price.listable === true,
    unmanagedListable: demonstrations?.unmanaged.price.listable === true,
  };

  for (const product of products) {
    if (isSearchProductVisibleOnStorefront(product, visibilityOptions)) {
      visible.add(product.id);
      visible.add(product.slug);
    }
  }
  return visible;
};

function hasListedProductSitemap(xml: string): boolean {
  const blocks = xml.matchAll(/<sitemap>[\s\S]*?<\/sitemap>/gu);
  for (const [block] of blocks) {
    if (PRODUCT_SITEMAP_PATH.test(locationPath(block) ?? "")) return true;
  }
  return false;
}

export async function filterPublicSitemapResponse(
  response: Response,
  context: InstalledCatalogContext,
  resolveVisibleSlugs: (context: InstalledCatalogContext) => Promise<ReadonlySet<string>> = loadSitemapVisibleProductSlugs,
): Promise<Response> {
  const { pathname } = new URL(context.request.url);
  if (!isProductSitemapPath(pathname) || !response.ok) return response;
  if (!(response.headers.get("content-type") ?? "").includes("xml")) return response;

  let xml = await response.text();
  const hasProductEntries = pathname === SITEMAP_INDEX_PATH
    ? hasListedProductSitemap(xml)
    : xml.includes("<loc>");
  if (hasProductEntries) {
    let visible: ReadonlySet<string>;
    try {
      visible = await resolveVisibleSlugs(context);
    } catch {
      return new Response("Service Unavailable", {
        status: 503,
        statusText: "Service Unavailable",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }
    xml = pathname === SITEMAP_INDEX_PATH
      ? xml.replace(/[ \t]*<sitemap>[\s\S]*?<\/sitemap>\n?/gu, (block) =>
          visible.size === 0 && PRODUCT_SITEMAP_PATH.test(locationPath(block) ?? "") ? "" : block)
      : xml.replace(/[ \t]*<url>[\s\S]*?<\/url>\n?/gu, (block) => {
          const slug = PRODUCT_PAGE_PATH.exec(locationPath(block) ?? "")?.[1];
          return slug !== undefined && visible.has(slug) ? block : "";
        });
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.set("cache-control", "no-store");
  return new Response(xml || null, { status: response.status, headers });
}
