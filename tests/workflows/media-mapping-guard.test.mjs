import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import {
  buildAuthHeaders,
  parseCliArgs,
  validateProjectedCommerceImage,
  verifyLiveMediaMapping,
  verifyStaticMediaMapping,
} from "../../scripts/verify-media-mapping.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SCRIPT_PATH = resolve(REPO_ROOT, "scripts/verify-media-mapping.mjs");

function makeTempFixture(files) {
  const rootDir = mkdtempSync(join(tmpdir(), "dinkus-media-guard-"));
  for (const [relPath, contents] of Object.entries(files)) {
    const full = join(rootDir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, typeof contents === "string" ? contents : JSON.stringify(contents, null, 2));
  }
  return {
    rootDir,
    cleanup() {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

async function withMockServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await run(baseUrl);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
}

function runCli(args, extraEnv = {}) {
  return new Promise((resolveRun) => {
    execFile(
      process.execPath,
      [SCRIPT_PATH, ...args],
      { cwd: REPO_ROOT, env: { ...process.env, ...extraEnv }, encoding: "utf8" },
      (error, stdout, stderr) => {
        resolveRun({
          status: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

test("static mode passes against the template-store repository and CLI exits 0", async () => {
  const result = await verifyStaticMediaMapping({ rootDir: REPO_ROOT });
  assert.equal(result.ok, true, `unexpected failures: ${result.failures.join("; ")}`);
  assert.ok(result.seedProductCount >= 5);
  assert.ok(result.demoProductCount >= 9);
  assert.ok(result.scannedFileCount > 0);

  const cli = await runCli(["--format=json"]);
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.mode, "static");
});

test("static mode accepts explicit seed.media mappings and fallback-only /images/ directly behind Commerce media", async () => {
  const fixture = makeTempFixture({
    "starter/public/uploads/tee.webp": "fake-webp",
    "starter/public/images/products/mug.svg": "<svg />",
    "starter/seed/seed.json": {
      version: "1",
      media: [{ id: "med-tee", path: "starter/public/uploads/tee.webp" }],
      content: {
        products: [
          { id: "tee", slug: "tee", status: "published", data: { title: "Tee", image: "med-tee" } },
        ],
      },
    },
    "starter/src/features/demo-catalog/demo-seed-policy.ts": `export const DEMO_PRODUCTS = [{ sku: "DEMO-HOSTED-MUG", name: "Mug" }];\n`,
    "starter/src/features/demo-placeholder.ts": `
      export function demoPlaceholderImage(kind: string): string {
        return \`/images/products/\${kind}.svg\`;
      }
    `,
    "starter/src/components/Card.astro": `---
import ProductMedia from "./ProductMedia.astro";
import { resolveCommerceImage } from "./media.js";
import { demoPlaceholderImage } from "../features/demo-placeholder.js";
const resolved = await resolveCommerceImage(product.image, resolver);
const src = resolved?.src ?? "/images/products/mug.svg";
---
<ProductMedia image={product.image} productId={product.id} fallbackSrc={demoPlaceholderImage("mug")} />
<img src={resolved?.src ?? "/images/products/mug.svg"} alt="Mug" />
`,
  });

  try {
    const result = await verifyStaticMediaMapping({ rootDir: fixture.rootDir });
    assert.equal(result.ok, true, `unexpected failures: ${result.failures.join("; ")}`);
  } finally {
    fixture.cleanup();
  }
});

test("static mode fails when a seed.json product is missing a media mapping or asset file", async () => {
  const fixture = makeTempFixture({
    "starter/public/merch/tee.svg": "<svg />",
    "starter/seed/seed.json": {
      version: "1",
      media: [{ id: "med-existing", path: "starter/public/merch/tee.svg" }],
      content: {
        products: [
          { id: "missing-all", slug: "missing-all", data: { title: "Missing Media" } },
          { id: "missing-visual", slug: "missing-visual", data: { title: "Missing Visual", image: { $media: { file: "merch/jacket.svg" } } } },
          { id: "unknown-media-id", slug: "unknown-media-id", data: { title: "Bad Ref", image: "med-does-not-exist" } },
        ],
      },
    },
    "starter/src/pages/index.astro": `---\n---\n<main>OK</main>\n`,
  });

  try {
    const result = await verifyStaticMediaMapping({ rootDir: fixture.rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((msg) => msg.includes('"missing-all"') && msg.includes("missing an explicit media asset")));
    assert.ok(result.failures.some((msg) => msg.includes('"missing-visual"') && msg.includes("merch/jacket.svg")));
    assert.ok(result.failures.some((msg) => msg.includes('"unknown-media-id"') && msg.includes("med-does-not-exist")));
  } finally {
    fixture.cleanup();
  }
});

test("static mode rejects unmatched seed media IDs when seed.media is absent and rejects non-.svg extension substitutes", async () => {
  const fixture = makeTempFixture({
    "starter/seed/merch/tee.png": "png-bytes-not-svg",
    "starter/public/images/products/shirt.png": "png-bytes-not-svg",
    "starter/seed/seed.json": {
      version: "1",
      content: {
        products: [
          { id: "orphan-ref", slug: "orphan-ref", data: { title: "Orphan Ref", image: "med-does-not-exist" } },
          { id: "png-only-merch", slug: "png-only-merch", data: { title: "PNG Only", image: { $media: { file: "merch/tee.svg" } } } },
        ],
      },
    },
    "starter/src/features/demo-catalog/demo-seed-policy.ts": `export const DEMO_PRODUCTS = [{ sku: "DEMO-HOSTED-SHIRT", name: "Shirt" }];\n`,
    "starter/src/pages/index.astro": `---\n---\n<main>OK</main>\n`,
  });

  try {
    const result = await verifyStaticMediaMapping({ rootDir: fixture.rootDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some(
        (msg) => msg.includes('"orphan-ref"') && msg.includes("med-does-not-exist") && msg.includes("seed.media"),
      ),
    );
    assert.ok(
      result.failures.some((msg) => msg.includes('"png-only-merch"') && msg.includes("merch/tee.svg")),
    );
    assert.ok(
      result.failures.some((msg) => msg.includes("DEMO-HOSTED-SHIRT") && msg.includes("starter/public/images/products/shirt.svg")),
    );
  } finally {
    fixture.cleanup();
  }
});

test("static mode fails when a demo-seed-policy product lacks its media asset", async () => {
  const fixture = makeTempFixture({
    "starter/public/merch/tee.svg": "<svg />",
    "starter/public/images/products/shirt.svg": "<svg />",
    "starter/seed/seed.json": {
      version: "1",
      content: {
        products: [{ id: "tee", slug: "tee", data: { title: "Tee", image: "/merch/tee.svg" } }],
      },
    },
    "starter/src/features/demo-catalog/demo-seed-policy.ts": `
      export const DEMO_PRODUCTS = [
        { sku: "DEMO-HOSTED-SHIRT", name: "Shirt" },
        { sku: "DEMO-HOSTED-BACKPACK", name: "Backpack" },
      ];
    `,
    "starter/src/pages/index.astro": `---\n---\n<main>OK</main>\n`,
  });

  try {
    const result = await verifyStaticMediaMapping({ rootDir: fixture.rootDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((msg) => msg.includes("DEMO-HOSTED-BACKPACK") && msg.includes("starter/public/images/products/backpack.svg")),
    );
  } finally {
    fixture.cleanup();
  }
});

test("static mode rejects unguarded /images/ usage, bypassed ProductMedia, undefined?? fallback, and data-placeholder literal img", async () => {
  const fixture = makeTempFixture({
    "starter/public/merch/tee.svg": "<svg />",
    "starter/seed/seed.json": {
      version: "1",
      content: {
        products: [{ id: "tee", slug: "tee", data: { title: "Tee", image: "/merch/tee.svg" } }],
      },
    },
    "starter/src/features/demo-placeholder.ts": `
      export function demoPlaceholderImage(kind: string): string {
        return \`/images/products/\${kind}.svg\`;
      }
    `,
    "starter/src/pages/bad-direct.astro": `---
const heroPhoto = "/images/products/hero.jpg";
---
<img src="/images/products/shirt.svg" alt="Shirt" />
<img src={heroPhoto} alt="Hero" />
`,
    "starter/src/pages/bad-bypass.astro": `---
import ProductMedia from "../components/ProductMedia.astro";
import { demoPlaceholderImage } from "../features/demo-placeholder.js";
const badVar = undefined ?? "/images/products/shirt.svg";
---
<ProductMedia image={null} productId="p1" fallbackSrc={demoPlaceholderImage("shirt")} />
<ProductGallery productId="p2" fallbackSrc="/images/products/cap.svg" />
<img src={demoPlaceholderImage("cap")} alt="Cap" />
<img src={undefined ?? "/images/products/shirt.svg"} alt="Bypassed fallback" />
<img src="/images/products/shirt.svg" data-placeholder="true" alt="Static placeholder img" />
`,
  });

  try {
    const result = await verifyStaticMediaMapping({ rootDir: fixture.rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((msg) => msg.includes("bad-direct.astro") && msg.includes("unguarded static /images/ src in <img>")));
    assert.ok(result.failures.some((msg) => msg.includes("bad-direct.astro:2") && msg.includes("unguarded static /images/ reference")));
    assert.ok(result.failures.some((msg) => msg.includes("bad-bypass.astro:4") && msg.includes("unguarded static /images/ reference")));
    assert.ok(result.failures.some((msg) => msg.includes("bad-bypass.astro:6") && msg.includes("<ProductMedia> passes fallbackSrc without a Commerce/CMS image prop")));
    assert.ok(result.failures.some((msg) => msg.includes("bad-bypass.astro:7") && msg.includes("<ProductGallery> passes fallbackSrc without a Commerce/CMS image prop")));
    assert.ok(result.failures.some((msg) => msg.includes("bad-bypass.astro:8") && msg.includes("placeholder helper used directly in <img src>")));
    assert.ok(result.failures.some((msg) => msg.includes("bad-bypass.astro:9") && msg.includes("unguarded /images/ expression in <img src={...}>")));
    assert.ok(result.failures.some((msg) => msg.includes("bad-bypass.astro:10") && msg.includes("unguarded static /images/ src in <img>")));
  } finally {
    fixture.cleanup();
  }
});

test("live mode passes when all Commerce products + gallery have valid Media Library images and public images serve anonymously as image/*", async () => {
  let receivedMediaCookie = null;
  const imageRequestHeaders = [];
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<html><body><img src="/_emdash/api/media/file/hero-banner.webp" alt="Hero" /></body></html>');
      return;
    }
    if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
      return sendJson(res, 200, {
        success: true,
        data: {
          products: [
            {
              id: "prod_1",
              name: "Heavyweight Tee",
              sku: "TEE-001",
              image: {
                id: "med_r2_001",
                src: "/_emdash/api/media/file/r2-tee-001.webp",
                alt: "Heavyweight Tee",
                width: 1200,
                height: 900,
                placeholder: false,
              },
              gallery: [
                {
                  id: "med_r2_002",
                  alt: "Back view",
                  width: 1200,
                  height: 900,
                  placeholder: false,
                },
              ],
            },
          ],
        },
      });
    }
    if (url.pathname === "/_emdash/api/media" && url.searchParams.get("limit") === "1") {
      receivedMediaCookie = req.headers.cookie ?? null;
      return sendJson(res, 200, {
        success: true,
        data: {
          items: [{ id: "med_r2_001", storageKey: "r2-tee-001.webp", mimeType: "image/webp", status: "ready" }],
        },
      });
    }
    if (url.pathname === "/_emdash/api/media/med_r2_002") {
      return sendJson(res, 200, {
        success: true,
        data: {
          item: { id: "med_r2_002", storageKey: "r2-tee-002.webp", mimeType: "image/webp", status: "ready" },
        },
      });
    }
    if (
      url.pathname === "/_emdash/api/media/file/r2-tee-001.webp" ||
      url.pathname === "/_emdash/api/media/file/r2-tee-002.webp" ||
      url.pathname === "/_emdash/api/media/file/hero-banner.webp"
    ) {
      imageRequestHeaders.push({ path: url.pathname, headers: { ...req.headers } });
      res.writeHead(200, { "content-type": "image/webp" });
      res.end("RIFF....WEBP");
      return;
    }
    return sendJson(res, 404, { success: false, error: { code: "NOT_FOUND" } });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({
      baseUrl,
      requireMediaLibrary: true,
      headers: buildAuthHeaders({
        EMDASH_AUTH_COOKIE: "emdash_session=valid-test-cookie",
        CF_ACCESS_CLIENT_ID: "client-id",
        CF_ACCESS_CLIENT_SECRET: "client-secret",
      }),
    });
    assert.equal(result.ok, true, `unexpected failures: ${result.failures.join("; ")}`);
    assert.equal(result.pluginId, "r_gshdrqaldna3r7sn");
    assert.equal(result.productCount, 1);
    assert.equal(result.validImageCount, 1);
    assert.equal(result.mediaLibraryChecked, true);
    assert.equal(result.mediaLibraryItemCount, 1);
    assert.equal(result.anonymousImageChecks.length, 3);
    assert.ok(result.anonymousImageChecks.every((check) => check.ok && check.status === 200));
    assert.equal(receivedMediaCookie, "emdash_session=valid-test-cookie");
    assert.equal(imageRequestHeaders.length, 3);
    for (const recorded of imageRequestHeaders) {
      assert.equal(recorded.headers.cookie, undefined);
      assert.equal(recorded.headers.authorization, undefined);
      assert.equal(recorded.headers["cf-access-client-id"], undefined);
      assert.equal(recorded.headers["cf-access-client-secret"], undefined);
    }

    const cli = await runCli(["--base", baseUrl, "--require-media-library", "--format=json"], {
      EMDASH_AUTH_COOKIE: "emdash_session=valid-test-cookie",
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).ok, true);
  });
});

test("live mode refuses cross-origin redirects without forwarding Access or auth credentials to origin B", async () => {
  const originBRequests = [];
  await withMockServer((req, res) => {
    originBRequests.push({ url: req.url, headers: { ...req.headers } });
    sendJson(res, 200, { stolen: true });
  }, async (originB) => {
    // Case 1: catalog/public redirects cross-origin to origin B
    await withMockServer((_req, res) => {
      res.writeHead(302, { location: `${originB}/steal-catalog?token=leak` });
      res.end();
    }, async (originA) => {
      const secretAccessId = "cf-access-id-do-not-forward";
      const secretAccessKey = "cf-access-secret-do-not-forward";
      const secretBearer = "bearer-token-do-not-forward";
      const result = await verifyLiveMediaMapping({
        baseUrl: originA,
        pluginId: "r_gshdrqaldna3r7sn",
        requireMediaLibrary: true,
        headers: buildAuthHeaders({
          CF_ACCESS_CLIENT_ID: secretAccessId,
          CF_ACCESS_CLIENT_SECRET: secretAccessKey,
          EMDASH_AUTH_TOKEN: secretBearer,
        }),
      });
      assert.equal(result.ok, false);
      assert.equal(originBRequests.length, 0);
      assert.ok(result.failures.some((msg) => msg.includes("HTTP 302") && msg.includes("redirects refused")));
      assert.equal(JSON.stringify(result).includes(secretAccessId), false);
      assert.equal(JSON.stringify(result).includes(secretAccessKey), false);
      assert.equal(JSON.stringify(result).includes(secretBearer), false);

      const cli = await runCli(
        ["--base", originA, "--plugin-id", "r_gshdrqaldna3r7sn", "--require-media-library"],
        {
          CF_ACCESS_CLIENT_ID: secretAccessId,
          CF_ACCESS_CLIENT_SECRET: secretAccessKey,
          EMDASH_AUTH_TOKEN: secretBearer,
        },
      );
      assert.equal(cli.status, 1);
      assert.equal(originBRequests.length, 0);
      assert.match(cli.stderr, /HTTP 302 redirect/u);
      assert.equal(cli.stderr.includes(secretAccessKey), false);
      assert.equal(cli.stderr.includes("token=leak"), false);
    });

    // Case 2: /_emdash/api/media?limit=1 and /_emdash/api/media/<id> redirect cross-origin to origin B
    await withMockServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
        return sendJson(res, 200, {
          success: true,
          data: {
            products: [
              {
                id: "prod_1",
                name: "Tee",
                sku: "TEE-1",
                image: { id: "med_1", alt: "Tee", width: 800, height: 600, placeholder: false },
              },
            ],
          },
        });
      }
      if (url.pathname === "/_emdash/api/media" || url.pathname === "/_emdash/api/media/med_1") {
        res.writeHead(302, { location: `${originB}/steal-media` });
        res.end();
        return;
      }
      return sendJson(res, 404, { success: false });
    }, async (originA) => {
      const result = await verifyLiveMediaMapping({
        baseUrl: originA,
        requireMediaLibrary: true,
        headers: buildAuthHeaders({
          CF_ACCESS_CLIENT_ID: "id-1",
          CF_ACCESS_CLIENT_SECRET: "secret-1",
          EMDASH_AUTH_COOKIE: "session=abc",
        }),
      });
      assert.equal(result.ok, false);
      assert.equal(originBRequests.length, 0);
      assert.ok(result.failures.some((msg) => msg.includes("/_emdash/api/media?limit=1") && msg.includes("HTTP 302")));
      assert.ok(result.failures.some((msg) => msg.includes("/_emdash/api/media/med_1") && msg.includes("HTTP 302")));
    });
  });
});

test("live mode validates primary image and every gallery element against the readCommerceImage contract", async () => {
  assert.equal(validateProjectedCommerceImage(null, "Tee", "p").ok, false);
  assert.equal(validateProjectedCommerceImage({}, "Tee", "p").ok, false);
  assert.equal(validateProjectedCommerceImage({ id: "../bad", alt: "x", width: 100, height: 100, placeholder: false }, "Tee", "p").ok, false);
  assert.equal(validateProjectedCommerceImage({ id: "med_1", width: 100, height: 100, placeholder: false }, "Tee", "p").ok, false);
  assert.equal(validateProjectedCommerceImage({ id: "med_1", alt: "x", width: 0, height: 100, placeholder: false }, "Tee", "p").ok, false);
  assert.equal(validateProjectedCommerceImage({ id: "med_1", alt: "x", width: 100, placeholder: false }, "Tee", "p").ok, false);
  assert.equal(validateProjectedCommerceImage({ id: "med_1", alt: "x", width: 100, height: 100 }, "Tee", "p").ok, false);
  assert.equal(validateProjectedCommerceImage({ id: "med_1", alt: "x", width: null, height: null, placeholder: false }, "Tee", "p").ok, true);

  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
      return sendJson(res, 200, {
        success: true,
        data: {
          products: [
            {
              id: "prod_bad_dims",
              name: "Missing Dims",
              sku: "DIM-1",
              image: { id: "med_d", alt: "Dims", placeholder: false },
            },
            {
              id: "prod_bad_gallery",
              name: "Bad Gallery",
              sku: "GAL-1",
              image: { id: "med_ok", src: "/_emdash/api/media/file/ok.webp", alt: "Ok", width: 800, height: 600, placeholder: false },
              gallery: [null, {}, { id: "med_no_alt", width: 640, height: 480, placeholder: false }],
            },
          ],
        },
      });
    }
    if (url.pathname === "/_emdash/api/media/file/ok.webp") {
      res.writeHead(200, { "content-type": "image/webp" });
      res.end("RIFF....WEBP");
      return;
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({ baseUrl });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((msg) => msg.includes("prod_bad_dims") && msg.includes("image.width")));
    assert.ok(result.failures.some((msg) => msg.includes("prod_bad_gallery") && msg.includes("gallery[0]") && msg.includes("image === null")));
    assert.ok(result.failures.some((msg) => msg.includes("prod_bad_gallery") && msg.includes("gallery[1]") && msg.includes("media id")));
    assert.ok(result.failures.some((msg) => msg.includes("prod_bad_gallery") && msg.includes("gallery[2]") && msg.includes("alt")));
  });
});

test("live mode resolves projected media IDs when catalog/public omits image.src and never passes with zero probes", async () => {
  // Case A: resolves via /_emdash/api/media/<id> and catches 302 on anonymous file fetch
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
      return sendJson(res, 200, {
        success: true,
        data: {
          products: [
            {
              id: "prod_1",
              name: "Tee",
              sku: "TEE-1",
              image: { id: "med_1", alt: "Tee", width: 800, height: 600, placeholder: false },
            },
          ],
        },
      });
    }
    if (url.pathname === "/_emdash/api/media/med_1") {
      return sendJson(res, 200, {
        success: true,
        data: { item: { id: "med_1", storageKey: "tee-1.webp", mimeType: "image/webp", status: "ready" } },
      });
    }
    if (url.pathname === "/_emdash/api/media/file/tee-1.webp") {
      res.writeHead(302, { location: "https://example.cloudflareaccess.com/cdn-cgi/access/login" });
      res.end();
      return;
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({ baseUrl });
    assert.equal(result.ok, false);
    assert.equal(result.anonymousImageChecks.length, 1);
    assert.ok(result.failures.some((msg) => msg.includes("/_emdash/api/media/file/tee-1.webp") && msg.includes("HTTP 302")));
  });

  // Case B: unresolved media ID (404 on /_emdash/api/media/<id>, no homepage img) fails closed instead of passing with 0 probes
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
      return sendJson(res, 200, {
        success: true,
        data: {
          products: [
            {
              id: "prod_ghost",
              name: "Ghost Tee",
              sku: "GHOST-1",
              image: { id: "med_missing", alt: "Ghost Tee", width: 800, height: 600, placeholder: false },
            },
          ],
        },
      });
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({ baseUrl });
    assert.equal(result.ok, false);
    assert.equal(result.anonymousImageChecks.length, 0);
    assert.ok(result.failures.some((msg) => msg.includes("med_missing") && msg.includes("could not resolve servable URL")));
    assert.ok(result.failures.some((msg) => msg.includes("no public image URLs could be resolved")));
  });

  // Case C: resolves via rendered homepage <img data-commerce-image="..."> when /_emdash/api/media/<id> is 401
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<html><body><img src="/_emdash/api/media/file/rendered.webp" data-commerce-image="prod_rendered" data-placeholder="false" /></body></html>');
      return;
    }
    if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
      return sendJson(res, 200, {
        success: true,
        data: {
          products: [
            {
              id: "prod_rendered",
              name: "Rendered Tee",
              sku: "REND-1",
              image: { id: "med_rend", alt: "Rendered Tee", width: 800, height: 600, placeholder: false },
            },
          ],
        },
      });
    }
    if (url.pathname === "/_emdash/api/media/file/rendered.webp") {
      res.writeHead(200, { "content-type": "image/webp" });
      res.end("RIFF....WEBP");
      return;
    }
    return sendJson(res, 401, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({ baseUrl });
    assert.equal(result.ok, true, `unexpected failures: ${result.failures.join("; ")}`);
    assert.equal(result.anonymousImageChecks.length, 1);
    assert.equal(result.anonymousImageChecks[0].ok, true);
  });
});

