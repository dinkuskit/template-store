import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { addPageProduct, catalogOp } from "./helpers/product-page";

// template-sells-anything-20261027 and template-rich-product-page-20261027:
// any kind of product gets a page, the page carries the owner's rich summary and
// sections, and Commerce's ordered pictures are browsable without a script.
const csrf = { "X-EmDash-Request": "1" };

function unwrap<T>(body: unknown): T {
  return (typeof body === "object" && body !== null && "data" in body ? (body as { data: T }).data : body) as T;
}

/** A solid-colour PNG tagged with its name, so each picture has its own bytes and EmDash never deduplicates it. */
function png(name: string, rgb: [number, number, number], size = 1200): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => rgb).flat())]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("tEXt", Buffer.from(`Title\0${name}`, "latin1")),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function upload(request: APIRequestContext, name: string, rgb: [number, number, number]): Promise<string> {
  const response = await request.post("/_emdash/api/media", {
    headers: csrf,
    multipart: { file: { name, mimeType: "image/png", buffer: png(name, rgb) }, alt: name.replace(/\.png$/u, ""), width: "1200", height: "1200" },
  });
  expect(response.status(), await response.text()).toBe(201);
  return unwrap<{ item: { id: string } }>(await response.json()).item.id;
}

const span = (key: string, text: string, marks: string[] = []) => ({ _type: "span", _key: key, text, marks });
const block = (key: string, children: unknown[], markDefs: unknown[] = []) => ({ _type: "block", _key: key, style: "normal", markDefs, children });

