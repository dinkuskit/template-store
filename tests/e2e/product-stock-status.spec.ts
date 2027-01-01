import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { catalogOp, COMMERCE_API, COMMERCE_SKU_INDEX } from "./helpers/product-page";
import { proofDatabase } from "./helpers/store-paths";

const headers = { "X-EmDash-Request": "1" };

test("variant availability is a retained polite status without moving picker focus", async ({ page, request }) => {
  test.setTimeout(180_000);
  expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  // The existing demo seed has Black/Large sold out and Black/Medium in stock.
  await page.goto("/");
  await page.goto("/products/demo-hoodie");
  const status = page.locator("[data-product-status]");
  for (const label of await page.locator(".product-variant").all()) {
    const box = await label.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
  }
  if (page.viewportSize()!.width <= 768) {
    for (const control of await page.locator("[data-add-to-cart-qty], [data-add-to-cart-qty-step]").all()) {
      const box = await control.boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(44);
      expect(box?.height).toBeGreaterThanOrEqual(44);
    }
  }
  await expect(status).toHaveText("In stock");
  await expect(status).toHaveRole("status");
  await expect(status).toHaveAttribute("aria-atomic", "true");
  // The live region must exist before the browser changes its text (including JS-off).
  const html = await (await request.get("/products/demo-hoodie")).text();
  expect(html).toMatch(/<p\b[^>]*data-product-status[^>]*role="status"[^>]*aria-atomic="true"/);
  const retained = await status.elementHandle();
  const large = page.locator('[data-variant-choice][value="Large"]');
  await large.focus();
  await large.press("Space");
  await expect(large).toBeChecked();
  await expect(large).toBeFocused();
  await expect(status).toHaveText("Out of stock");
  await expect(status).toHaveAttribute("data-availability-status", "out-of-stock");
  await expect(page.locator("[data-add-to-cart]")).toBeDisabled();
  await expect(status).toHaveRole("status");
  expect(await status.evaluate((node, original) => node === original, retained)).toBe(true);
  await large.press("ArrowLeft");
  const medium = page.locator('[data-variant-choice][value="Medium"]');
  await expect(medium).toBeChecked();
  await expect(medium).toBeFocused();
  await expect(status).toHaveText("In stock");
  await expect(status).toHaveAttribute("aria-atomic", "true");
  expect(await status.evaluate((node, original) => node === original, retained)).toBe(true);

  // A simple product's static availability is not a live region.
  await page.goto("/products/demo-socks");
  await expect(status).toHaveText("Out of stock");
  await expect(status).not.toHaveAttribute("role");
  await expect(status).not.toHaveAttribute("aria-atomic");
});

test("Back from cart shows the offer for the restored size", async ({ page, request }) => {
  test.setTimeout(180_000);
  expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  await page.goto("/products/demo-hoodie");
  await expect(page.locator("[data-product-price] [data-rough-callout]")).toBeAttached();
  const canonicalHref = await page.locator('link[rel="canonical"]').getAttribute("href");
  expect(canonicalHref).toMatch(/\/products\/demo-hoodie$/u);
  const add = page.locator("[data-add-to-cart]");
  const price = page.locator("[data-variant-price]");
  const sku = page.locator("[data-product-sku]");
  const offer = page.locator("[data-product-jsonld]");
  for (const size of ["Medium", "Large"]) {
    const option = page.locator(`[data-variant-choice][value="${size}"]`);
    await option.check();
    await expect(price).toHaveText("$60.00");
    const id = await add.getAttribute("data-add-to-cart");
    const code = await sku.innerText();
    const json = await offer.textContent();
    await expect.poll(() => new URL(page.url()).searchParams.get("variant")).toBe(id);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", canonicalHref!);
    await page.locator("[data-guest-cart-nav]").click();
    await expect(page).toHaveURL(/\/cart$/u);
    await page.goBack();
    await expect(option).toBeChecked();
    await expect.poll(() => new URL(page.url()).searchParams.get("variant")).toBe(id);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", canonicalHref!);
    await expect(add).toHaveAttribute("data-add-to-cart", id!);
    await expect(price).toHaveText("$60.00");
    await expect(sku).toHaveText(code);
    await expect(page.locator("[data-product-status]")).toHaveText(size === "Large" ? "Out of stock" : "In stock");
    if (size === "Large") await expect(add).toBeDisabled();
    else await expect(add).toBeEnabled();
    expect(await offer.textContent()).toBe(json);
    if (size === "Medium") {
      await page.reload();
      await expect(page.locator("[data-product-price] [data-rough-callout]")).toBeAttached();
      await expect(option).toBeChecked();
      await expect(price).toHaveText("$60.00");
      await expect(sku).toHaveText(code);
      await expect(page.locator("[data-product-status]")).toHaveText("In stock");
      await expect(add).toHaveAttribute("data-add-to-cart", id!);
      expect(new URL(page.url()).searchParams.get("variant")).toBe(id);
    }
  }
});

