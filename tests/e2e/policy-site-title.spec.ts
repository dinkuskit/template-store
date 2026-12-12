import { expect, test } from "@playwright/test";

const settings = "/_emdash/api/settings";
const headers = { "X-EmDash-Request": "1" };
const defaultTitle = "DinkusKit Store Starter";

test("policy titles and the published returns link identify the store named in settings", async ({ page, request }) => {
  test.setTimeout(120_000);
  expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  const currentSettings = await request.get(settings);
  expect(currentSettings.ok()).toBe(true);
  const originalTitle = (await currentSettings.json()).data.title;
  const currentReturns = await request.get("/_emdash/api/content/pages/returns");
  expect(currentReturns.ok()).toBe(true);
  const returnsRoute = `/_emdash/api/content/pages/${(await currentReturns.json()).data.item.id}`;
  const setTitle = async (title: string) => {
    expect((await request.post(settings, { headers, data: { title } })).ok()).toBe(true);
  };

  const readPolicy = async (slug: "shipping" | "returns", brand: string, published = true) => {
    expect((await page.goto(`/${slug}`))?.status()).toBe(200);
    const heading = await page.getByRole("heading", { level: 1 }).innerText();
    await expect(page).toHaveTitle(`${heading} | ${brand}`, { timeout: 5_000 });
    await expect(page.locator(".store-header__mark")).toHaveText(brand);
    await expect(page.locator(".store-footer__brand-mark")).toHaveText(brand);
    await expect(page.locator("[data-policy-body]")).toHaveCount(published ? 1 : 0);
    const scripts = page.locator('script[type="application/ld+json"]');
    if (slug === "returns" && published) {
      await expect(scripts).toHaveCount(1);
      const origin = new URL(page.url()).origin;
      expect(JSON.parse(await scripts.innerText())).toEqual({
        "@context": "https://schema.org",
        "@type": "OnlineStore",
        name: brand,
        url: `${origin}/`,
        hasMerchantReturnPolicy: { "@type": "MerchantReturnPolicy", merchantReturnLink: `${origin}/returns` },
      });
    } else {
      await expect(scripts).toHaveCount(0);
    }
  };

  let unpublished = false;
  try {
    const brand = 'Quarry & Finch "Workshop"';
    await setTitle(` ${brand} `);
    await readPolicy("shipping", brand);
    await readPolicy("returns", brand);
    await setTitle("");
    await readPolicy("shipping", defaultTitle);
    await readPolicy("returns", defaultTitle);
    await setTitle(brand);
    expect((await request.post(`${returnsRoute}/unpublish`, { headers })).ok()).toBe(true);
    unpublished = true;
    await readPolicy("returns", brand, false);
    await expect(page.locator("[data-return-policy-unset]")).toBeVisible();
    expect((await request.post(`${returnsRoute}/publish`, { headers })).ok()).toBe(true);
    unpublished = false;
    await readPolicy("returns", brand);
  } finally {
    if (unpublished) expect((await request.post(`${returnsRoute}/publish`, { headers })).ok()).toBe(true);
    await setTitle(typeof originalTitle === "string" ? originalTitle : "");
  }
});
