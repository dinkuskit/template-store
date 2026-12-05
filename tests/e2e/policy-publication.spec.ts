import { expect, test } from "@playwright/test";

const headers = { "X-EmDash-Request": "1" };
const paragraph = (text: string, _key = "policy-paragraph") => ({
  _type: "block", _key, style: "normal", markDefs: [],
  children: [{ _type: "span", _key: "policy-text", text, marks: [] }],
});

for (const [slug, unset, text] of [
  ["returns", "data-return-policy-unset", "Contact the shop before mailing a return."],
  ["shipping", "data-shipping-policy-unset", "Contact the shop for a delivery update."],
] as const) {
  test(`a blank published ${slug} body does not describe a policy`, async ({ page, request }) => {
    test.setTimeout(90_000);
    expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
    const seeded = await request.get(`/_emdash/api/content/pages/${slug}`);
    expect(seeded.ok()).toBe(true);
    const { id, data } = (await seeded.json()).data.item;
    const route = `/_emdash/api/content/pages/${id}`;
    async function save(content: unknown) {
      const result = await request.put(`${route}?locale=en`, { headers, data: { data: { ...data, content } } });
      expect(result.ok(), await result.text()).toBe(true);
    }
    async function publish() {
      const result = await request.post(`${route}/publish?locale=en`, { headers });
      expect(result.ok(), await result.text()).toBe(true);
    }
    const body = page.locator("[data-policy-body]");
    const notice = page.locator(`[${unset}]`);
    const jsonLd = page.locator('script[type="application/ld+json"]');
    async function openPolicy() {
      const response = await page.goto(`/${slug}`);
      expect(response?.status()).toBe(200);
    }
    async function expectPublishedPolicy() {
      await expect(body).toBeVisible();
      await expect(notice).toHaveCount(0);
      await expect(jsonLd).toHaveCount(slug === "returns" ? 1 : 0);
      if (slug === "returns") {
        const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
        expect(canonical).toBeTruthy();
        expect(JSON.parse(await jsonLd.textContent() ?? "")).toMatchObject({
          "@type": "OnlineStore",
          hasMerchantReturnPolicy: { "@type": "MerchantReturnPolicy", merchantReturnLink: canonical },
        });
      }
    }
    await openPolicy();
    await expectPublishedPolicy();
    try {
      // Draft edits do not replace live policy until the merchant publishes them.
      await save([paragraph("   ")]);
      await openPolicy();
      await expectPublishedPolicy();

      await publish();
      await openPolicy();
      await expect(notice).toBeVisible();
      await expect(body).toHaveCount(0);
      await expect(jsonLd).toHaveCount(0);

      await save([paragraph("", "empty-paragraph"), paragraph(text)]);
      await publish();
      await openPolicy();
      await expect(body).toHaveText(text);
      await expectPublishedPolicy();
    } finally {
      await save(data.content);
      await publish();
    }
  });
}
