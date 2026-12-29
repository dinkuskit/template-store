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

/** Filters product sitemaps to live storefront-visible products; returns 503 no-store on backend outage. */
const loadSitemapVisibleProductSlugs = async (
  context: InstalledCatalogContext,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReadonlySet<string>> => {
  const [productCollection, categoryCollection, demonstrations] = await Promise.all([
    getEmDashCollection<"products", Record<string, unknown>>("products", { status: "published" }),
    getEmDashCollection<"categories", Record<string, unknown>>("categories", { status: "published" }),
    readDemonstrations(env).catch(() => null),
  ]);
  const profile = readStorefrontProfile(env);
  const hasRuntime = !(profile === "proof" && typeof context.runtime?.handlePublicPluginApiRoute !== "function");
  const commerceProducts = hasRuntime ? await readCommerceCatalog(context) : [];
  const { products } = readProductEntries(
    productCollection.entries,
    categoryCollection.entries,
    commercePageLinks(commerceProducts),
  );
  const visibilityOptions: SearchProductVisibilityOptions = {
    profile,
    catalogAvailable: hasRuntime,
    activeCommerceIds: new Set(commerceProducts.map((item) => item.id)),
    managedListable: demonstrations?.managed.price.listable === true,
    unmanagedListable: demonstrations?.unmanaged.price.listable === true,
  };
  const visible = new Set<string>();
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
