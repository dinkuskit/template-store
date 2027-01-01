#!/usr/bin/env node

/**
 * Generates compact raster WebP product images for the Playground from the
 * approved starter SVGs (`starter/public/images/products/*.svg` and
 * `starter/seed/merch/*.svg`) and writes the closed manifest consumed by
 * `apps/playground/src/features/playground/playground-storage.ts`.
 *
 * Usage:
 *   node scripts/generate-playground-media.mjs
 *   node scripts/generate-playground-media.mjs --check
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const OUTPUT_DIR = resolve(ROOT, "apps/playground/public/playground-demo-media");
const MANIFEST_PATH = resolve(ROOT, "apps/playground/src/features/playground/media-manifest.json");
const MAX_WEBP_BYTES = 150 * 1024;
const TARGET_WIDTH = 640;
const TARGET_HEIGHT = 480;
const WEBP_QUALITY = 85;

const fromAstro = createRequire(createRequire(import.meta.url).resolve("astro/package.json"));
const sharp = fromAstro("sharp");

const PRODUCT_SOURCES = [
  {
    id: "01D1NKV5PGDEM0000000000001",
    group: "demo",
    kind: "shirt",
    source: "starter/public/images/products/shirt.svg",
    storageKey: "dinkus-demo-shirt-v1.webp",
    alt: "Dinkus Demo Heavyweight T-Shirt",
  },
  {
    id: "01D1NKV5PGDEM0000000000002",
    group: "demo",
    kind: "cap",
    source: "starter/public/images/products/cap.svg",
    storageKey: "dinkus-demo-cap-v1.webp",
    alt: "Dinkus Demo Structured Cap",
  },
  {
    id: "01D1NKV5PGDEM0000000000003",
    group: "demo",
    kind: "mug",
    source: "starter/public/images/products/mug.svg",
    storageKey: "dinkus-demo-mug-v1.webp",
    alt: "Dinkus Demo Ceramic Mug",
  },
  {
    id: "01D1NKV5PGDEM0000000000004",
    group: "demo",
    kind: "hoodie",
    source: "starter/public/images/products/hoodie.svg",
    storageKey: "dinkus-demo-hoodie-v1.webp",
    alt: "Dinkus Demo Everyday Hoodie",
  },
  {
    id: "01D1NKV5PGDEM0000000000005",
    group: "demo",
    kind: "tote",
    source: "starter/public/images/products/tote.svg",
    storageKey: "dinkus-demo-tote-v1.webp",
    alt: "Dinkus Demo Canvas Tote",
  },
  {
    id: "01D1NKV5PGDEM0000000000006",
    group: "demo",
    kind: "throw",
    source: "starter/public/images/products/throw.svg",
    storageKey: "dinkus-demo-throw-v1.webp",
    alt: "Dinkus Demo Woven Throw",
  },
  {
    id: "01D1NKV5PGDEM0000000000007",
    group: "demo",
    kind: "tray",
    source: "starter/public/images/products/tray.svg",
    storageKey: "dinkus-demo-tray-v1.webp",
    alt: "Dinkus Demo Catchall Tray",
  },
  {
    id: "01D1NKV5PGDEM0000000000008",
    group: "demo",
    kind: "socks",
    source: "starter/public/images/products/socks.svg",
    storageKey: "dinkus-demo-socks-v1.webp",
    alt: "Dinkus Demo Ribbed Socks",
  },
  {
    id: "01D1NKV5PGDEM0000000000009",
    group: "demo",
    kind: "bottle",
    source: "starter/public/images/products/bottle.svg",
    storageKey: "dinkus-demo-bottle-v1.webp",
    alt: "Dinkus Demo Steel Bottle",
  },
  {
    id: "01D1NKV5PGMERCH00000000001",
    group: "merch",
    kind: "beanie",
    source: "starter/seed/merch/beanie.svg",
    storageKey: "dinkus-merch-beanie-v1.webp",
    alt: "Ribbed knit beanie",
  },
  {
    id: "01D1NKV5PGMERCH00000000002",
    group: "merch",
    kind: "cap",
    source: "starter/seed/merch/cap.svg",
    storageKey: "dinkus-merch-cap-v1.webp",
    alt: "Canvas baseball cap",
  },
  {
    id: "01D1NKV5PGMERCH00000000003",
    group: "merch",
    kind: "hoodie",
    source: "starter/seed/merch/hoodie.svg",
    storageKey: "dinkus-merch-hoodie-v1.webp",
    alt: "Pullover hoodie",
  },
  {
    id: "01D1NKV5PGMERCH00000000004",
    group: "merch",
    kind: "tee",
    source: "starter/seed/merch/tee.svg",
    storageKey: "dinkus-merch-tee-v1.webp",
    alt: "Classic short-sleeve tee",
  },
];

const checkOnly = process.argv.includes("--check");
const entries = [];

if (!checkOnly) {
  mkdirSync(OUTPUT_DIR, { recursive: true });
}

for (const spec of PRODUCT_SOURCES) {
  const sourcePath = resolve(ROOT, spec.source);
  const outPath = resolve(OUTPUT_DIR, spec.storageKey);
  const assetPath = `/playground-demo-media/${spec.storageKey}`;

  if (!existsSync(sourcePath)) {
    throw new Error(`Missing source SVG: ${spec.source}`);
  }

  let buffer;
  if (checkOnly) {
    if (!existsSync(outPath)) {
      throw new Error(`Missing generated WebP asset: ${outPath}`);
    }
    buffer = readFileSync(outPath);
  } else {
    buffer = await sharp(readFileSync(sourcePath))
      .resize(TARGET_WIDTH, TARGET_HEIGHT, { fit: "contain" })
      .webp({ quality: WEBP_QUALITY, effort: 6 })
      .toBuffer();
    writeFileSync(outPath, buffer);
  }

  if (buffer.byteLength > MAX_WEBP_BYTES) {
    throw new Error(`${spec.storageKey} is ${buffer.byteLength} bytes, exceeding ${MAX_WEBP_BYTES}`);
  }

  const meta = await sharp(buffer).metadata();
  if (meta.format !== "webp" || meta.width !== TARGET_WIDTH || meta.height !== TARGET_HEIGHT) {
    throw new Error(
      `${spec.storageKey} metadata mismatch: format=${meta.format}, ${meta.width}x${meta.height}`,
    );
  }

  const sha256 = createHash("sha256").update(buffer).digest("hex");
  entries.push({
    id: spec.id,
    group: spec.group,
    kind: spec.kind,
    storageKey: spec.storageKey,
    filename: spec.storageKey,
    assetPath,
    contentType: "image/webp",
    size: buffer.byteLength,
    width: meta.width,
    height: meta.height,
    alt: spec.alt,
    source: spec.source,
    sha256,
  });
}

if (checkOnly) {
  const current = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  if (JSON.stringify(current) !== JSON.stringify(entries)) {
    throw new Error("apps/playground/src/features/playground/media-manifest.json is out of sync with generated WebP assets. Re-run `node scripts/generate-playground-media.mjs`.");
  }
  console.log(`playground-media: ok (${entries.length} WebPs verified, max ${Math.max(...entries.map((e) => e.size))} B)`);
} else {
  mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(entries, null, 2)}\n`);
  console.log(`Generated ${entries.length} WebPs in ${OUTPUT_DIR} (max ${Math.max(...entries.map((e) => e.size))} B)`);
}
