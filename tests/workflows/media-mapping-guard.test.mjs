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

test("static mode accepts explicit seed.media mappings and fallback-only /images/ behind Commerce media", async () => {
  const fixture = makeTempFixture({
    "public/uploads/tee.webp": "fake-webp",
    "public/images/products/mug.svg": "<svg />",
    "seed/seed.json": {
      version: "1",
      media: [{ id: "med-tee", path: "public/uploads/tee.webp" }],
      content: {
        products: [
          { id: "tee", slug: "tee", status: "published", data: { title: "Tee", image: "med-tee" } },
        ],
      },
    },
    "scripts/demo-seed-policy.ts": `export const DEMO_PRODUCTS = [{ sku: "DEMO-HOSTED-MUG", name: "Mug" }];\n`,
    "src/features/demo-placeholder.ts": `
      export function demoPlaceholderImage(kind: string): string {
        return \`/images/products/\${kind}.svg\`;
      }
    `,
    "src/components/Card.astro": `---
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
    "public/merch/tee.svg": "<svg />",
    "seed/seed.json": {
      version: "1",
      media: [{ id: "med-existing", path: "public/merch/tee.svg" }],
      content: {
        products: [
          { id: "missing-all", slug: "missing-all", data: { title: "Missing Media" } },
          { id: "missing-visual", slug: "missing-visual", data: { title: "Missing Visual", visual_label: "JACKET" } },
          { id: "unknown-media-id", slug: "unknown-media-id", data: { title: "Bad Ref", image: "med-does-not-exist" } },
        ],
      },
    },
    "src/pages/index.astro": `---\n---\n<main>OK</main>\n`,
  });

  try {
    const result = await verifyStaticMediaMapping({ rootDir: fixture.rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((msg) => msg.includes('"missing-all"') && msg.includes("missing an explicit media asset")));
    assert.ok(result.failures.some((msg) => msg.includes('"missing-visual"') && msg.includes("public/merch/jacket")));
    assert.ok(result.failures.some((msg) => msg.includes('"unknown-media-id"') && msg.includes("med-does-not-exist")));
  } finally {
    fixture.cleanup();
  }
});

test("static mode fails when a demo-seed-policy product lacks its media asset", async () => {
  const fixture = makeTempFixture({
    "public/merch/tee.svg": "<svg />",
    "public/images/products/shirt.svg": "<svg />",
    "seed/seed.json": {
      version: "1",
      content: {
        products: [{ id: "tee", slug: "tee", data: { title: "Tee", visual_label: "TEE" } }],
      },
    },
    "scripts/demo-seed-policy.ts": `
      export const DEMO_PRODUCTS = [
        { sku: "DEMO-HOSTED-SHIRT", name: "Shirt" },
        { sku: "DEMO-HOSTED-BACKPACK", name: "Backpack" },
      ];
    `,
    "src/pages/index.astro": `---\n---\n<main>OK</main>\n`,
  });

  try {
    const result = await verifyStaticMediaMapping({ rootDir: fixture.rootDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((msg) => msg.includes("DEMO-HOSTED-BACKPACK") && msg.includes("public/images/products/backpack.svg")),
    );
  } finally {
    fixture.cleanup();
  }
});

test("static mode catches unguarded static /images/ usage and bypassed ProductMedia props", async () => {
  const fixture = makeTempFixture({
    "public/merch/tee.svg": "<svg />",
    "seed/seed.json": {
      version: "1",
      content: {
        products: [{ id: "tee", slug: "tee", data: { title: "Tee", visual_label: "TEE" } }],
      },
    },
    "src/features/demo-placeholder.ts": `
      export function demoPlaceholderImage(kind: string): string {
        return \`/images/products/\${kind}.svg\`;
      }
    `,
    "src/pages/bad-direct.astro": `---
const heroPhoto = "/images/products/hero.jpg";
---
<img src="/images/products/shirt.svg" alt="Shirt" />
<img src={heroPhoto} alt="Hero" />
`,
    "src/pages/bad-bypass.astro": `---
import ProductMedia from "../components/ProductMedia.astro";
import { demoPlaceholderImage } from "../features/demo-placeholder.js";
---
<ProductMedia image={null} productId="p1" fallbackSrc={demoPlaceholderImage("shirt")} />
<ProductGallery productId="p2" fallbackSrc="/images/products/cap.svg" />
<img src={demoPlaceholderImage("cap")} alt="Cap" />
`,
  });

  try {
    const result = await verifyStaticMediaMapping({ rootDir: fixture.rootDir });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((msg) => msg.includes("bad-direct.astro") && msg.includes("unguarded static /images/ src in <img>")));
    assert.ok(result.failures.some((msg) => msg.includes("bad-direct.astro:2") && msg.includes("unguarded static /images/ reference")));
    assert.ok(result.failures.some((msg) => msg.includes("bad-bypass.astro") && msg.includes("<ProductMedia> passes fallbackSrc without a Commerce/CMS image prop")));
    assert.ok(result.failures.some((msg) => msg.includes("bad-bypass.astro") && msg.includes("<ProductGallery> passes fallbackSrc without a Commerce/CMS image prop")));
    assert.ok(result.failures.some((msg) => msg.includes("bad-bypass.astro") && msg.includes("placeholder helper used directly in <img src>")));
  } finally {
    fixture.cleanup();
  }
});

