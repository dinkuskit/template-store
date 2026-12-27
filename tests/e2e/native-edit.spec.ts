import { expect, test, type Locator } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { listCatalog, sellProduct } from "./helpers/product-page";

const headers = { "X-EmDash-Request": "1" };
const copy = (text: string) => [{ _type: "block", _key: "copy", style: "normal", markDefs: [],
  children: [{ _type: "span", _key: "span", text, marks: [] }] }];

test("native Edit opens the rendered entry and field while shoppers see no toolbar", async ({ page, context, browser, baseURL }, info) => {
  test.setTimeout(360_000);
  expect(new URL(baseURL!).hostname).toBe("127.0.0.1");
  const proof = `runs/merchant-edit/${info.project.name}`;
  await mkdir(proof, { recursive: true });
  const guest = await browser.newPage();
  const api = page.request;
  const fields = "/_emdash/api/schema/collections/pages/fields";
  const pages = "/_emdash/api/content/pages";
  const suffix = info.project.name.replace(/[^a-z0-9]/g, "");
  const slug = "edit-" + suffix;
  const route = (id: string) => pages + "/" + id;
  const originals = new Map<string, Record<string, unknown>>();
  async function publish(path: string, data?: Record<string, unknown>) {
    if (data) expect((await api.put(path + "?locale=en", { headers, data: { data } })).ok()).toBe(true);
    expect((await api.post(path + "/publish?locale=en", { headers })).ok()).toBe(true);
  }
  async function open(path: string, name: string) {
    const response = await page.goto(path);
    expect(response?.status()).toBe(200);
    await expect(page.getByRole("checkbox", { name: "Edit mode" })).toBeChecked();
    if (name !== "duplicate" && name !== "short" && name !== "sections") {
      await expect(page.locator("main [data-emdash-ref] .emdash-inline-editor").first()).toBeVisible({ timeout: 90000 });
    }
    await page.screenshot({ path: `${proof}/${name}-edit.png`, animations: "disabled" });
    expect((await guest.goto(path))?.status()).toBe(200);
    await expect(guest.locator("[data-emdash-ref], #emdash-toolbar, .emdash-inline-editor")).toHaveCount(0);
    await expect(guest.getByRole("checkbox", { name: "Edit mode" })).toHaveCount(0);
    await expect(guest.getByRole("button", { name: "Hide toolbar" })).toHaveCount(0);
    await guest.screenshot({ path: `${proof}/${name}-shop.png`, animations: "disabled" });
  }
  async function click(target: Locator, id: string, field: string, collection = "pages") {
    await expect(target).toBeVisible();
    const ref = await target.evaluate(el => el.closest("[data-emdash-ref]")?.getAttribute("data-emdash-ref"));
    expect(JSON.parse(ref ?? "null")).toMatchObject({ collection, id, field });
    if (["title", "description", "intro"].includes(field)) {
      await target.click();
      await expect(target).toHaveAttribute("data-emdash-editing", "");
      await expect(target).toHaveAttribute("contenteditable", "plaintext-only");
      await expect(target).toBeFocused();
      await target.press("Escape");
      return;
    }
    if (field === "content" || field === "summary") {
      await target.click();
      await expect(page.locator("main [data-emdash-ref] .emdash-inline-editor").first()).toBeFocused();
      return;
    }
    const [editor] = await Promise.all([page.waitForEvent("popup", { timeout: 30000 }), target.click()]);
    try {
      await expect(editor).toHaveURL(url => url.origin === baseURL &&
        url.pathname === `/_emdash/admin/content/${collection}/${id}` && url.searchParams.get("field") === field);
    } finally {
      await editor.close();
    }
  }
  expect((await api.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  await context.addCookies([{ name: "emdash-edit-mode", value: "true", url: baseURL! }]);
  let addedIntro = false;
  let pageId: string | undefined;
  let productId: string | undefined;
  try {
    // The starter renders an optional intro when a store extends its Pages schema.
    const schema = await api.get("/_emdash/api/schema/collections/pages?includeFields=true");
    const hasIntro = (await schema.json()).data.item.fields.some((f: { slug: string }) => f.slug === "intro");
    if (!hasIntro) {
      const added = await api.post(fields, { headers, data: { slug: "intro", label: "Intro", type: "string", validation: null, options: {} } });
      expect(added.status()).toBe(201);
      addedIntro = true;
    }
    for (const key of ["home", "shipping", "returns"]) {
      const { id, data } = (await (await api.get(route(key))).json()).data.item;
      originals.set(id, data);
      if (key === "home") {
        const hero = data.layout.find((block: { _type: string }) => block._type === "store_hero");
        expect(hero).toBeTruthy();
        const layout = ["first", "second"].map(k => ({ ...hero, _key: k, headline: "Same words" }));
        const created = await api.post(pages, { headers, data: { slug, status: "draft", data: { title: "Story", layout } } });
        expect(created.status()).toBe(201);
        const story: string = (await created.json()).data.item.id;
        pageId = story;
        await publish(route(story));
        await open("/" + slug, "duplicate");
        for (const k of ["first", "second"]) {
          const heading = page.locator(`[data-canvas-block="${k}"] [data-canvas-field="headline"]`);
          await expect(heading).toHaveText("Same words");
          await click(heading, story, "layout");
        }
        const multiLayout = [
          { ...hero, _key: "hero-section", eyebrow: "Featured", headline: "Spring lineup", deck: "Durable everyday goods." },
          { _type: "query_card", _version: 1, _key: "query-section", heading: "Latest notes", source: "pages", limit: 1 },
          { _type: "collapsible_section", _version: 1, _key: "faq-section", heading: "Care instructions", open_by_default: true, content: copy("Machine wash cold.") },
          { _type: "spec_table", _version: 1, _key: "specs-section", heading: "Materials", rows: [{ label: "Fabric", value: "Heavy cotton" }] },
        ];
        await publish(route(id), { ...data, layout: multiLayout });
        await open("/", "sections");
        await expect(page.locator('[data-canvas-block="hero-section"] [data-canvas-field="eyebrow"]')).toHaveText("Featured");
        await expect(page.locator('[data-canvas-block="hero-section"] [data-canvas-field="headline"]')).toHaveText("Spring lineup");
        await expect(page.locator('[data-canvas-block="hero-section"] [data-canvas-field="deck"]')).toHaveText("Durable everyday goods.");
        await expect(page.locator('[data-canvas-block="query-section"] [data-canvas-field="heading"]')).toHaveText("Latest notes");
        await expect(page.locator('[data-canvas-block="faq-section"] [data-canvas-field="heading"]')).toHaveText("Care instructions");
        await expect(page.locator('[data-canvas-block="specs-section"] [data-canvas-field="heading"]')).toHaveText("Materials");
        await expect(guest.locator('[data-canvas-block="hero-section"] [data-canvas-field="eyebrow"]')).toHaveText("Featured");
        await expect(guest.locator('[data-canvas-block="hero-section"] [data-canvas-field="deck"]')).toHaveText("Durable everyday goods.");
        await expect(guest.locator('[data-canvas-block="query-section"] [data-canvas-field="heading"]')).toHaveText("Latest notes");
        await expect(guest.locator('[data-canvas-block="faq-section"] [data-canvas-field="heading"]')).toHaveText("Care instructions");
        await expect(guest.locator('[data-canvas-block="specs-section"] [data-canvas-field="heading"]')).toHaveText("Materials");
        await click(page.locator('[data-canvas-block="query-section"] [data-canvas-field="heading"]'), id, "layout");
        await click(page.locator('[data-canvas-block="faq-section"] [data-canvas-field="heading"]'), id, "layout");
        await click(page.locator('[data-canvas-block="specs-section"] [data-canvas-field="heading"]'), id, "layout");
        await publish(route(story), { title: "Story", layout: [], content: copy("A story.") });
        await open("/" + slug, "story");
        await click(page.locator("main h1"), story, "title");
        await click(page.getByText("A story.", { exact: true }), story, "content");
        await publish(route(id), { ...data, layout: [], content: copy("On the homepage.") });
        await open("/", "legacy");
        await click(page.getByText("On the homepage.", { exact: true }), id, "content");
      } else {
        await publish(route(id), { ...data, intro: "Read this first.", content: copy("Contact the store.") });
        await open("/" + key, key);
        await click(page.locator(".policy-card h1"), id, "title");
        await click(page.locator(".policy-card__intro"), id, "intro");
        await click(page.locator("[data-policy-body] p").first(), id, "content");
      }
    }
    const product = { title: "Test mug", description: "Simple description." };
    const { pageId: pid, itemId } = await sellProduct(api, {
      slug: "cup-" + suffix, sku: slug.toUpperCase(), regular: "12.50", title: "Commerce mug", data: product,
    });
    productId = pid;
    await open("/products/cup-" + suffix, "short");
    await click(page.locator(".product-detail__description"), pid, "description", "products");
    const linked = (await listCatalog(api)).find(entry => entry.catalogItemId === itemId);
    expect(linked).toBeDefined();
    await expect(page.locator("main h1")).toHaveText(linked!.name);
    await expect(page.locator("[data-product-price]").first()).toBeVisible();
    expect(await page.locator("main h1, [data-product-price], [data-product-sku]").evaluateAll(
      els => els.every(el => !el.closest("[data-emdash-ref]")))).toBe(true);
    await publish("/_emdash/api/content/products/" + pid, { ...product, summary: copy("Rich description."),
      details: [{ _type: "rich_text", _version: 1, _key: "detail", content: copy("Hand wash only.") }] });
    await open("/products/cup-" + suffix, "rich");
    await click(page.getByText("Rich description.", { exact: true }), pid, "summary", "products");
    await click(page.getByText("Hand wash only.", { exact: true }), pid, "details", "products");
  } finally {
    await guest.close();
    if (productId) await api.delete("/_emdash/api/content/products/" + productId, { headers });
    if (pageId) await api.delete(route(pageId), { headers });
    for (const [id, data] of originals) await publish(route(id), data);
    if (addedIntro) expect((await api.delete(fields + "/intro", { headers })).ok()).toBe(true);
  }
});

test("Publish in Edit mode sends a pending product rename to Commerce", async ({ page, context, browser, baseURL }, info) => {
  test.setTimeout(150_000);
  expect(new URL(baseURL!).hostname).toBe("127.0.0.1");
  const api = page.request;
  expect((await api.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  await context.addCookies([{ name: "emdash-edit-mode", value: "true", url: baseURL! }]);
  const slug = "rename-" + info.project.name;
  const { pageId, itemId } = await sellProduct(api, {
    slug, sku: slug.toUpperCase(), regular: "18.00", title: "Porch cup", data: { description: "Stoneware." },
  });
  const path = "/_emdash/api/content/products/" + pageId;
  const guest = await browser.newPage();
  try {
    // Save a title in Products, then finish the description on the storefront.
    expect((await api.put(path, { headers, data: { data: { title: "Trail mug" } } })).ok()).toBe(true);
    await page.goto("/products/" + slug);
    const description = page.locator(".product-detail__description");
    await description.click();
    await expect(description).toHaveAttribute("data-emdash-editing", "");
    await description.fill("Enamel finish.");
    const saved = page.waitForResponse(r => r.request().method() === "PUT" && new URL(r.url()).pathname === path);
    await description.press("Enter");
    expect((await saved).ok()).toBe(true);
    await guest.goto("/products/" + slug);
    await expect(guest.locator("main h1")).toHaveText("Porch cup");
    await expect(guest.locator(".product-detail__description")).toHaveText("Stoneware.");
    await page.locator("#emdash-tb-publish").click();
    await expect(page.locator("main h1")).toHaveText("Trail mug");
    await guest.reload();
    await expect(guest.locator("main h1")).toHaveText("Trail mug");
    await expect(guest.locator(".product-detail__description")).toHaveText("Enamel finish.");
    expect((await listCatalog(api)).find(item => item.catalogItemId === itemId)?.name).toBe("Trail mug");
  } finally {
    await guest.close();
    await api.delete(path, { headers });
  }
});