test("a product of any kind shows its rich summary, sections and gallery", async ({ page, request, browser }, testInfo) => {
  test.setTimeout(180_000);
  const root = resolve("runs/product-page-content/browser", testInfo.project.name);
  await mkdir(root, { recursive: true });
  expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  const suffix = `${testInfo.project.name.replace(/[^a-z0-9]/giu, "-").toLowerCase()}-${randomUUID().slice(0, 8)}`;

  const schema = await request.get("/_emdash/api/schema/collections/products/fields", { headers: csrf });
  expect(schema.ok()).toBe(true);
  const fields = unwrap<{ items: { slug: string; label: string }[] }>(await schema.json()).items;
  expect(fields.map((field) => field.slug)).toContain("title");
  expect(fields.map((field) => field.slug)).not.toContain("visual_label");
  expect(fields.some((field) => field.label.includes("Placeholder art"))).toBe(false);

  // A seed packet sold through Commerce with a gallery. Its page comes first;
  // Commerce creates the product for the page (no product without a page).
  const slug = `runtz-candy-kush-${suffix}`;
  const entry = await request.post("/_emdash/api/content/products", {
    headers: csrf,
    data: {
      slug,
      status: "draft",
      data: {
        title: `Runtz Candy Kush ${suffix}`,
        description: "Fruity and indisputably fun.",
        summary: [
          block("intro", [span("intro-a", "Fruity and "), span("intro-b", "indisputably fun", ["strong"]), span("intro-c", ".")]),
          block("bulk", [span("bulk-a", "Need more? See the "), span("bulk-b", "10-count pack", ["bulk-link"])], [{ _type: "link", _key: "bulk-link", href: "/search?q=runtz" }]),
        ],
        details: [
          { _type: "collapsible_section", _version: 1, _key: "overview", heading: "Overview", open_by_default: true, content: [block("overview-p", [span("overview-s", "Runtz crossed with OG Kush.")])] },
          { _type: "spec_table", _version: 1, _key: "specs", heading: "Specifications", rows: [{ label: "Flowering time", value: "8-9 weeks" }, { label: "Pack size", value: "2 seeds" }] },
          { _type: "collapsible_section", _version: 1, _key: "germination", heading: "Germination", content: [block("germ-p", [span("germ-s", "Soak for 12 hours.")])] },
        ],
      },
    },
  });
  expect(entry.status(), await entry.text()).toBe(201);
  const entryId = unwrap<{ item: { id: string } }>(await entry.json()).item.id;
  try {
    // Commerce holds which product the page sells (template-no-commerce-box-20261029).
    const itemId = await addPageProduct(request, entryId, { name: `Runtz Candy Kush ${suffix}`, sku: `SEED-${suffix.toUpperCase()}` });
    await catalogOp(request, { op: "prices", catalogItemId: itemId, regular: "22", sale: "", stockStatus: "in-stock" });
    const pictures = [
      await upload(request, `packet-front-${suffix}.png`, [40, 120, 60]),
      await upload(request, `packet-back-${suffix}.png`, [200, 160, 40]),
      await upload(request, `seeds-${suffix}.png`, [90, 50, 30]),
    ];
    await catalogOp(request, { op: "media", catalogItemId: itemId, image: pictures[0], gallery: pictures.slice(1) });
    expect((await request.post(`/_emdash/api/content/products/${entryId}/publish`, { headers: csrf })).ok()).toBe(true);
    await page.goto(`/products/${slug}`);
    const detail = page.locator(`[data-product-page="${slug}"]`);
    await expect(detail).toBeVisible();
    await expect(detail.locator("[data-product-price]")).toHaveText("$22.00");

    // The rich summary replaces the plain line in the buy box; the plain line stays the meta description.
    const summary = detail.locator("[data-product-summary]");
    await expect(summary.locator("strong")).toHaveText("indisputably fun");
    await expect(summary.getByRole("link", { name: "10-count pack" })).toHaveAttribute("href", "/search?q=runtz");
    await expect(detail.locator(".product-detail__description")).toHaveCount(0);
    await expect(page.locator('meta[name="description"]')).toHaveAttribute("content", "Fruity and indisputably fun.");
    const jsonLd = JSON.parse(await page.locator('script[type="application/ld+json"]').textContent() ?? "{}");
    expect(jsonLd.description).toBe("Fruity and indisputably fun.");

    // Sections, in the owner's order.
    const sections = page.locator("[data-product-details] [data-product-section]");
    await expect(sections.locator("summary")).toHaveText(["Overview", "Germination"]);
    await expect(sections.nth(0)).toHaveAttribute("open", "");
    await expect(sections.nth(1)).not.toHaveAttribute("open", "");
    await expect(page.getByText("Soak for 12 hours.")).toBeHidden();
    await sections.nth(1).locator("summary").click();
    await expect(page.getByText("Soak for 12 hours.")).toBeVisible();
    await expect(page.locator("[data-product-specs] dt")).toHaveText(["Flowering time", "Pack size"]);
    await expect(page.locator("[data-product-specs] dd")).toHaveText(["8-9 weeks", "2 seeds"]);

    // Commerce's primary image keeps its existing visual frame and pigment effect.
    const main = page.locator(`[data-product-gallery="${itemId}"] img[data-commerce-image]`);
    // The product page's frame reaches the gallery's stage: border, rounded clip and stamp shadow.
    const frame = await page.locator(`[data-product-gallery="${itemId}"] [data-product-stage-visual]`).evaluate((stage) => {
      const style = getComputedStyle(stage);
      return { border: style.borderTopStyle, overflow: style.overflow, shadow: style.boxShadow };
    });
    expect(frame.border).toBe("solid");
    expect(frame.overflow).toBe("hidden");
    expect(frame.shadow).not.toBe("none");
    const firstSrc = await main.getAttribute("src");
    const metadata = await page.locator('script[type="application/ld+json"]').textContent();
    const observations = [];
    // Fresh public contexts share only the persisted fixture, never staff cookies or mocked HTML.
    for (const javaScriptEnabled of [true, false]) {
      const context = await browser.newContext({ javaScriptEnabled, viewport: page.viewportSize()!, hasTouch: page.viewportSize()!.width <= 768 });
      try {
        const publicPage = await context.newPage();
        const writes: string[] = [];
        publicPage.on("request", (request) => { if (request.method() !== "GET") writes.push(request.method()); });
        const response = await publicPage.goto(page.url());
        expect(response?.status()).toBe(200);
        const gallery = publicPage.getByRole("region", { name: "Product pictures", exact: true });
        const images = gallery.locator("img");
        await expect(images).toHaveCount(3);
        await expect(gallery.locator("button, noscript, [hidden]")).toHaveCount(0);
        await expect(publicPage.locator("[data-gallery-thumb], [data-gallery-open]")).toHaveCount(0);
        const alts = [`packet-front-${suffix}`, `packet-back-${suffix}`, `seeds-${suffix}`];
        const sources = [];
        for (let index = 0; index < 3; index += 1) {
          const picture = images.nth(index);
          await expect(picture).toHaveAttribute("alt", alts[index]!);
          await expect(picture).toHaveAttribute("width", "1200");
          await expect(picture).toHaveAttribute("height", "1200");
          await expect(picture).toHaveAttribute("loading", index === 0 ? "eager" : "lazy");
          await expect(picture).toHaveAttribute("srcset", /300w.*600w.*1200w/);
          sources.push(await picture.getAttribute("src"));
        }
        await expect(images.first()).toHaveAttribute("fetchpriority", "high");
        expect(new Set(sources).size).toBe(3);
        await expect(gallery.locator("[data-pigment-drift]")).toHaveCount(1);
        const layout = await gallery.evaluate((node) => ({
          display: getComputedStyle(node).display,
          snap: getComputedStyle(node).scrollSnapType,
          client: node.clientWidth, scroll: node.scrollWidth,
          lead: node.firstElementChild!.getBoundingClientRect().width,
          extras: getComputedStyle(node.querySelector("[data-gallery-extras]")!).display,
        }));
        const phone = page.viewportSize()!.width <= 768;
        await expect.poll(() => images.first().evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
        // Capture the native initial position before gesture/scroll checks move the strip.
        await gallery.screenshot({ path: resolve(root, `gallery-js-${javaScriptEnabled ? "on" : "off"}.png`) });
        if (phone) {
          expect(layout.snap).toBe("x mandatory");
          expect(layout.scroll).toBeGreaterThan(layout.client);
          expect(layout.lead).toBeLessThan(layout.client); // The next picture peeks in.
          expect(layout.lead).toBeGreaterThan(layout.client * 0.8);
          await gallery.focus();
          await expect(gallery).toBeFocused();
          await images.first().scrollIntoViewIfNeeded();
          // Chromium synthetic touch, not a physical-phone or Safari qualification.
          const session = await context.newCDPSession(publicPage);
          try {
            const box = (await gallery.boundingBox())!;
            const y = box.y + Math.min(100, box.height / 2);
            await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width * 0.8, y }] });
            for (let step = 1; step <= 10; step += 1) {
              await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: box.x + box.width * (0.8 - step * 0.06), y }] });
              await publicPage.waitForTimeout(16);
            }
            await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
            await expect.poll(() => gallery.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
          } finally { await session.detach(); }
          await images.last().evaluate((node) => node.scrollIntoView({ behavior: "instant", block: "nearest", inline: "end" }));
          await expect(images.last()).toBeInViewport({ ratio: 0.8 });
          await images.first().evaluate((node) => node.scrollIntoView({ behavior: "instant", block: "nearest", inline: "start" }));
        } else {
          expect(layout.display).toBe("grid");
          expect(layout.extras).toBe("grid");
          expect(layout.scroll).toBe(layout.client);
          const first = await gallery.locator("[data-product-stage-visual]").boundingBox();
          const second = await images.nth(1).boundingBox();
          expect(second!.y).toBeGreaterThan(first!.y + first!.height);
          expect(second!.width).toBeLessThan(first!.width);
        }
        for (const picture of await images.all()) {
          await picture.evaluate((node) => node.scrollIntoView({ behavior: "instant", block: "nearest", inline: "end" }));
          await expect.poll(() => picture.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
        }
        await expect(publicPage.locator("[data-commerce-image]")).toHaveAttribute("src", firstSrc!);
        await expect(publicPage.locator("[data-product-price]")).toHaveText("$22.00");
        expect(await publicPage.locator('script[type="application/ld+json"]').textContent()).toBe(metadata);
        expect(await publicPage.evaluate(() => localStorage.length)).toBe(0);
        expect(await context.cookies()).toEqual([]);
        expect(await publicPage.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
        expect(writes).toEqual([]);
        observations.push({ javaScriptEnabled, viewport: page.viewportSize(), alts, layout, images: 3, writes: 0, sameMetadata: true, emptyStorage: true, keyboardFocus: phone, chromiumSyntheticTouch: phone });
      } finally { await context.close(); }
    }
    await writeFile(resolve(root, "gallery-output.json"), JSON.stringify(observations, null, 2));

    // Single-picture products keep one image and no strip, with and without scripts.
    await catalogOp(request, { op: "media", catalogItemId: itemId, image: pictures[0], gallery: [] });
    for (const javaScriptEnabled of [true, false]) {
      const context = await browser.newContext({ javaScriptEnabled, viewport: page.viewportSize()! });
      try {
        const single = await context.newPage();
        await single.goto(page.url());
        await expect(single.locator("[data-product-gallery] img")).toHaveCount(1);
        await expect(single.locator("[data-commerce-image]")).toHaveAttribute("src", firstSrc!);
        await expect(single.locator("[data-gallery-extras], .product-gallery--multiple")).toHaveCount(0);
      } finally { await context.close(); }
    }
  } finally {
    await request.delete(`/_emdash/api/content/products/${entryId}`, { headers: csrf });
  }
});