test("variant URL sync skips initial loads, replaces stale variant, and preserves query, hash, state, and history length", async ({ page, request }) => {
  test.setTimeout(180_000);
  expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  await page.addInitScript(() => {
    const win = window as unknown as { __replaceStateCalls?: number };
    win.__replaceStateCalls = 0;
    const original = history.replaceState.bind(history);
    history.replaceState = function (...args: Parameters<History["replaceState"]>) {
      win.__replaceStateCalls = (win.__replaceStateCalls ?? 0) + 1;
      return original(...args);
    };
  });

  // Bare load must not rewrite the URL.
  await page.goto("/products/demo-hoodie");
  await expect(page.locator("[data-product-price] [data-rough-callout]")).toBeAttached();
  expect(await page.evaluate(() => (window as unknown as { __replaceStateCalls: number }).__replaceStateCalls)).toBe(0);
  expect(new URL(page.url()).search).toBe("");
  await expect(page.locator('[data-variant-choice][value="Black"]')).toBeChecked();
  await expect(page.locator('[data-variant-choice][value="Small"]')).toBeChecked();

  const members = JSON.parse(await page.locator("[data-variant-members]").textContent() ?? "[]") as {
    id: string;
    values: Record<string, string>;
  }[];
  const mediumId = members.find((m) => m.values.Color === "Black" && m.values.Size === "Medium")?.id ?? "";
  const hgMediumId = members.find((m) => m.values.Color === "Heather gray" && m.values.Size === "Medium")?.id ?? "";
  expect(mediumId).not.toBe("");
  expect(hgMediumId).not.toBe("");

  // Stale inbound ?variant=does-not-exist must fall back cleanly without calling replaceState on load.
  await page.goto("/products/demo-hoodie?variant=does-not-exist&utm_source=news");
  await expect(page.locator("[data-product-price] [data-rough-callout]")).toBeAttached();
  expect(await page.evaluate(() => (window as unknown as { __replaceStateCalls: number }).__replaceStateCalls)).toBe(0);
  expect(new URL(page.url()).searchParams.get("variant")).toBe("does-not-exist");
  await expect(page.locator('[data-variant-choice][value="Small"]')).toBeChecked();
  await expect(page.locator("[data-variant-price]")).toHaveText("$56.00");
  await expect(page.locator("[data-product-status]")).toHaveText("In stock");

  // Picking a variant replaces the stale ?variant cleanly (single variant param).
  await page.locator('[data-variant-choice][value="Medium"]').check();
  await expect(page.locator("[data-variant-price]")).toHaveText("$60.00");
  await expect.poll(() => new URL(page.url()).searchParams.getAll("variant")).toEqual([mediumId]);
  expect(new URL(page.url()).searchParams.get("utm_source")).toBe("news");
  expect(await page.evaluate(() => (window as unknown as { __replaceStateCalls: number }).__replaceStateCalls)).toBe(1);

  // Preserve unrelated repeated/encoded query params, #hash, history.state, and history.length.
  await page.goto("/products/demo-hoodie?utm_source=email&tag=a&tag=b&note=hello%20world#details");
  await expect(page.locator("[data-product-price] [data-rough-callout]")).toBeAttached();
  expect(await page.evaluate(() => (window as unknown as { __replaceStateCalls: number }).__replaceStateCalls)).toBe(0);
  const beforeLength = await page.evaluate(() => {
    history.replaceState({ source: "bookmark", count: 2 }, "", location.href);
    (window as unknown as { __replaceStateCalls: number }).__replaceStateCalls = 0;
    return history.length;
  });

  await page.locator('[data-variant-choice][value="Medium"]').check();
  await expect.poll(() => new URL(page.url()).searchParams.get("variant")).toBe(mediumId);
  let parsed = new URL(page.url());
  expect(parsed.searchParams.get("utm_source")).toBe("email");
  expect(parsed.searchParams.getAll("tag")).toEqual(["a", "b"]);
  expect(parsed.searchParams.get("note")).toBe("hello world");
  expect(parsed.hash).toBe("#details");
  expect(await page.evaluate(() => ({ state: history.state, length: history.length, calls: (window as unknown as { __replaceStateCalls: number }).__replaceStateCalls })))
    .toEqual({ state: { source: "bookmark", count: 2 }, length: beforeLength, calls: 1 });

  await page.locator('[data-variant-choice][value="Heather gray"]').check();
  await expect.poll(() => new URL(page.url()).searchParams.get("variant")).toBe(hgMediumId);
  parsed = new URL(page.url());
  expect(parsed.searchParams.get("utm_source")).toBe("email");
  expect(parsed.searchParams.getAll("tag")).toEqual(["a", "b"]);
  expect(parsed.searchParams.get("note")).toBe("hello world");
  expect(parsed.hash).toBe("#details");
  expect(await page.evaluate(() => ({ state: history.state, length: history.length, calls: (window as unknown as { __replaceStateCalls: number }).__replaceStateCalls })))
    .toEqual({ state: { source: "bookmark", count: 2 }, length: beforeLength, calls: 2 });

  // No-op change when URL already matches must not invoke replaceState again.
  await page.locator('[data-variant-choice][value="Heather gray"]').dispatchEvent("change");
  expect(await page.evaluate(() => (window as unknown as { __replaceStateCalls: number }).__replaceStateCalls)).toBe(2);
});

