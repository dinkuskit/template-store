import { expect, test } from "@playwright/test";
import { COMMERCE_API, catalogOp, setStockStatus } from "./helpers/product-page";

const headers = { "X-EmDash-Request": "1" };

test("the public agent feed keeps a simple product's Commerce fulfillment", async ({ request, baseURL, playwright }, info) => {
  const admin = await request.get("/_emdash/api/auth/dev-bypass?redirect=/");
  expect(admin.ok()).toBe(true);
  const guest = await playwright.request.newContext({ baseURL });
  const savedPages: string[] = [];
  const fixtures = [
    { fulfillment: "digital", title: "Digital guide", regular: "6.00", minor: "600" },
    { fulfillment: "physical", title: "Printed guide", regular: "8.00", minor: "800" },
  ] as const;
  try {
    const expected = [];
    for (const fixture of fixtures) {
      const slug = `agent-feed-${fixture.fulfillment}-${info.project.name}`;
      const sku = slug.toUpperCase();
      const created = await request.post("/_emdash/api/content/products", {
        headers, data: { slug, data: { title: fixture.title } },
      });
      expect(created.ok(), await created.text()).toBe(true);
      const pageId: string = (await created.json()).data.item.id;
      savedPages.push(pageId);
      const { catalogItemId: id } = await catalogOp<{ catalogItemId: string }>(request, {
        op: "create", entryId: pageId, commandId: slug, name: fixture.title, sku, fulfillment: fixture.fulfillment,
      });
      await setStockStatus(request, id, "in-stock", { regular: fixture.regular, sale: "" });
      const published = await request.post(`/_emdash/api/content/products/${pageId}/publish`, { headers });
      expect(published.ok(), await published.text()).toBe(true);

      const projected = await guest.get(`${COMMERCE_API}/catalog/public/item?itemId=${encodeURIComponent(id)}`);
      expect(projected.ok()).toBe(true);
      const { variants } = (await projected.json()).data;
      expect(variants.options).toEqual([]);
      expect(variants.members).toMatchObject([{ catalogItemId: id, selections: [], fulfillment: fixture.fulfillment }]);
      expected.push({ id, sku, slug, ...fixture });
    }

    const response = await guest.get("/feeds/agent-catalog.json");
    expect(response.ok()).toBe(true);
    expect(response.headers()["content-type"]).toContain("application/json");
    const { products } = await response.json() as { products: Array<{ id: string; canonicalUrl: string }> };
    for (const item of expected) {
      const row = products.find(product => product.id === item.id);
      expect(row).toBeDefined();
      expect.soft(row, item.title).toMatchObject({
        sku: item.sku, title: item.title, fulfillment: item.fulfillment, price: { minor: item.minor },
      });
      expect(row).not.toHaveProperty("variants");
      expect(new URL(row!.canonicalUrl).pathname).toBe(`/products/${item.slug}`);
    }
  } finally {
    await guest.dispose();
    for (const pageId of savedPages) {
      await request.post(`/_emdash/api/content/products/${pageId}/unpublish`, { headers });
    }
  }
});
