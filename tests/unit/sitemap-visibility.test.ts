import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { APIContext, MiddlewareHandler } from "astro";

type Row = { slug: string; status: string; title?: string };
const cms = vi.hoisted(() => ({ products: [] as Row[] }));

vi.mock("astro:middleware", () => ({ defineMiddleware: (handler: MiddlewareHandler) => handler }));
vi.mock("emdash", async (original) => ({
  ...(await original<typeof import("emdash")>()),
  // EmDash's own published filter, over the pages each test sets.
  getEmDashCollection: async (collection: string, { status }: { status: string }) => ({
    entries: (collection === "products" ? cms.products : [])
      .filter((row) => row.status === status)
      .map((row) => ({ id: row.slug, data: { id: `page-${row.slug}`, title: row.title ?? row.slug } })),
  }),
}));

import { onRequest } from "../../starter/src/middleware.js";
import { filterPublicSitemapResponse, isProductSitemapPath } from "../../starter/src/features/store-shell/index.js";

const SHOP = "https://shop.example.test";
/** The XML EmDash 1.7.1's sitemap routes write, line for line. */
const childXml = (paths: readonly string[], extra: Readonly<Record<string, string>> = {}) => [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">',
  ...paths.flatMap((path) => [
    "  <url>",
    `    <loc>${path.startsWith("http") ? path : SHOP + path}</loc>`,
    "    <lastmod>2026-12-01T00:00:00.000Z</lastmod>",
    ...(extra[path] ? ["    <image:image>", `      <image:loc>${extra[path]}</image:loc>`, "    </image:image>"] : []),
    "  </url>",
  ]),
  "</urlset>",
].join("\n");
const indexXml = (names: readonly string[]) => [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ...names.flatMap((name) => ["  <sitemap>", `    <loc>${SHOP}/sitemap-${name}.xml</loc>`, "    <lastmod>2026-12-01T00:00:00.000Z</lastmod>", "  </sitemap>"]),
  "</sitemapindex>",
].join("\n");
const xmlResponse = (xml: string, status = 200) => new Response(xml, {
  status,
  headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600", "Content-Length": String(xml.length) },
});
const listed = (xml: string) => [...xml.matchAll(/<loc>([^<]*)<\/loc>/gu)].map((match) => match[1]!.replace(SHOP, ""));

/** Commerce's public catalog as the store reads it: only what is on the shop is in it. */
function commerce(products: readonly { slug: string; price?: string; listable?: boolean }[]) {
  return {
    handlePublicPluginApiRoute: vi.fn(async () => ({
      success: true,
      data: {
        products: products.map(({ slug, price = "2500", listable = true }) => ({
          id: `item-${slug}`, name: slug, sku: slug, page: `page-${slug}`,
          ...(price ? { price: { currency: "USD", minor: price } } : {}),
          availability: { status: "in-stock", listable, sellable: true },
        })),
      },
    })),
  };
}
const outage = { handlePublicPluginApiRoute: vi.fn(async () => { throw new Error("Commerce is down"); }) };
const context = (path: string, runtime: unknown = null) => ({ runtime, request: new Request(SHOP + path) }) as Parameters<typeof filterPublicSitemapResponse>[1];
const visible = (...slugs: string[]) => async () => new Set(slugs);

