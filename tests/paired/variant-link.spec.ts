import { expect, test } from "@playwright/test";

const commerce = process.env.DINKUS_PAIRED_RUNTIME_ID ?? "r_fjzjvld3ssb4j63o";
const headers = { "X-EmDash-Request": "1" };

test("a saved Size link redirects browsers to the product page and returns 404 for JSON after the merchant removes its price", async ({ page, browser }, testInfo) => {
  test.setTimeout(180_000);
  const { request } = page;
  expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  expect((await request.get("/_emdash/api/auth/dev-bypass?redirect=/")).ok()).toBe(true);
  expect((await request.get(`/_emdash/api/plugins/${commerce}/catalog/public`)).ok()).toBe(true);
  const catalog = async (data: Record<string, unknown>) => {
    const response = await request.post(`/_emdash/api/plugins/${commerce}/catalog`, { headers, data });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()).data;
  };
  const slug = `sized-tee-link-${testInfo.project.name}`;
  const sku = slug.toUpperCase();
  const created = await request.post("/_emdash/api/content/products", { headers, data: { slug, data: { title: "Sized tee" } } });
  expect(created.ok()).toBe(true);
  const { data } = await created.json();
  const pageId: string = (data.item ?? data).id;
  try {
    await expect.poll(async () => (await catalog({ op: "create", commandId: slug, name: "Sized tee", sku, entryId: pageId })).catalogItemId).toBeTruthy();
    const { catalogItemId: small } = await catalog({ op: "create", commandId: slug, name: "Sized tee", sku, entryId: pageId });
    const choice = await catalog({ op: "option", productId: small, optionId: "size", optionLabel: "Size", values: [
      { valueId: "small", label: "Small", member: { catalogItemId: small, fulfillment: "physical" } },
      { valueId: "large", label: "Large", member: { commandId: `${slug}-large`, name: "Sized tee", sku: `${sku}-L`, fulfillment: "physical" } },
    ] });
    const large = (choice.product.members as { catalogItemId: string }[]).find((member) => member.catalogItemId !== small)!.catalogItemId;
    expect((await catalog({ op: "prices", catalogItemId: small, regular: "24", sale: "", stockStatus: "in-stock" })).saved).not.toBe(false);
    expect((await catalog({ op: "prices", catalogItemId: large, productId: small, regular: "28", sale: "", stockStatus: "out-of-stock" })).saved).not.toBe(false);
    expect((await request.post(`/_emdash/api/content/products/${pageId}/publish`, { headers })).ok()).toBe(true);

    const { baseURL, viewport, isMobile, hasTouch } = testInfo.project.use;
    const shopper = await browser.newContext({ baseURL, viewport, isMobile, hasTouch, javaScriptEnabled: false });
    try {
      const link = `/variants/${large}`;
      const productPath = `/products/${slug}`;
      const listed = await shopper.request.get(link, { maxRedirects: 0 });
      expect(listed.status()).toBe(302);
      expect(listed.headers().location).toBe(`${productPath}?variant=${large}`);
      const product = await shopper.newPage();
      expect((await product.goto(link))?.status()).toBe(200);
      await expect(product.locator("[data-product-status]")).toHaveText("Out of stock");
      await expect(product.locator("[data-variant-price]")).toHaveText("$28.00");

      // Clearing Regular takes only Large off the shop; Commerce still returns the family with Small.
      expect((await catalog({ op: "prices", catalogItemId: large, productId: small, regular: "", sale: "" })).saved).not.toBe(false);
      const { data: family } = await (await shopper.request.get(`/_emdash/api/plugins/${commerce}/catalog/public/item?itemId=${large}`)).json();
      expect(family).toMatchObject({ id: small, variants: { members: [{ catalogItemId: small }] } });
      const html = await shopper.request.get(link, { maxRedirects: 0 });
      const json = await shopper.request.get(link, { headers: { accept: "application/json" } });
      const result = {
        browser: { status: html.status(), location: html.headers().location ?? null, cacheControl: html.headers()["cache-control"] ?? null },
        json: { status: json.status(), body: await json.json() },
      };
      await testInfo.attach("saved-size-link", { body: JSON.stringify(result), contentType: "application/json" });
      expect(result).toMatchObject({
        browser: { status: 302, location: productPath, cacheControl: "no-store" },
        json: { status: 404, body: { ok: false, error: { code: "NOT_FOUND" } } },
      });
      const stillListed = await shopper.request.get(`/variants/${small}`, { maxRedirects: 0 });
      expect(stillListed.status()).toBe(302);
      expect(stillListed.headers().location).toBe(`${productPath}?variant=${small}`);
    } finally {
      await shopper.close();
    }
  } finally {
    expect((await request.post(`/_emdash/api/content/products/${pageId}/unpublish`, { headers })).ok()).toBe(true);
  }
});
