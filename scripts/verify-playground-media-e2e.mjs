#!/usr/bin/env node

/**
 * Full end-to-end verification of Playground Media (`dinkuskit/template-store#380`)
 * against the built Cloudflare Playground Worker (`wrangler dev` with real `ASSETS`
 * binding and `PLAYGROUND_DB` Durable Object) + Chromium Playwright.
 *
 * Pass --no-build to reuse an existing `dist/` Playground build.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import {
  buildPlaygroundWorker,
  PLAYGROUND_PROOF_SITE,
  startPlaygroundVisitor,
  startPlaygroundWorker,
} from "./lib/playground-worker-proof.mjs";
import { playgroundCommerceRuntimeId } from "./lib/playground-commerce.mjs";

const root = resolve(import.meta.dirname, "..");
const artifact = resolve(root, ".artifacts/playground-media-e2e");
rmSync(artifact, { recursive: true, force: true });
mkdirSync(artifact, { recursive: true });
const persistTo = join(artifact, "state");

const COMMERCE_ID = playgroundCommerceRuntimeId();
const COMMERCE = `/_emdash/api/plugins/${COMMERCE_ID}`;
const MANIFEST = JSON.parse(
  readFileSync(resolve(root, "apps/playground/src/features/playground/media-manifest.json"), "utf8"),
);
const DEMO_ASSETS = MANIFEST.filter((entry) => entry.group === "demo");
const SHIRT_ASSET = DEMO_ASSETS.find((entry) => entry.kind === "shirt");
const CAP_ASSET = DEMO_ASSETS.find((entry) => entry.kind === "cap");
const HOODIE_ASSET = DEMO_ASSETS.find((entry) => entry.kind === "hoodie");
assert.ok(SHIRT_ASSET && CAP_ASSET && HOODIE_ASSET, "Expected shirt, cap, and hoodie assets in manifest");

let stripePaid = false;
const sessions = new Map();
const part = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const pass = () => {
  const now = Math.floor(Date.now() / 1000);
  return `${part({ alg: "ES256", typ: "JWT" })}.${part({
    iss: "https://dinkuskit.com/account",
    aud: "dinkus-payments",
    sub: "store:playground",
    site_id: "playground",
    scope: "payments:checkout",
    iat: now,
    exp: now + 600,
  })}.c2ln`;
};

const payments = createServer(async (request, response) => {
  let text = "";
  for await (const chunk of request) text += chunk;
  const parsed = text ? JSON.parse(text) : null;
  const reply = (value) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
  if (request.url === "/api/store-passes") {
    return reply({ access_token: pass(), token_type: "Bearer", expires_in: 600 });
  }
  if (request.url === "/v1/checkout/session") {
    const createdAt = Math.floor(Date.now() / 1000);
    const session = {
      sessionId: `cs_${parsed.attemptId}`,
      redirectUrl: "https://checkout.stripe.com/c/pay/cs_media_proof",
      createdAt,
      expiresAt: createdAt + 1860,
    };
    sessions.set(parsed.attemptId, session);
    return reply({ outcome: "open", attemptId: parsed.attemptId, total: parsed.total, session });
  }
  if (request.url === "/v1/checkout/lookup") {
    const session = sessions.get(parsed.attemptId);
    return reply({
      outcome: stripePaid ? "paid" : "open",
      attemptId: parsed.attemptId,
      total: parsed.total,
      ...(stripePaid ? { paymentId: `pay_${parsed.attemptId}` } : {}),
      session,
    });
  }
  response.writeHead(404);
  response.end();
});

await new Promise((resolveReady) => payments.listen(0, "127.0.0.1", resolveReady));
const paymentsUrl = `http://127.0.0.1:${payments.address().port}`;
const port = 4398;

buildPlaygroundWorker();
const server = await startPlaygroundWorker({
  name: "media-e2e",
  port,
  persistTo,
  vars: {
    DINKUS_CHECKOUT_ENABLED: "1",
    DINKUS_LOCAL_PROOF: "1",
    PAYMENTS_URL: "https://payments.dinkuskit.com",
    PAYMENTS_LOCAL_HTTP_URL: paymentsUrl,
    PAYMENTS_STORE_PASSES_URL: `${paymentsUrl}/api/store-passes`,
    PAYMENTS_STORE_KEY: `dk_store_${"m".repeat(43)}`,
    PAYMENTS_STRIPE_ACCOUNT_ID: "acct_TEST1",
    EMDASH_SITE_URL: PLAYGROUND_PROOF_SITE,
  },
});

const base = server.base;
let browser;

async function assertDecodedImages(page, selector, expectedCountMin = 1) {
  const imgs = page.locator(selector);
  const count = await imgs.count();
  assert.ok(count >= expectedCountMin, `Expected >= ${expectedCountMin} images matching ${selector}, got ${count}`);
  const results = [];
  for (let i = 0; i < count; i += 1) {
    const img = imgs.nth(i);
    await img.scrollIntoViewIfNeeded();
    const info = await img.evaluate(async (el) => {
      if (!(el instanceof HTMLImageElement)) return null;
      const deadline = Date.now() + 10_000;
      while (!(el.complete && el.naturalWidth > 0) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      return {
        src: el.getAttribute("src"),
        complete: el.complete,
        naturalWidth: el.naturalWidth,
        naturalHeight: el.naturalHeight,
        placeholder: el.getAttribute("data-placeholder"),
      };
    });
    assert.ok(info && info.complete && info.naturalWidth > 0, `Image failed to decode: ${JSON.stringify(info)}`);
    results.push(info);
  }
  return results;
}

try {
  const visitorA = await startPlaygroundVisitor(base, "203.0.113.51", server.output);
  const visitorB = await startPlaygroundVisitor(base, "203.0.113.52", server.output);

  // 1. Direct media file & /_image transform checks against deployed Worker ASSETS binding.
  for (const asset of MANIFEST) {
    const fileRes = await fetch(`${base}/_emdash/api/media/file/${asset.storageKey}`, {
      headers: { cookie: visitorA.cookie, "cf-connecting-ip": "203.0.113.51" },
      redirect: "manual",
    });
    assert.equal(fileRes.status, 200, `Expected 200 for ${asset.storageKey}, got ${fileRes.status}`);
    assert.equal(fileRes.headers.get("content-type"), "image/webp");
    assert.equal(fileRes.headers.get("x-content-type-options"), "nosniff");
    const disp = fileRes.headers.get("content-disposition") ?? "";
    assert.ok(!/attachment/iu.test(disp), `Unexpected attachment disposition for ${asset.storageKey}: ${disp}`);
    const body = new Uint8Array(await fileRes.arrayBuffer());
    assert.equal(body.byteLength, asset.size);
  }

  const transformHref = `${PLAYGROUND_PROOF_SITE}/_emdash/api/media/file/${SHIRT_ASSET.storageKey}`;
  const imgRes = await fetch(`${base}/_image?href=${encodeURIComponent(transformHref)}&w=300&f=webp`, {
    headers: { cookie: visitorA.cookie, "cf-connecting-ip": "203.0.113.51" },
    redirect: "manual",
  });
  assert.equal(imgRes.status, 200, `Expected 200 from /_image, got ${imgRes.status}`);
  assert.match(imgRes.headers.get("content-type") ?? "", /^image\/(?:webp|png|jpeg|avif)/u);
  assert.equal(imgRes.headers.get("x-content-type-options"), "nosniff");
  assert.ok(!/attachment/iu.test(imgRes.headers.get("content-disposition") ?? ""));
  assert.ok((await imgRes.arrayBuffer()).byteLength > 0);

  // 2. Traversal, unknown, and unapproved bundled assets return 404.
  for (const bad of [
    "unknown-nonexistent.webp",
    "../dinkus-demo-shirt-v1.webp",
    "%2e%2e%2fplayground-practice-label.pdf",
    "playground-practice-label.pdf",
    "shirt.svg",
  ]) {
    const badRes = await fetch(`${base}/_emdash/api/media/file/${bad}`, {
      headers: { cookie: visitorA.cookie, "cf-connecting-ip": "203.0.113.51" },
      redirect: "manual",
    });
    assert.equal(badRes.status, 404, `Expected 404 for ${bad}, got ${badRes.status}`);
  }

  // 3. Direct API upload attempts fail cleanly and create zero rows.
  const beforeMediaRes = await fetch(`${base}/_emdash/api/media?limit=50`, {
    headers: { cookie: visitorA.cookie, "cf-connecting-ip": "203.0.113.51" },
  });
  assert.equal(beforeMediaRes.status, 200);
  const beforeMedia = (await beforeMediaRes.json()).data.items;
  assert.ok(beforeMedia.length >= DEMO_ASSETS.length);

  const uploadUrlAttempt = await fetch(`${base}/_emdash/api/media/upload-url`, {
    method: "POST",
    headers: {
      cookie: visitorA.cookie,
      "cf-connecting-ip": "203.0.113.51",
      "content-type": "application/json",
      origin: PLAYGROUND_PROOF_SITE,
    },
    body: JSON.stringify({ filename: "evil.webp", contentType: "image/webp", size: 123 }),
  });
  assert.equal(uploadUrlAttempt.status, 403);
  assert.equal((await uploadUrlAttempt.json()).error?.code, "PLAYGROUND_MODE");

  const form = new FormData();
  form.append("file", new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46])], { type: "image/webp" }), "evil.webp");
  const directUploadAttempt = await fetch(`${base}/_emdash/api/media`, {
    method: "POST",
    headers: {
      cookie: visitorA.cookie,
      "cf-connecting-ip": "203.0.113.51",
      origin: PLAYGROUND_PROOF_SITE,
    },
    body: form,
  });
  assert.equal(directUploadAttempt.status, 403);
  assert.equal((await directUploadAttempt.json()).error?.code, "PLAYGROUND_MODE");

  const afterUploadMediaRes = await fetch(`${base}/_emdash/api/media?limit=50`, {
    headers: { cookie: visitorA.cookie, "cf-connecting-ip": "203.0.113.51" },
  });
  assert.equal((await afterUploadMediaRes.json()).data.items.length, beforeMedia.length);

  // 4. Playwright browser proof across Admin Media, product editor, /, /products/*, /cart, /checkout, /checkout/success.
  browser = await chromium.launch(
    process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {},
  );

  const ctxA = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  let cookieHeaderA = visitorA.cookie;
  await ctxA.route(`${base}/**`, async (route) => {
    const response = await route.fetch({
      headers: {
        ...route.request().headers(),
        "cf-connecting-ip": "203.0.113.51",
        cookie: cookieHeaderA,
      },
      maxRedirects: 0,
    });
    await route.fulfill({ response });
  });
  const pageA = await ctxA.newPage();

  // 4a. Home page: all 9 Commerce cards decode real Media Library images (no placeholder fallback).
  await pageA.goto(`${base}/`);
  const homeImages = await assertDecodedImages(pageA, "[data-commerce-catalog] img[data-commerce-image]", 9);
  for (const img of homeImages) {
    assert.equal(img.placeholder, "false");
    assert.match(img.src ?? "", /^\/_emdash\/api\/media\/file\/dinkus-demo-.*\.webp$/u);
  }
  assert.equal(await pageA.locator("[data-commerce-catalog] [data-commerce-image-placeholder]").count(), 0);

  // 4b. Product detail pages (/products/demo-shirt and /products/demo-hoodie).
  await pageA.goto(`${base}/products/demo-shirt`);
  const shirtImgs = await assertDecodedImages(pageA, "[data-product-page=demo-shirt] img[data-commerce-image]", 1);
  assert.equal(shirtImgs[0]?.src, `/_emdash/api/media/file/${SHIRT_ASSET.storageKey}`);
  assert.equal(shirtImgs[0]?.placeholder, "false");

  await pageA.goto(`${base}/products/demo-hoodie`);
  const hoodieImgs = await assertDecodedImages(pageA, "[data-product-page=demo-hoodie] img[data-commerce-image]", 1);
  assert.equal(hoodieImgs[0]?.src, `/_emdash/api/media/file/${HOODIE_ASSET.storageKey}`);
  assert.equal(hoodieImgs[0]?.placeholder, "false");

  // 4c. Admin Media Library & Product Editor + Admin UI upload refusal.
  await pageA.goto(`${base}/_emdash/admin/media`);
  const getStarted = pageA.getByRole("button", { name: "Get Started" });
  if (await getStarted.isVisible({ timeout: 3000 }).catch(() => false)) {
    await getStarted.click();
  }
  await pageA.locator(`img[src*="${SHIRT_ASSET.storageKey}"]`).first().waitFor({ state: "visible", timeout: 30_000 });
  const adminMediaImgs = await assertDecodedImages(pageA, `img[src*="dinkus-"]`, DEMO_ASSETS.length);
  assert.ok(adminMediaImgs.some((img) => img.src?.includes(SHIRT_ASSET.storageKey)));

  // Attempt upload in Admin Media UI (if upload input/button is rendered) and confirm native error + zero new rows.
  const fileInput = pageA.locator('input[type="file"]').first();
  if ((await fileInput.count()) > 0) {
    await fileInput.setInputFiles({
      name: "ui-blocked-upload.webp",
      mimeType: "image/webp",
      buffer: readFileSync(resolve(root, "apps/playground/public", SHIRT_ASSET.assetPath.slice(1))),
    });
    await pageA.waitForTimeout(1000);
    const afterUiMediaRes = await fetch(`${base}/_emdash/api/media?limit=50`, {
      headers: { cookie: visitorA.cookie, "cf-connecting-ip": "203.0.113.51" },
    });
    assert.equal((await afterUiMediaRes.json()).data.items.length, beforeMedia.length);
  }

  await pageA.goto(`${base}/_emdash/admin/content/products/demo-shirt`);
  await pageA.locator(`img[src*="${SHIRT_ASSET.storageKey}"]`).first().waitFor({ state: "visible", timeout: 30_000 });
  await assertDecodedImages(pageA, `img[src*="${SHIRT_ASSET.storageKey}"]`, 1);

  // 4d. Shopper flow: /products/demo-shirt -> /cart -> /checkout -> /checkout/success.
  await pageA.goto(`${base}/products/demo-shirt`);
  const addResponsePromise = pageA.waitForResponse((res) => res.url().includes("/cart/add") && res.request().method() === "POST");
  await pageA.locator("[data-add-to-cart]").click();
  const addResponse = await addResponsePromise;
  const setCartCookie = addResponse.headers()["set-cookie"] ?? "";
  await pageA.locator("[data-add-to-cart-status]").filter({ hasText: /added/i }).waitFor({ state: "visible", timeout: 15_000 });
  const cookiesAfterAdd = await ctxA.cookies();
  const dkCartCookie = cookiesAfterAdd.find((c) => c.name === "dk_cart")?.value
    ?? setCartCookie.match(/dk_cart=([^;]+)/u)?.[1];
  assert.ok(dkCartCookie, `Expected dk_cart cookie after adding to cart (set-cookie=${setCartCookie})`);
  const fullCookieA = `${visitorA.cookie}; dk_cart=${dkCartCookie}`;
  cookieHeaderA = fullCookieA;

  await pageA.goto(`${base}/cart`);
  const cartImgs = await assertDecodedImages(pageA, "[data-guest-cart-line] img", 1);
  assert.ok(cartImgs.some((img) => img.src?.includes(SHIRT_ASSET.storageKey)));
  assert.equal(await pageA.locator("[data-guest-cart-line]").getByText("No image").count(), 0);

  await pageA.goto(`${base}/checkout`);
  const checkoutImgs = await assertDecodedImages(pageA, "img[src*='/_emdash/api/media/file/']", 1);
  assert.ok(checkoutImgs.some((img) => img.src?.includes(SHIRT_ASSET.storageKey)));

  // Submit checkout form over HTTP (intercepting external Stripe redirect so we return to /checkout/success).
  const reviewToken = await pageA.locator('input[name="reviewToken"]').inputValue();
  const checkoutStartRes = await fetch(`${base}/checkout`, {
    method: "POST",
    redirect: "manual",
    headers: {
      origin: PLAYGROUND_PROOF_SITE,
      "sec-fetch-site": "same-origin",
      cookie: fullCookieA,
      "cf-connecting-ip": "203.0.113.51",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      email: "media-e2e@example.test",
      reviewToken,
      "delivery[name]": "Media Proof",
      "delivery[line1]": "10 Proof St",
      "delivery[city]": "Asheville",
      "delivery[region]": "NC",
      "delivery[postalCode]": "28801",
      "delivery[country]": "US",
      billingSame: "on",
    }),
  });
  assert.equal(checkoutStartRes.status, 303);
  assert.match(checkoutStartRes.headers.get("location") ?? "", /^https:\/\/checkout\.stripe\.com\//u);

  stripePaid = true;
  await pageA.goto(`${base}/checkout/success`);
  const successImgs = await assertDecodedImages(pageA, "img[src*='/_emdash/api/media/file/']", 1);
  assert.ok(successImgs.some((img) => img.src?.includes(SHIRT_ASSET.storageKey)));

  // 5. Reassign then unlink DEMO-HOSTED-SHIRT in visitorA, keeping historical order and visitorB isolated.
  const catalogListRes = await fetch(`${base}${COMMERCE}/catalog`, {
    method: "POST",
    headers: {
      cookie: visitorA.cookie,
      "cf-connecting-ip": "203.0.113.51",
      "content-type": "application/json",
      origin: PLAYGROUND_PROOF_SITE,
      "X-EmDash-Request": "1",
    },
    body: JSON.stringify({ op: "list" }),
  });
  const shirtItem = (await catalogListRes.json()).data.products.find((p) => p.sku === "DEMO-HOSTED-SHIRT");
  assert.ok(shirtItem, "Expected DEMO-HOSTED-SHIRT in Commerce catalog");

  // Reassign to CAP_ASSET.
  const reassignRes = await fetch(`${base}${COMMERCE}/catalog`, {
    method: "POST",
    headers: {
      cookie: visitorA.cookie,
      "cf-connecting-ip": "203.0.113.51",
      "content-type": "application/json",
      origin: PLAYGROUND_PROOF_SITE,
      "X-EmDash-Request": "1",
    },
    body: JSON.stringify({ op: "media", catalogItemId: shirtItem.catalogItemId, image: CAP_ASSET.id, gallery: [] }),
  });
  assert.equal(reassignRes.status, 200);

  await pageA.goto(`${base}/products/demo-shirt`);
  const reassignedImgs = await assertDecodedImages(pageA, "[data-product-page=demo-shirt] img[data-commerce-image]", 1);
  assert.equal(reassignedImgs[0]?.src, `/_emdash/api/media/file/${CAP_ASSET.storageKey}`);

  // A new cart in visitorA sees the reassigned cap thumbnail.
  const newCartAdd = await fetch(`${base}/cart/add`, {
    method: "POST",
    redirect: "manual",
    headers: {
      origin: PLAYGROUND_PROOF_SITE,
      "sec-fetch-site": "same-origin",
      cookie: visitorA.cookie,
      "cf-connecting-ip": "203.0.113.51",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ id: shirtItem.catalogItemId, quantity: "1" }),
  });
  const newCartCookie = newCartAdd.headers.getSetCookie().find((c) => c.startsWith("dk_cart="))?.split(";")[0];
  assert.ok(newCartCookie);
  cookieHeaderA = `${visitorA.cookie}; ${newCartCookie}`;
  await pageA.goto(`${base}/cart`);
  const reassignedCartImgs = await assertDecodedImages(pageA, "[data-guest-cart-line] img", 1);
  assert.ok(reassignedCartImgs.some((img) => img.src?.includes(CAP_ASSET.storageKey)));

  // Historical paid order on /checkout/success retains its original snapshot semantics.
  cookieHeaderA = fullCookieA;
  await pageA.goto(`${base}/checkout/success`);
  const orderText = await pageA.locator("[data-guest-checkout-order-number]").textContent();
  assert.match(orderText ?? "", /Order #/u);

  // Unlink Commerce product image -> catalog/public shows image: null and new cart line shows No image.
  const unlinkRes = await fetch(`${base}${COMMERCE}/catalog`, {
    method: "POST",
    headers: {
      cookie: visitorA.cookie,
      "cf-connecting-ip": "203.0.113.51",
      "content-type": "application/json",
      origin: PLAYGROUND_PROOF_SITE,
      "X-EmDash-Request": "1",
    },
    body: JSON.stringify({ op: "media", catalogItemId: shirtItem.catalogItemId, image: null, gallery: [] }),
  });
  assert.equal(unlinkRes.status, 200);

  const pubAfterUnlink = await (await fetch(`${base}${COMMERCE}/catalog/public`, {
    headers: { cookie: visitorA.cookie, "cf-connecting-ip": "203.0.113.51" },
  })).json();
  const pubShirt = pubAfterUnlink.data.products.find((p) => p.sku === "DEMO-HOSTED-SHIRT");
  assert.equal(pubShirt.image, null);

  cookieHeaderA = `${visitorA.cookie}; ${newCartCookie}`;
  await pageA.goto(`${base}/cart`);
  assert.equal(await pageA.locator("[data-guest-cart-line] img").count(), 0);
  assert.ok((await pageA.locator("[data-guest-cart-line]").getByText("No image").count()) >= 1);

  // 6. Concurrent visitorB still sees original shirt image independently.
  const ctxB = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  await ctxB.route(`${base}/**`, async (route) => {
    const response = await route.fetch({
      headers: {
        ...route.request().headers(),
        "cf-connecting-ip": "203.0.113.52",
        cookie: visitorB.cookie,
      },
      maxRedirects: 0,
    });
    await route.fulfill({ response });
  });
  const pageB = await ctxB.newPage();
  await pageB.goto(`${base}/products/demo-shirt`);
  const visitorBShirt = await assertDecodedImages(pageB, "[data-product-page=demo-shirt] img[data-commerce-image]", 1);
  assert.equal(visitorBShirt[0]?.src, `/_emdash/api/media/file/${SHIRT_ASSET.storageKey}`);

  await ctxB.close();
  await ctxA.close();

  writeFileSync(
    join(artifact, "summary.json"),
    `${JSON.stringify({ ok: true, manifestCount: MANIFEST.length, demoAssets: DEMO_ASSETS.length }, null, 2)}\n`,
  );
  console.log(`PASS_PLAYGROUND_MEDIA_E2E (${MANIFEST.length} assets, real ASSETS + DO + Playwright)`);
} finally {
  if (browser) await browser.close();
  await server.stop();
  payments.close();
}