test("unmatched variant combination deletes ?variant while preserving unrelated query params", async ({ browser, request }, testInfo) => {
  test.setTimeout(180_000);
  expect((await request.get("/_emdash/api/auth/dev-bypass?redirect=/")).ok()).toBe(true);
  expect((await request.get(`${COMMERCE_API}/catalog/public`)).ok()).toBe(true);
  await expect.poll(() => execFileSync("sqlite3", [proofDatabase,
    "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'uidx_plugin_%'",
  ], { encoding: "utf8" }), { timeout: 90_000 }).toContain(COMMERCE_SKU_INDEX);

  const sku = `SPARSE-${testInfo.project.name}`.toUpperCase();
  const slug = sku.toLowerCase();
  const created = await request.post("/_emdash/api/content/products", { headers, data: { slug, data: { title: "Sparse tee" } } });
  expect(created.ok(), await created.text()).toBe(true);
  const entry = (await created.json()).data;
  const pageId: string = (entry.item ?? entry).id;
  const context = await browser.newContext({
    viewport: testInfo.project.use.viewport,
    isMobile: testInfo.project.use.isMobile,
    hasTouch: testInfo.project.use.hasTouch,
  });
  try {
    const { catalogItemId: small } = await catalogOp<{ catalogItemId: string }>(request, {
      op: "create", commandId: sku, entryId: pageId, name: "Sparse tee", sku,
    });
    const opt1 = await catalogOp<{ product: { revision: number; members: { catalogItemId: string }[] } }>(request, {
      op: "option", productId: small, optionId: "size", optionLabel: "Size", values: [
        { valueId: "small", label: "Small", member: { catalogItemId: small, fulfillment: "physical" } },
        { valueId: "large", label: "Large", member: { commandId: `${sku}-L`, name: "Sparse tee", sku: `${sku}-L`, fulfillment: "physical" } },
      ],
    });
    const [, large] = opt1.product.members.map((member) => member.catalogItemId);
    expect(large).toBeTruthy();
    await catalogOp(request, {
      op: "option",
      productId: small,
      expectedRevision: opt1.product.revision,
      optionId: "color",
      optionLabel: "Color",
      values: [{ valueId: "black", label: "Black" }, { valueId: "red", label: "Red" }],
      members: [
        { catalogItemId: small, valueId: "black", fulfillment: "physical" },
        { catalogItemId: large!, valueId: "red", fulfillment: "physical" },
      ],
    });
    for (const [id, regular] of [[small, "24"], [large!, "28"]]) {
      const saved = await catalogOp<{ saved: boolean }>(request, {
        op: "prices", catalogItemId: id, productId: small, regular, sale: "", stockStatus: "in-stock",
      });
      expect(saved.saved).toBe(true);
    }
    expect((await request.post(`/_emdash/api/content/products/${pageId}/publish`, { headers })).ok()).toBe(true);

    const shopper = await context.newPage();
    await shopper.goto(`/products/${slug}?utm_source=sparse#picker`);
    await expect(shopper.locator("[data-product-price] [data-rough-callout]")).toBeAttached();
    await expect(shopper.locator('[data-variant-choice][value="Black"]')).toBeChecked();
    await expect(shopper.locator('[data-variant-choice][value="Small"]')).toBeChecked();

    // Pick Red + Large (valid member) -> ?variant=<large> set while preserving utm_source and hash.
    await shopper.locator('[data-variant-choice][value="Red"]').check();
    await expect(shopper.locator("[data-product-status]")).toHaveText("Unavailable");
    expect(new URL(shopper.url()).searchParams.has("variant")).toBe(false);

    await shopper.locator('[data-variant-choice][value="Large"]').check();
    await expect.poll(() => new URL(shopper.url()).searchParams.get("variant")).toBe(large);
    await expect(shopper.locator("[data-variant-price]")).toHaveText("$28.00");
    await expect(shopper.locator("[data-add-to-cart]")).toBeEnabled();

    // Switch Color to Black (Black + Large is unmatched, view.member === null) -> ?variant deleted.
    await shopper.locator('[data-variant-choice][value="Black"]').check();
    await expect.poll(() => new URL(shopper.url()).searchParams.has("variant")).toBe(false);
    const parsed = new URL(shopper.url());
    expect(parsed.searchParams.get("utm_source")).toBe("sparse");
    expect(parsed.hash).toBe("#picker");
    await expect(shopper.locator("[data-product-price]")).toBeHidden();
    await expect(shopper.locator("[data-product-status]")).toHaveText("Unavailable");
    await expect(shopper.locator("[data-add-to-cart]")).toBeDisabled();
    await expect(shopper.locator("[data-add-to-cart]")).toHaveText("Unavailable");
  } finally {
    await context.close();
    expect((await request.post(`/_emdash/api/content/products/${pageId}/unpublish`, { headers })).ok()).toBe(true);
  }
});