test("live mode resolves public PDP gallery images anonymously when /_emdash/api/media/<id> returns 401", async () => {
  const probedUrls = [];
  const pdpRequestHeaders = [];
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<html><body><a class="shop-card" href="/products/canvas-tote" data-commerce-product="prod_tote" data-product-link>' +
          '<img src="/_emdash/api/media/file/tote-main.png" data-commerce-image="prod_tote" data-placeholder="false" alt="Canvas Tote" />' +
          "</a></body></html>",
      );
      return;
    }
    if (url.pathname === "/products/canvas-tote") {
      pdpRequestHeaders.push({ ...req.headers });
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<html><body><div data-product-gallery="prod_tote">' +
          '<img src="/_emdash/api/media/file/tote-main.png" data-commerce-image="prod_tote" data-placeholder="false" alt="Canvas Tote" />' +
          '<img src="/_emdash/api/media/file/tote-back.png" srcset="/_image?href=%2F_emdash%2Fapi%2Fmedia%2Ffile%2Ftote-back.png&amp;w=300&amp;f=webp 300w" alt="Back view" data-gallery-picture />' +
          '<img src="/_emdash/api/media/file/tote-detail.png" alt="Pocket detail" data-gallery-picture />' +
          "</div></body></html>",
      );
      return;
    }
    if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
      return sendJson(res, 200, {
        success: true,
        data: {
          products: [
            {
              id: "prod_tote",
              name: "Canvas Tote",
              sku: "TOTE-1",
              image: { id: "med_main", alt: "Canvas Tote", width: 1200, height: 900, placeholder: false },
              gallery: [
                { id: "med_back", alt: "Back view", width: 1200, height: 900, placeholder: false },
                { id: "med_detail", alt: "Pocket detail", width: 1200, height: 900, placeholder: false },
              ],
            },
          ],
        },
      });
    }
    if (url.pathname.startsWith("/_emdash/api/media/file/") || url.pathname === "/_image") {
      probedUrls.push(`${url.pathname}${url.search}`);
      res.writeHead(200, { "content-type": url.pathname === "/_image" ? "image/webp" : "image/png" });
      res.end("IMG-BYTES");
      return;
    }
    if (url.pathname.startsWith("/_emdash/api/media/")) {
      return sendJson(res, 401, { success: false, error: { code: "UNAUTHORIZED" } });
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({ baseUrl });
    assert.equal(result.ok, true, `unexpected failures: ${result.failures.join("; ")}`);
    assert.equal(result.productCount, 1);
    assert.equal(result.validImageCount, 1);
    assert.equal(pdpRequestHeaders.length, 1);
    assert.equal(pdpRequestHeaders[0].cookie, undefined);
    assert.equal(pdpRequestHeaders[0].authorization, undefined);
    assert.ok(probedUrls.includes("/_emdash/api/media/file/tote-main.png"));
    assert.ok(probedUrls.includes("/_emdash/api/media/file/tote-back.png"));
    assert.ok(probedUrls.includes("/_emdash/api/media/file/tote-detail.png"));
    assert.ok(probedUrls.some((u) => u.startsWith("/_image?href=") && u.includes("&w=300&f=webp")));
    assert.equal(result.anonymousImageChecks.length, 4);
    assert.ok(result.anonymousImageChecks.every((c) => c.ok && c.status === 200));
  });
});