test("a published product without media says No image", async ({ page, request }, testInfo) => {
  test.setTimeout(120_000);
  expect((await request.get("/_emdash/api/setup/dev-bypass")).ok()).toBe(true);
  const slug = `plain-nutrient-${testInfo.project.name.replace(/[^a-z0-9]/giu, "-").toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const entry = await request.post("/_emdash/api/content/products", {
    headers: csrf,
    data: { slug, status: "draft", data: { title: "Aloe Vera Flakes", description: "Organic." } },
  });
  expect(entry.status(), await entry.text()).toBe(201);
  const entryId = unwrap<{ item: { id: string } }>(await entry.json()).item.id;
  try {
    // A priced Commerce product with no image; the shop lists only priced products.
    const itemId = await addPageProduct(request, entryId, { name: "Aloe Vera Flakes", sku: slug.toUpperCase() });
    await catalogOp(request, { op: "prices", catalogItemId: itemId, regular: "9.00", sale: "", stockStatus: "in-stock" });
    expect((await request.post(`/_emdash/api/content/products/${entryId}/publish`, { headers: csrf })).ok()).toBe(true);
    await page.goto(`/products/${slug}`);
    await expect(page.locator(`[data-product-page="${slug}"] h1`)).toHaveText("Aloe Vera Flakes");
    // The page shows its Commerce product, which has no image.
    await expect(page.locator(`[data-product-page="${slug}"] [data-commerce-image-placeholder="${itemId}"]`)).toHaveText("No image");
    await expect(page.locator("[data-product-stage-visual] img")).toHaveCount(0);
    await expect(page.locator(".product-detail__description")).toHaveText("Organic.");
    await expect(page.locator("[data-product-details]")).toHaveCount(0);
    await expect(page.locator("[data-gallery-extras], .product-gallery--multiple")).toHaveCount(0);
  } finally {
    await request.delete(`/_emdash/api/content/products/${entryId}`, { headers: csrf });
  }
});
