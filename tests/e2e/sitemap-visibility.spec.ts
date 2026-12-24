import { expect, test, type APIRequestContext } from "@playwright/test";

import { addPageProduct, catalogOp, sellProduct } from "./helpers/product-page";

// EmDash's sitemap knows which pages are published; Commerce knows which products are on the shop.
// The store lists a product only while its page opens (template-store#312).
const headers = { "X-EmDash-Request": "1" };

async function listedPaths(guest: APIRequestContext, sitemap: string): Promise<string[]> {
  const response = await guest.get(sitemap);
  expect(response.ok(), sitemap).toBe(true);
  expect(response.headers()["cache-control"], sitemap).toBe("no-store");
  return [...(await response.text()).matchAll(/<loc>([^<]+)<\/loc>/gu)].map(([, loc]) => new URL(loc!).pathname);
}

test("the built-in sitemap lists a product only while the shop shows it", async ({ request, baseURL, playwright }, info) => {
  test.skip(info.project.name.startsWith("shipping-"), "Requires mounted Commerce plugin.");
  const signedIn = await request.get("/_emdash/api/auth/dev-bypass?redirect=/");
  expect(signedIn.ok()).toBe(true);
  const guest = await playwright.request.newContext({ baseURL });
  const slug = `sitemap-${info.project.name}`;
  const path = `/products/${slug}`;
  const draftSlug = `${slug}-draft`;
  const pages: string[] = [];
  const products = () => listedPaths(guest, "/sitemap-products.xml");
  const status = async (address: string) => (await guest.get(address)).status();
  try {
    expect(await listedPaths(guest, "/sitemap.xml")).toEqual(
      expect.arrayContaining(["/sitemap-products.xml", "/sitemap-categories.xml"]),
    );

    // A published page whose Commerce product is still a Draft: EmDash would list it.
    const created = await request.post("/_emdash/api/content/products", {
      headers, data: { slug: draftSlug, data: { title: "Sitemap draft" } },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const draftPage: string = (await created.json()).data.item.id;
    pages.push(draftPage);
    await addPageProduct(request, draftPage, { name: "Sitemap draft", sku: draftSlug.toUpperCase() });
    const published = await request.post(`/_emdash/api/content/products/${draftPage}/publish`, { headers });
    expect(published.ok(), await published.text()).toBe(true);
    expect((await published.json()).data.item.status).toBe("published");

    const { pageId, itemId } = await sellProduct(request, {
      title: "Sitemap hat", sku: slug.toUpperCase(), slug, regular: "9.00",
    });
    pages.push(pageId);
    expect(await status(path)).toBe(200);
    expect(await status(`/products/${draftSlug}`)).toBe(404);
    const listed = await products();
    expect(listed).toContain(path);
    expect(listed).not.toContain(`/products/${draftSlug}`);

    // Every product the sitemap names opens.
    for (const address of listed) expect(await status(address), address).toBe(200);

    // Clearing its price takes the product off the shop while its page stays published.
    const cleared = await catalogOp<{ saved: boolean; message: string | null }>(request, {
      op: "prices", catalogItemId: itemId, regular: "", sale: "", stockStatus: "out-of-stock",
    });
    expect(cleared.saved, cleared.message ?? "").toBe(true);
    expect(await products()).not.toContain(path);

    // Back on the shop it is listed again at once, and leaves with its page.
    const priced = await catalogOp<{ saved: boolean; message: string | null }>(request, {
      op: "prices", catalogItemId: itemId, regular: "9.00", sale: "", stockStatus: "in-stock",
    });
    expect(priced.saved, priced.message ?? "").toBe(true);
    expect(await products()).toContain(path);
    const unpublished = await request.post(`/_emdash/api/content/products/${pageId}/unpublish`, { headers });
    expect(unpublished.ok(), await unpublished.text()).toBe(true);
    expect(await products()).not.toContain(path);
  } finally {
    await guest.dispose();
    for (const pageId of pages) await request.delete(`/_emdash/api/content/products/${pageId}`, { headers });
  }
});

test("answers 503 with Cache-Control: no-store on product sitemaps when Commerce cannot be read", async ({ request, baseURL, playwright }, info) => {
  test.skip(!info.project.name.startsWith("shipping-"), "Shipping e2e server mounts no Commerce plugin (outage path).");
  const signedIn = await request.get("/_emdash/api/auth/dev-bypass?redirect=/");
  expect(signedIn.ok()).toBe(true);
  const guest = await playwright.request.newContext({ baseURL });
  const slug = `sitemap-outage-${info.project.name}`;
  const created = await request.post("/_emdash/api/content/products", {
    headers, data: { slug, data: { title: "Sitemap outage product" } },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const pageId: string = (await created.json()).data.item.id;
  try {
    const published = await request.post(`/_emdash/api/content/products/${pageId}/publish`, { headers });
    expect(published.ok(), await published.text()).toBe(true);
    for (const path of ["/sitemap-products.xml", "/sitemap.xml"]) {
      const response = await guest.get(path);
      expect(response.status(), path).toBe(503);
      expect(response.headers()["cache-control"], path).toBe("no-store");
      expect(await response.text(), path).not.toContain(slug);
    }
  } finally {
    await guest.dispose();
    await request.delete(`/_emdash/api/content/products/${pageId}`, { headers });
  }
});