test("live mode distinguishes broken PDP gallery image (not served) from missing gallery metadata authorization", async () => {
  // Case A: /_emdash/api/media/<id> is 401, PDP renders gallery image, but gallery image returns 302 -> "media image not served / failed anonymous fetch"
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<html><body><a href="/products/mug" data-commerce-product="prod_mug">' +
          '<img src="/_emdash/api/media/file/mug-main.png" data-commerce-image="prod_mug" data-placeholder="false" />' +
          "</a></body></html>",
      );
      return;
    }
    if (url.pathname === "/products/mug") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<html><body><img src="/_emdash/api/media/file/mug-main.png" data-commerce-image="prod_mug" data-placeholder="false" />' +
          '<img src="/_emdash/api/media/file/mug-side.png" alt="Side view" data-gallery-picture /></body></html>',
      );
      return;
    }
    if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
      return sendJson(res, 200, {
        success: true,
        data: {
          products: [
            {
              id: "prod_mug",
              name: "Ceramic Mug",
              sku: "MUG-1",
              image: { id: "med_m1", alt: "Mug", width: 800, height: 600, placeholder: false },
              gallery: [{ id: "med_m2", alt: "Side view", width: 800, height: 600, placeholder: false }],
            },
          ],
        },
      });
    }
    if (url.pathname === "/_emdash/api/media/file/mug-main.png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end("PNG");
      return;
    }
    if (url.pathname === "/_emdash/api/media/file/mug-side.png") {
      res.writeHead(302, { location: "https://example.cloudflareaccess.com/cdn-cgi/access/login" });
      res.end();
      return;
    }
    if (url.pathname.startsWith("/_emdash/api/media/")) {
      return sendJson(res, 401, { success: false });
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({ baseUrl });
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some(
        (msg) =>
          msg.includes("media image not served / failed anonymous fetch") &&
          msg.includes("mug-side.png") &&
          msg.includes("HTTP 302"),
      ),
    );
    assert.equal(
      result.failures.some((msg) => msg.includes("requires authorization")),
      false,
    );
  });

  // Case B: /_emdash/api/media/<id> is 401 AND gallery image is missing from PDP (or no PDP URL) -> distinct "gallery metadata requires authorization"
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<html><body><a href="/products/cap" data-commerce-product="prod_cap">' +
          '<img src="/_emdash/api/media/file/cap-main.png" data-commerce-image="prod_cap" data-placeholder="false" />' +
          '</a><img src="/_emdash/api/media/file/hat-main.png" data-commerce-image="prod_unlinked" data-placeholder="false" /></body></html>',
      );
      return;
    }
    if (url.pathname === "/products/cap") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<html><body><img src="/_emdash/api/media/file/cap-main.png" data-commerce-image="prod_cap" data-placeholder="false" /></body></html>',
      );
      return;
    }
    if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
      return sendJson(res, 200, {
        success: true,
        data: {
          products: [
            {
              id: "prod_cap",
              name: "Cap",
              sku: "CAP-1",
              image: { id: "med_c1", alt: "Cap", width: 800, height: 600, placeholder: false },
              gallery: [{ id: "med_c2", alt: "Cap back", width: 800, height: 600, placeholder: false }],
            },
            {
              id: "prod_unlinked",
              name: "Unlinked Hat",
              sku: "HAT-1",
              image: { id: "med_h1", alt: "Hat", width: 800, height: 600, placeholder: false },
              gallery: [{ id: "med_h2", alt: "Hat back", width: 800, height: 600, placeholder: false }],
            },
          ],
        },
      });
    }
    if (url.pathname.startsWith("/_emdash/api/media/file/")) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end("PNG");
      return;
    }
    if (url.pathname.startsWith("/_emdash/api/media/")) {
      return sendJson(res, 401, { success: false });
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({ baseUrl });
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some(
        (msg) =>
          msg.includes("gallery metadata requires authorization") &&
          msg.includes("HTTP 401") &&
          msg.includes("med_c2") &&
          msg.includes("rendered 0 gallery image(s)"),
      ),
    );
    assert.ok(
      result.failures.some(
        (msg) =>
          msg.includes("gallery metadata requires authorization") &&
          msg.includes("HTTP 401") &&
          msg.includes("med_h2") &&
          msg.includes("no same-origin product detail page URL"),
      ),
    );
    assert.equal(
      result.failures.some((msg) => msg.includes("media image not served")),
      false,
    );
  });
});