test("live mode passes when all Commerce products have valid Media Library images, Media Library is populated, and public images serve anonymously as image/*", async () => {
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
              gallery: [{ id: "med_r2_002", alt: "Back view", width: 1200, height: 900, placeholder: false }],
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
          items: [{ id: "med_r2_001", storageKey: "r2-tee-001.webp", mimeType: "image/webp" }],
        },
      });
    }
    if (
      url.pathname === "/_emdash/api/media/file/r2-tee-001.webp" ||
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
    assert.equal(result.anonymousImageChecks.length, 2);
    assert.ok(result.anonymousImageChecks.every((check) => check.ok && check.status === 200));
    assert.equal(receivedMediaCookie, "emdash_session=valid-test-cookie");
    assert.equal(imageRequestHeaders.length, 2);
    for (const recorded of imageRequestHeaders) {
      assert.equal(recorded.headers.cookie, undefined);
      assert.equal(recorded.headers.authorization, undefined);
      assert.equal(recorded.headers["cf-access-client-id"], undefined);
      assert.equal(recorded.headers["cf-access-client-secret"], undefined);
    }

    // Verify CLI invocation exits 0 in live mode
    const cli = await runCli(["--base", baseUrl, "--require-media-library", "--format=json"], {
      EMDASH_AUTH_COOKIE: "emdash_session=valid-test-cookie",
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).ok, true);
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
      // Simulate Cloudflare Access protecting /_emdash/* without a Bypass for /_emdash/api/media/file/*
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

test("live mode probes Media Library file URL anonymously when catalog/public omits image.src", async () => {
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
    if (url.pathname === "/_emdash/api/media") {
      return sendJson(res, 200, {
        success: true,
        data: { items: [{ id: "med_1", storageKey: "tee-1.webp", mimeType: "image/webp" }] },
      });
    }
    if (url.pathname === "/_emdash/api/media/file/tee-1.webp") {
      res.writeHead(302, { location: "https://example.cloudflareaccess.com/cdn-cgi/access/login" });
      res.end();
      return;
    }
    return sendJson(res, 404, { success: false });
  }, async (baseUrl) => {
    const result = await verifyLiveMediaMapping({
      baseUrl,
      requireMediaLibrary: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.anonymousImageChecks.length, 1);
    assert.ok(result.failures.some((msg) => msg.includes("/_emdash/api/media/file/tee-1.webp") && msg.includes("HTTP 302")));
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
                image: { id: "med_ok", alt: "Mug", width: 640, height: 480, placeholder: false },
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
    assert.ok(result.failures.some((msg) => msg.includes("prod_gallery_placeholder") && msg.includes("gallery[0] has placeholder === true")));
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
              image: { id: "med_1", alt: "Shirt", width: 800, height: 600, placeholder: false },
            },
          ],
        },
      });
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
            image: { id: "med_b", alt: "Bottle", width: 800, height: 600, placeholder: false },
          },
        ],
      });
    }
    if (url.pathname === "/_emdash/api/media") {
      return sendJson(res, 401, { success: false, error: { code: "UNAUTHORIZED" } });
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