test("history.replaceState throwing does not prevent price, SKU, stock, JSON-LD, or Add button updates", async ({ page, request }) => {
  test.setTimeout(180_000);
  expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto("/products/demo-hoodie");
  await expect(page.locator("[data-product-price] [data-rough-callout]")).toBeAttached();
  const members = JSON.parse(await page.locator("[data-variant-members]").textContent() ?? "[]") as {
    id: string;
    sku?: string;
    values: Record<string, string>;
  }[];
  const mediumId = members.find((m) => m.values.Color === "Black" && m.values.Size === "Medium")?.id ?? "";
  expect(mediumId).not.toBe("");

  await page.evaluate(() => {
    history.replaceState = () => {
      throw new DOMException("Throttled", "SecurityError");
    };
  });

  await page.locator('[data-variant-choice][value="Medium"]').check();
  await expect(page.locator("[data-variant-price]")).toHaveText("$60.00");
  await expect(page.locator("[data-product-sku]")).toHaveText("SKU DEMO-HOSTED-HOODIE-M");
  await expect(page.locator("[data-product-status]")).toHaveText("In stock");
  await expect(page.locator("[data-add-to-cart]")).toHaveAttribute("data-add-to-cart", mediumId);
  await expect(page.locator("[data-add-to-cart]")).toBeEnabled();
  const mediumJsonLd = JSON.parse(await page.locator("[data-product-jsonld]").textContent() ?? "{}");
  expect(mediumJsonLd.sku).toBe("DEMO-HOSTED-HOODIE-M");
  expect(mediumJsonLd.offers).toMatchObject({ price: "60.00", availability: "https://schema.org/InStock" });
  expect(new URL(page.url()).search).toBe("");

  await page.locator('[data-variant-choice][value="Large"]').check();
  await expect(page.locator("[data-product-sku]")).toHaveText("SKU DEMO-HOSTED-HOODIE-L");
  await expect(page.locator("[data-product-status]")).toHaveText("Out of stock");
  await expect(page.locator("[data-add-to-cart]")).toBeDisabled();
  await expect(page.locator("[data-add-to-cart]")).toHaveText("Sold out");
  const largeJsonLd = JSON.parse(await page.locator("[data-product-jsonld]").textContent() ?? "{}");
  expect(largeJsonLd.sku).toBe("DEMO-HOSTED-HOODIE-L");
  expect(largeJsonLd.offers).toMatchObject({ price: "60.00", availability: "https://schema.org/OutOfStock" });
  expect(pageErrors).toEqual([]);
});