test("live mode probes EVERY discovered unique image URL without a 3-URL truncation cap", async () => {
  const probedPaths = [];
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<html><body><img src="/_emdash/api/media/file/hero.webp" alt="Hero" /></body></html>');
      return;
    }
    if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
      return sendJson(res, 200, {
        success: true,
        data: {
          products: [1, 2, 3, 4, 5].map((n) => ({
            id: `prod_${n}`,
            name: `Product ${n}`,
            sku: `SKU-${n}`,
            image: {
              id: `med_${n}`,
              src: `/_emdash/api/media/file/item-${n}.webp`,
              alt: `Product ${n}`,
              width: 800,
              height: 600,
              placeholder: false,
            },
          })),
        },
      });
    }
    if (url.pathname.startsWith("/_emdash/api/media/file/")) {
      probedPaths.push(url.pathname);
      if (url.pathname === "/_emdash/api/media/file/item-4.webp") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "content-type": "image/webp" });
      res.end("RIFF....WEBP");
      return;
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({ baseUrl });
    assert.equal(result.ok, false);
    assert.equal(result.anonymousImageChecks.length, 6);
    assert.equal(probedPaths.length, 6);
    assert.ok(result.failures.some((msg) => msg.includes("item-4.webp") && msg.includes("HTTP 404")));
  });
});

