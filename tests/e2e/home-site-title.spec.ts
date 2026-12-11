import { expect, test } from "@playwright/test";

const headers = { "X-EmDash-Request": "1" };
const defaultTitle = "DinkusKit Store Starter";

test("the home tab uses the store name with or without a published Home page", async ({ page, request }) => {
  test.setTimeout(120_000);
  expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  const settings = "/_emdash/api/settings";
  const currentSettings = await request.get(settings);
  expect(currentSettings.ok()).toBe(true);
  const original = (await currentSettings.json()).data.title;
  const currentHome = await request.get("/_emdash/api/content/pages/home");
  expect(currentHome.ok()).toBe(true);
  const homeRoute = `/_emdash/api/content/pages/${(await currentHome.json()).data.item.id}`;
  const setTitle = async (title: string) => {
    expect((await request.post(settings, { headers, data: { title } })).ok()).toBe(true);
  };
  const home = async (expected: string, composed: boolean) => {
    expect((await page.goto("/"))?.status()).toBe(200);
    await expect(page.locator("[data-cms-composition]")).toHaveCount(composed ? 1 : 0);
    await expect(page.locator(".store-header__mark")).toHaveText(expected);
    await expect(page.locator(".store-footer__brand-mark")).toHaveText(expected);
    await expect(page).toHaveTitle(expected, { timeout: 5_000 });
    if (!composed) await expect(page.locator("[data-home-default] h1")).toHaveText(expected);
  };
  let unpublished = false;
  try {
    const name = "Quarry & Finch Workshop";
    await setTitle(` ${name} `);
    await home(name, true);
    await setTitle("");
    await home(defaultTitle, true);
    await setTitle(` ${name} `);
    expect((await request.post(`${homeRoute}/unpublish`, { headers })).ok()).toBe(true);
    unpublished = true;
    await home(name, false);
    await setTitle("");
    await home(defaultTitle, false);
  } finally {
    if (unpublished) expect((await request.post(`${homeRoute}/publish`, { headers })).ok()).toBe(true);
    await setTitle(typeof original === "string" ? original : "");
  }
});