beforeEach(() => {
  vi.stubEnv("DINKUS_STOREFRONT_PROFILE", "shipping");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  cms.products = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("product sitemap follows storefront visibility (template-store#312)", () => {
  it("lists a product on the shop and leaves out draft, archived, hidden, unlisted and unpriced ones", async () => {
    cms.products = [
      { slug: "on-the-shop", status: "published" },
      { slug: "draft-page", status: "draft" },
      { slug: "archived", status: "published" },
      { slug: "hidden", status: "published" },
      { slug: "never-linked", status: "published" },
      { slug: "unpriced", status: "published" },
    ];
    // Commerce drops an archived or hidden product from its catalog; a row it marks not listable, or without a price, counts as off too.
    const runtime = commerce([{ slug: "on-the-shop" }, { slug: "draft-page" }, { slug: "hidden", listable: false }, { slug: "unpriced", price: "" }]);
    const all = cms.products.map((row) => `/products/${row.slug}`);
    const response = await filterPublicSitemapResponse(xmlResponse(childXml(all)), context("/sitemap-products.xml", runtime));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(childXml(["/products/on-the-shop"]));
  });

  it("puts a product back as soon as Commerce lists it again", async () => {
    cms.products = [{ slug: "tent", status: "published" }];
    const ask = async (runtime: unknown) => listed(await (await filterPublicSitemapResponse(
      xmlResponse(childXml(["/products/tent"])), context("/sitemap-products.xml", runtime))).text());
    expect(await ask(commerce([{ slug: "tent" }]))).toEqual(["/products/tent"]);
    expect(await ask(commerce([]))).toEqual([]);
    expect(await ask(commerce([{ slug: "tent" }]))).toEqual(["/products/tent"]);
  });

  it("never adds a visible product EmDash left out, such as one its owner set to No index", async () => {
    const response = await filterPublicSitemapResponse(
      xmlResponse(childXml(["/products/tent"])), context("/sitemap-products.xml"), visible("tent", "no-index-choice"));
    expect(listed(await response.text())).toEqual(["/products/tent"]);
  });

  it("filters every page of a long product sitemap and keeps an entry's images with it", async () => {
    const images = { "/products/tent": `${SHOP}/tent.jpg?a=1&amp;b=2`, "/products/gone": `${SHOP}/gone.jpg` };
    const response = await filterPublicSitemapResponse(
      xmlResponse(childXml(["/products/gone", "/products/tent"], images)), context("/sitemap-products-2.xml"), visible("tent"));
    expect(await response.text()).toBe(childXml(["/products/tent"], images));
  });

  it("reads escaped and encoded addresses, and leaves out ones the product page does not answer", async () => {
    const paths = ["/products/caf%C3%A9", `${SHOP}/products/tent?a=1&amp;b=2`, "/shop/tent", "/products/tent/extra", "/products/%E0%A4%A", "not a url"];
    const response = await filterPublicSitemapResponse(
      xmlResponse(childXml(paths)), context("/sitemap-products.xml"), visible("café", "tent"));
    expect(listed(await response.text())).toEqual(["/products/caf%C3%A9", "/products/tent?a=1&amp;b=2"]);
  });

  it("drops the products child from the index only when no product is on the shop", async () => {
    const names = ["products", "products-2", "categories"];
    const some = await filterPublicSitemapResponse(xmlResponse(indexXml(names)), context("/sitemap.xml"), visible("tent"));
    expect(await some.text()).toBe(indexXml(names));
    const none = await filterPublicSitemapResponse(xmlResponse(indexXml(names)), context("/sitemap.xml"), visible());
    expect(await none.text()).toBe(indexXml(["categories"]));
  });

  it("answers 503 with Cache-Control: no-store when product visibility can't be read, and 200 empty only when Commerce has 0 visible products", async () => {
    cms.products = [{ slug: "tent", status: "published" }];
    for (const response of [
      await filterPublicSitemapResponse(xmlResponse(childXml(["/products/tent"])), context("/sitemap-products.xml", outage)),
      await filterPublicSitemapResponse(xmlResponse(childXml(["/products/tent"])), context("/sitemap-products.xml", null)),
      await filterPublicSitemapResponse(xmlResponse(indexXml(["products", "categories"])), context("/sitemap.xml", outage)),
      await filterPublicSitemapResponse(xmlResponse(childXml(["/products/tent"])), context("/sitemap-products.xml"),
        async () => { throw new Error("database is busy"); }),
    ]) {
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.text();
      expect(body).not.toContain("/products/tent");
      expect(body).not.toContain("<urlset");
      expect(body).not.toContain("<sitemapindex");
    }

    const emptyProducts = await filterPublicSitemapResponse(
      xmlResponse(childXml(["/products/tent"])), context("/sitemap-products.xml", commerce([])));
    expect(emptyProducts.status).toBe(200);
    expect(await emptyProducts.text()).toBe(childXml([]));
    expect(emptyProducts.headers.get("cache-control")).toBe("no-store");

    const emptyIndex = await filterPublicSitemapResponse(
      xmlResponse(indexXml(["products", "categories"])), context("/sitemap.xml", commerce([])));
    expect(emptyIndex.status).toBe(200);
    expect(await emptyIndex.text()).toBe(indexXml(["categories"]));
    expect(emptyIndex.headers.get("cache-control")).toBe("no-store");

    const categoriesOnlyIndex = await filterPublicSitemapResponse(
      xmlResponse(indexXml(["categories"])), context("/sitemap.xml", outage));
    expect(categoriesOnlyIndex.status).toBe(200);
    expect(await categoriesOnlyIndex.text()).toBe(indexXml(["categories"]));
    expect(categoriesOnlyIndex.headers.get("cache-control")).toBe("no-store");
  });

  it("is never cached and sends no stale length", async () => {
    const response = await filterPublicSitemapResponse(
      xmlResponse(childXml(["/products/gone"])), context("/sitemap-products.xml"), visible());
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.has("content-length")).toBe(false);
    expect(response.headers.get("content-type")).toBe("application/xml; charset=utf-8");
  });

  it("leaves other sitemaps, errors and other answers as they are, without reading the catalog", async () => {
    const resolve = vi.fn(visible());
    const cases: [string, Response][] = [
      ["/sitemap-categories.xml", xmlResponse(childXml(["/categories/tents"]))],
      ["/sitemap-products.xml", xmlResponse("<!-- Collection not found or empty -->", 404)],
      ["/sitemap-products.xml", Response.json({ error: "no" })],
    ];
    for (const [path, original] of cases) {
      expect(await filterPublicSitemapResponse(original, context(path), resolve)).toBe(original);
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  it("knows the sitemaps that can name a product", () => {
    for (const path of ["/sitemap.xml", "/sitemap-products.xml", "/sitemap-products-2.xml", "/sitemap-products-10.xml"]) expect(isProductSitemapPath(path), path).toBe(true);
    for (const path of ["/sitemap-categories.xml", "/sitemap-products-0.xml", "/sitemap-products_old.xml", "/products/sitemap.xml", "/robots.txt"]) expect(isProductSitemapPath(path), path).toBe(false);
  });
});

describe("the store's middleware filters EmDash's sitemap", () => {
  for (const hosting of ["node", "cloudflare"]) {
    it(`${hosting}: on both the index and the products sitemap`, async () => {
      vi.stubEnv("DINKUS_HOSTING_PROFILE", hosting);
      vi.stubEnv("DINKUS_PROOF_MODE", "0");
      cms.products = [{ slug: "tent", status: "published" }, { slug: "gone", status: "published" }];
      const askRaw = async (path: string, xml: string, runtime: unknown) => {
        const request = new Request(SHOP + path);
        return (await onRequest({
          request, url: new URL(request.url), locals: { emdash: runtime }, cookies: { get: () => undefined },
        } as unknown as APIContext, async () => xmlResponse(xml))) as Response;
      };
      const ask = async (path: string, xml: string, runtime: unknown) => {
        const response = await askRaw(path, xml, runtime);
        expect(response.status, path).toBe(200);
        return listed(await response.text());
      };
      const products = childXml(["/products/tent", "/products/gone"]);
      expect(await ask("/sitemap-products.xml", products, commerce([{ slug: "tent" }]))).toEqual(["/products/tent"]);
      expect(await ask("/sitemap-products.xml", products, commerce([]))).toEqual([]);
      expect(await ask("/sitemap-categories.xml", childXml(["/categories/tents"]), commerce([]))).toEqual(["/categories/tents"]);
      expect(await ask("/sitemap.xml", indexXml(["products", "categories"]), commerce([]))).toEqual(["/sitemap-categories.xml"]);
      for (const [path, xml] of [
        ["/sitemap-products.xml", products],
        ["/sitemap.xml", indexXml(["products", "categories"])],
      ] as const) {
        const failed = await askRaw(path, xml, outage);
        expect(failed.status, path).toBe(503);
        expect(failed.headers.get("cache-control"), path).toBe("no-store");
      }
    });
  }
});