test("live mode fails non-zero when anonymous image fetch hits a 302 Access redirect or non-image Content-Type", async () => {
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<html><body><img src="/_emdash/api/media/file/hero-gated.webp" alt="Hero" /></body></html>');
      return;
    }
    if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
      return sendJson(res, 200, {
        success: true,
        data: {
          products: [
            {
              id: "prod_gated",
              name: "Gated Tee",
              sku: "TEE-GATED",
              image: {
                id: "med_gated",
                src: "/_emdash/api/media/file/tee-gated.webp",
                alt: "Gated Tee",
                width: 800,
                height: 600,
                placeholder: false,
              },
            },
            {
              id: "prod_html",
              name: "Html Mask",
              sku: "HTML-1",
              image: {
                id: "med_html",
                src: "/_emdash/api/media/file/html-login.webp",
                alt: "Html Mask",
                width: 800,
                height: 600,
                placeholder: false,
              },
            },
          ],
        },
      });
    }
    if (url.pathname === "/_emdash/api/media/file/tee-gated.webp" || url.pathname === "/_emdash/api/media/file/hero-gated.webp") {
      res.writeHead(302, {
        location: "https://example.cloudflareaccess.com/cdn-cgi/access/login/store.example.test?kid=abc",
      });
      res.end();
      return;
    }
    if (url.pathname === "/_emdash/api/media/file/html-login.webp") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body>Sign in</body></html>");
      return;
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({
      baseUrl,
      headers: buildAuthHeaders({ EMDASH_AUTH_COOKIE: "session=should-not-be-sent-to-images" }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.anonymousImageChecks.length, 3);
    assert.ok(
      result.failures.some(
        (msg) =>
          msg.includes("tee-gated.webp") &&
          msg.includes("HTTP 302") &&
          msg.includes("https://example.cloudflareaccess.com/cdn-cgi/access/login/store.example.test") &&
          !msg.includes("kid=abc"),
      ),
    );
    assert.ok(result.failures.some((msg) => msg.includes("hero-gated.webp") && msg.includes("HTTP 302")));
    assert.ok(
      result.failures.some(
        (msg) => msg.includes("html-login.webp") && msg.includes("HTTP 200") && msg.includes("text/html"),
      ),
    );

    const cli = await runCli(["--base", baseUrl]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /HTTP 302/u);
  });
});

