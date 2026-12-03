import { expect, test } from "@playwright/test";
import { addPageProduct, COMMERCE_API, setStockStatus } from "../e2e/helpers/product-page";

const headers = { "X-EmDash-Request": "1" };

test("a published product appears in a category beyond its first reference page", async ({ page, browser }, testInfo) => {
  test.setTimeout(180_000);
  const { request } = page;
  expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  expect((await request.get("/_emdash/api/auth/dev-bypass?redirect=/")).ok()).toBe(true);
  expect((await request.get(`${COMMERCE_API}/catalog/public`)).ok()).toBe(true);
  const prefix = `active-collection-${testInfo.project.name}`;
  const productSlug = `${prefix}-mug`;
  const productTitle = "Creekside enamel mug";
  const categories = [] as Array<{ id: string; slug: string }>;
  let pageId: string | undefined;
  try {
    // A staple item is included in older collections and a new campaign. Use the content
    // API's normal reference selection rather than writing the backing relation table.
    for (let index = 1; index <= 52; index++) {
      const slug = `${prefix}-${index}`;
      const created = await request.post("/_emdash/api/content/categories", {
        headers, data: { slug, data: { title: `Camp collection ${index}` } },
      });
      expect(created.ok(), await created.text()).toBe(true);
      const { item } = (await created.json()).data;
      categories.push({ id: item.id, slug });
      if (index !== 52) {
        const published = await request.post(`/_emdash/api/content/categories/${item.id}/publish`, { headers });
        expect(published.ok(), await published.text()).toBe(true);
      }
    }
    const created = await request.post("/_emdash/api/content/products", {
      headers, data: { slug: productSlug, data: { title: productTitle, description: "A camp mug for the coffee kit." }, references: { categories: categories.map(category => category.id) } },
    });
    expect(created.ok(), await created.text()).toBe(true);
    pageId = (await created.json()).data.item.id as string;
    const itemId = await addPageProduct(request, pageId, { name: productTitle, sku: productSlug.toUpperCase() });
    await setStockStatus(request, itemId, "in-stock", { regular: "24", sale: "18" });
    const published = await request.post(`/_emdash/api/content/products/${pageId}/publish`, { headers });
    expect(published.ok(), await published.text()).toBe(true);

    const refsPath = `/_emdash/api/content/products/${pageId}/references/product_categories/parents`;
    const readRefs = async (url: string) => {
      const response = await request.get(url);
      expect(response.ok(), await response.text()).toBe(true);
      return (await response.json()).data as { parents: Array<{ slug: string }>; nextCursor?: string };
    };
    const first = await readRefs(`${refsPath}?limit=50`);
    expect(first.parents).toHaveLength(50);
    expect(first.nextCursor).toBeTruthy();
    const next = await readRefs(`${refsPath}?limit=50&cursor=${encodeURIComponent(first.nextCursor!)}`);
    const campaignSlug = next.parents.find(parent => parent.slug !== categories.at(-1)!.slug)?.slug;
    expect(campaignSlug, "there is a published category after the first reference page").toBeTruthy();

    // A new shopper has no admin state. Confirm Commerce's product itself is live and the
    // category is live, then follow the product card to the normal canonical product page.
    const shopper = await browser.newContext({ ...testInfo.project.use, storageState: { cookies: [], origins: [] } });
    try {
      const tab = await shopper.newPage();
      expect((await tab.goto(`/products/${productSlug}`))?.status()).toBe(200);
      await expect(tab.locator("[data-variant-price]")).toHaveText("$18.00");
      expect((await shopper.request.get(`/categories/${categories.at(-1)!.slug}`)).status()).toBe(404);
      const early = first.parents.find(parent => parent.slug !== categories.at(-1)!.slug)!;
      expect((await tab.goto(`/categories/${early.slug}`))?.status()).toBe(200);
      await expect(tab.locator(`[data-merch-item="${productSlug}"]`)).toHaveCount(1);
      const campaignPath = `/categories/${campaignSlug}`;
      expect((await tab.goto(campaignPath))?.status()).toBe(200);
      const card = tab.locator(`[data-merch-item="${productSlug}"]`);
      console.info(JSON.stringify({ category: "later published category", status: 200, listedProduct: await card.count(), authoritativeSale: "$18.00", draftCategory: 404 }));
      if (process.env.DINKUS_CATEGORY_PROOF) {
        await tab.screenshot({ path: `${process.env.DINKUS_CATEGORY_PROOF}/${testInfo.project.name}.png`, animations: "disabled" });
        // Record only the synthetic public category route for the visual auditor.
        console.info(JSON.stringify({ auditPath: campaignPath }));
      }
      await expect(card).toHaveCount(1, { timeout: 3_000 });
      await expect(card.locator("[data-product-price]")).toHaveText("$18.00", { timeout: 5_000 });
      await expect(card.locator("[data-merch-status]")).toHaveText("In stock", { timeout: 5_000 });
      await card.getByRole("link", { name: `View ${productTitle} details` }).click();
      await expect(tab).toHaveURL(new RegExp(`/products/${productSlug}$`, "u"));
    } finally {
      await shopper.close();
    }
  } finally {
    if (process.env.DINKUS_CATEGORY_KEEP_FIXTURE !== "1") {
      if (pageId) await request.post(`/_emdash/api/content/products/${pageId}/unpublish`, { headers });
      for (const category of categories) await request.delete(`/_emdash/api/content/categories/${category.id}`, { headers });
    }
  }
});