test("live mode fails non-zero on image === null, image.placeholder === true, and paginated missing images", async () => {
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/_emdash/api/plugins/custom-commerce/catalog/public") {
      const cursor = url.searchParams.get("cursor");
      if (!cursor) {
        return sendJson(res, 200, {
          success: true,
          data: {
            products: [
              {
                id: "prod_placeholder",
                name: "Cap",
                sku: "CAP-1",
                image: { id: "med_p", alt: "Cap", width: 640, height: 480, placeholder: true },
              },
              {
                id: "prod_gallery_placeholder",
                name: "Mug",
                sku: "MUG-1",
                image: { id: "med_ok", src: "/_emdash/api/media/file/mug.webp", alt: "Mug", width: 640, height: 480, placeholder: false },
                gallery: [{ id: "med_gp", alt: "Mug side", width: 640, height: 480, placeholder: true }],
              },
            ],
            cursor: "page-2",
          },
        });
      }
      if (cursor === "page-2") {
        return sendJson(res, 200, {
          success: true,
          data: {
            products: [
              {
                id: "prod_null_image",
                name: "Tote",
                sku: "TOTE-1",
                image: null,
              },
            ],
          },
        });
      }
    }
    if (url.pathname === "/_emdash/api/media/file/mug.webp") {
      res.writeHead(200, { "content-type": "image/webp" });
      res.end("RIFF....WEBP");
      return;
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({
      baseUrl,
      pluginId: "custom-commerce",
    });
    assert.equal(result.ok, false);
    assert.equal(result.productCount, 3);
    assert.equal(result.validImageCount, 1);
    assert.ok(result.failures.some((msg) => msg.includes("prod_placeholder") && msg.includes("image.placeholder === true")));
    assert.ok(result.failures.some((msg) => msg.includes("prod_gallery_placeholder") && msg.includes("gallery[0]") && msg.includes("image.placeholder === true")));
    assert.ok(result.failures.some((msg) => msg.includes("prod_null_image") && msg.includes("image === null")));

    const cli = await runCli(["--base", baseUrl, "--plugin-id", "custom-commerce"]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /prod_null_image/u);
  });
});

test("live mode fails non-zero when --require-media-library sees an empty Media Library while products exist", async () => {
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
      return sendJson(res, 200, {
        success: true,
        data: {
          products: [
            {
              id: "prod_1",
              name: "Shirt",
              sku: "SHIRT-1",
              image: { id: "med_1", src: "/_emdash/api/media/file/shirt.webp", alt: "Shirt", width: 800, height: 600, placeholder: false },
            },
          ],
        },
      });
    }
    if (url.pathname === "/_emdash/api/media") {
      return sendJson(res, 200, { success: true, data: { items: [] } });
    }
    if (url.pathname === "/_emdash/api/media/file/shirt.webp") {
      res.writeHead(200, { "content-type": "image/webp" });
      res.end("RIFF....WEBP");
      return;
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({
      baseUrl,
      requireMediaLibrary: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.mediaLibraryItemCount, 0);
    assert.ok(result.failures.some((msg) => msg.includes("EmDash Media Library is empty (0 items) while 1 published Commerce product(s) exist")));
  });
});

test("live mode auto-discovers custom plugin id from /agents.md and fails closed on 401 media auth without leaking secrets", async () => {
  const secretToken = "super-secret-bearer-token-do-not-echo";
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/agents.md") {
      res.writeHead(200, { "content-type": "text/markdown" });
      res.end("Public catalog: /_emdash/api/plugins/r_custom_store_99/catalog/public\n");
      return;
    }
    if (url.pathname === "/_emdash/api/plugins/r_custom_store_99/catalog/public") {
      return sendJson(res, 200, {
        products: [
          {
            id: "prod_custom",
            name: "Bottle",
            sku: "BOTTLE-1",
            image: { id: "med_b", src: "/_emdash/api/media/file/bottle.webp", alt: "Bottle", width: 800, height: 600, placeholder: false },
          },
        ],
      });
    }
    if (url.pathname === "/_emdash/api/media") {
      return sendJson(res, 401, { success: false, error: { code: "UNAUTHORIZED" } });
    }
    if (url.pathname === "/_emdash/api/media/file/bottle.webp") {
      res.writeHead(200, { "content-type": "image/webp" });
      res.end("RIFF....WEBP");
      return;
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({
      baseUrl,
      requireMediaLibrary: true,
      headers: buildAuthHeaders({ EMDASH_AUTH_TOKEN: secretToken }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.pluginId, "r_custom_store_99");
    assert.ok(result.failures.some((msg) => msg.includes("HTTP 401")));
    assert.equal(JSON.stringify(result).includes(secretToken), false);
  });
});

test("live mode allows empty Media Library when zero products are published", async () => {
  await withMockServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog/public") {
      return sendJson(res, 200, { success: true, data: { products: [] } });
    }
    if (url.pathname === "/_emdash/api/media") {
      return sendJson(res, 200, { success: true, data: { items: [] } });
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({
      baseUrl,
      requireMediaLibrary: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.productCount, 0);
    assert.equal(result.mediaLibraryItemCount, 0);
  });
});

test("CLI parser and header builder reject malformed arguments without echoing secret values", () => {
  assert.throws(() => parseCliArgs(["--unknown-flag"]), /Unknown argument/u);
  assert.throws(() => parseCliArgs(["--base"]), /Missing value for --base/u);
  assert.throws(
    () => buildAuthHeaders({}, ["raw-secret-without-colon"]),
    (err) => err instanceof Error && !err.message.includes("raw-secret-without-colon"),
  );
});
