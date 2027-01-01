#!/usr/bin/env node

/**
 * Media Library & Commerce Media Mapping guard for EmDash + DinkusKit storefronts.
 *
 * Static mode (default in CI / `pnpm verify:media-mapping`):
 *   1. Verifies every seeded product in `starter/seed/seed.json` and `starter/src/features/demo-catalog/demo-seed-policy.ts`
 *      has an explicit media asset or seed-upload mapping that resolves on disk or in `seed.media`.
 *   2. Scans `src/` to catch unguarded static `/images/...` references that bypass EmDash
 *      Media Library / Commerce `image` fields, while permitting explicit fallback-only usage
 *      directly wired behind Commerce/CMS media resolution.
 *
 * Live/Runtime mode (`--base <url>`):
 *   1. Queries `<base>/_emdash/api/plugins/<pluginId>/catalog/public` (explicit `--plugin-id`
 *      or auto-discovered, with `redirect: "manual"` so credentials are never forwarded across
 *      redirects) and validates every published product's primary `image` and `gallery` items
 *      against the storefront's `readCommerceImage` contract (`id`, `alt`, valid positive/null
 *      `width` & `height`, `placeholder === false`).
 *   2. Resolves projected media IDs when `src`/`url` is absent (via `/_emdash/api/media/<id>`,
 *      rendered `<img data-commerce-image>` on `<base>/`, or rendered `<img data-gallery-picture>`
 *      on same-origin product detail pages when metadata requires authorization), failing closed
 *      with distinct metadata-auth vs image-serving diagnostics if any projected media cannot be
 *      resolved or zero image probes would run.
 *   3. Probes EVERY unique discovered image URL anonymously (zero auth headers,
 *      `redirect: "manual"`, bounded concurrency) and fails non-zero unless `HTTP 200` with
 *      an `image/*` Content-Type is returned.
 *   4. With `--require-media-library`, queries `<base>/_emdash/api/media?limit=1` (with
 *      `redirect: "manual"` and supplied auth headers/env) and fails non-zero if
 *      `items.length === 0` while published products exist, or if auth/endpoint fails.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { commerceProfile } from "../starter/src/features/commerce-profile/profiles.mjs";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");
const SOURCE_EXTENSIONS = new Set([".astro", ".ts", ".tsx", ".js", ".jsx", ".mjs"]);
const SEED_MEDIA_FIELDS = ["image", "featured_image", "featuredImage", "media", "mediaId", "mediaAsset", "gallery"];
const SAFE_SEGMENT = /^[a-z0-9-]+$/u;
const SAFE_PLUGIN_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const MEDIA_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const SAFE_STORAGE_KEY = /^[A-Za-z0-9._-]+$/u;
const STORAGE_KEY_MAX = 1024;
const MAX_ALT_LENGTH = 1024;
const MAX_CATALOG_PAGES = 100;
const PROBE_CONCURRENCY = 6;
const DEFAULT_TIMEOUT_MS = 15_000;
let dynamicImportSeq = 0;

/**
 * Matches an expression that directly reads a resolved Commerce/CMS media value or helper
 * (never a file-wide import or trivial literal like `undefined`/`null`).
 */
const DIRECT_MEDIA_EXPR_SIGNAL =
  /\b(?:resolved(?:Image|Media)?(?:\??\.(?:src|url))?|resolveCommerceImage\s*\(|commerceImage(?:\??\.(?:src|url))?|mediaUrl|getPublicMediaUrl\s*\(|handleMediaGet\s*\(|(?:product|commerce|linkedProduct|item|entry|card)\.image(?:\??\.(?:src|url))?|\$media(?:\??\.(?:src|url))?)\b/u;
const TRIVIAL_NON_MEDIA_LITERAL = /^(?:null|undefined|false|true|0|NaN|""|''|``|\{\s*\}|\[\s*\])$/u;
const FALLBACK_NAME_SIGNAL = /(?:fallback|placeholder)/iu;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Resolve a relative path strictly inside `baseDir`, returning null on traversal. */
function resolveWithin(baseDir, relPath) {
  const normalizedBase = resolve(baseDir);
  const candidate = resolve(normalizedBase, relPath);
  if (candidate === normalizedBase || candidate.startsWith(`${normalizedBase}/`) || candidate.startsWith(`${normalizedBase}\\`)) {
    return candidate;
  }
  return null;
}

function hasPublicAsset(publicDir, relPath) {
  const candidate = resolveWithin(publicDir, relPath);
  return Boolean(candidate && existsSync(candidate));
}

/** Run `worker` over `items` with bounded concurrency, preserving output order. */
async function mapWithConcurrency(items, concurrency, worker) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) break;
        results[index] = await worker(items[index], index);
      }
    }),
  );

  return results;
}

/**
 * Strip JS/TS comments while preserving line count and string literals.
 */
function stripJsComments(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // String or template literal
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        if (c === "\\" && i + 1 < len) {
          out += c + source[i + 1];
          i += 2;
          continue;
        }
        out += c;
        i += 1;
        if (c === quote) break;
      }
      continue;
    }

    // Line comment (avoid stripping inside URLs like https://)
    if (ch === "/" && next === "/") {
      const prev = i > 0 ? source[i - 1] : "";
      if (prev === ":" || prev === "\\") {
        out += "//";
        i += 2;
        continue;
      }
      while (i < len && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < len) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Strip comments from an Astro file: JS comments in frontmatter, HTML/JSX/CSS comments in body.
 * Preserves line numbers 1:1.
 */
function stripAstroComments(source) {
  let frontmatterEnd = -1;
  if (/^---[ \t]*\r?\n/u.test(source)) {
    const firstNewline = source.indexOf("\n");
    const closeMatch = /\r?\n---[ \t]*(?:\r?\n|$)/u.exec(source.slice(firstNewline));
    if (closeMatch) {
      frontmatterEnd = firstNewline + closeMatch.index + closeMatch[0].length;
    }
  }

  const head = frontmatterEnd > 0 ? stripJsComments(source.slice(0, frontmatterEnd)) : "";
  const body = frontmatterEnd > 0 ? source.slice(frontmatterEnd) : source;

  const preserveLines = (match) => match.replace(/[^\n]/gu, " ");
  const strippedBody = body
    .replace(/<!--[\s\S]*?-->/gu, preserveLines)
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/gu, preserveLines)
    .replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/giu, (_m, open, css, close) =>
      `${open}${css.replace(/\/\*[\s\S]*?\*\//gu, preserveLines)}${close}`);

  return head + strippedBody;
}

function stripComments(source, filePath) {
  return extname(filePath) === ".astro" ? stripAstroComments(source) : stripJsComments(source);
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * Scan JSX/Astro opening tags matching `tagNames`, balancing `{...}` expressions and quotes.
 */
function findOpeningTags(source, tagNames) {
  const pattern = new RegExp(`<(${tagNames.join("|")})(?=[\\s/>])`, "gu");
  const tags = [];
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const tagName = match[1];
    const start = match.index;
    let i = start + match[0].length;
    let braceDepth = 0;
    let quote = null;

    while (i < source.length) {
      const ch = source[i];
      if (quote) {
        if (ch === "\\" && quote !== '"' && quote !== "'") {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === "{") {
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === "}" && braceDepth > 0) {
        braceDepth -= 1;
        i += 1;
        continue;
      }
      if (ch === ">" && braceDepth === 0) {
        tags.push({
          tagName,
          start,
          end: i + 1,
          line: lineNumberAt(source, start),
          attrs: source.slice(start + match[0].length, i),
          raw: source.slice(start, i + 1),
        });
        break;
      }
      i += 1;
    }
  }
  return tags;
}

/** Extract a named JSX/HTML attribute value (`"..."`, `'...'`, or `{...}`) from a tag's attrs string. */
function readTagAttribute(attrs, name) {
  const re = new RegExp(`(?:^|[\\s])${name}\\s*=\\s*`, "gu");
  const match = re.exec(attrs);
  if (!match) return null;
  let i = match.index + match[0].length;
  const first = attrs[i];
  if (first === '"' || first === "'") {
    const end = attrs.indexOf(first, i + 1);
    if (end === -1) return null;
    return { kind: "literal", value: attrs.slice(i + 1, end) };
  }
  if (first === "{") {
    let depth = 0;
    let quote = null;
    const start = i + 1;
    while (i < attrs.length) {
      const ch = attrs[i];
      if (quote) {
        if (ch === "\\" && i + 1 < attrs.length) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          return { kind: "expression", value: attrs.slice(start, i).trim() };
        }
      }
      i += 1;
    }
  }
  return null;
}

function listSourceFiles(dir) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listSourceFiles(full));
    } else if (SOURCE_EXTENSIONS.has(extname(entry.name))) {
      results.push(full);
    }
  }
  return results.sort();
}

/** Derive the expected asset stem for a demo seed product (matches demo-products.ts). */
export function demoProductAssetStem(product) {
  const base = String(product.sku ?? "").replace(/^DEMO-HOSTED-/u, "").toLowerCase();
  return product.variant ? base.replace(/-[a-z]+$/u, "") : base;
}

function validateSeedMediaReference(ref, context) {
  const { rootDir, publicDir, seedMediaIds, hasSeedMediaManifest, productLabel } = context;
  if (typeof ref === "string") {
    const trimmed = ref.trim();
    if (!trimmed) return `seed product "${productLabel}" has an empty media reference`;
    if (seedMediaIds.has(trimmed)) return null;
    if (/^https?:\/\//iu.test(trimmed) || trimmed.startsWith("/_emdash/api/media/")) return null;
    if (trimmed.startsWith("/")) {
      const target = resolveWithin(publicDir, trimmed.slice(1));
      if (!target || !existsSync(target)) {
        return `seed product "${productLabel}" references missing public media asset "${trimmed}"`;
      }
      return null;
    }
    if (trimmed.includes("/") || /\.[a-z0-9]{2,5}$/iu.test(trimmed)) {
      const inRoot = resolveWithin(rootDir, trimmed);
      const inPublic = resolveWithin(publicDir, trimmed);
      if ((inRoot && existsSync(inRoot)) || (inPublic && existsSync(inPublic))) return null;
      return `seed product "${productLabel}" references missing media file "${trimmed}"`;
    }
    if (hasSeedMediaManifest) {
      return `seed product "${productLabel}" references unknown seed media id "${trimmed}"`;
    }
    return `seed product "${productLabel}" references media id "${trimmed}" without a matching seed.media manifest entry`;
  }
  if (Array.isArray(ref)) {
    if (ref.length === 0) return `seed product "${productLabel}" has an empty gallery media array`;
    for (const item of ref) {
      const err = validateSeedMediaReference(item, context);
      if (err) return err;
    }
    return null;
  }
  if (isObject(ref)) {
    if (isObject(ref.$media) && typeof ref.$media.file === "string") {
      const file = ref.$media.file;
      const target = resolveWithin(dirname(context.seedPath), file);
      if (!file || !target || !existsSync(target)) return `seed product "${productLabel}" references missing seed media file "${file}"`;
      return null;
    }
    const candidate = ref.id ?? ref.mediaId ?? ref.storageKey ?? ref.url ?? ref.src ?? ref.path;
    if (typeof candidate === "string" && candidate.trim()) {
      return validateSeedMediaReference(candidate, context);
    }
    return `seed product "${productLabel}" has a media object without id, storageKey, url, or path`;
  }
  return `seed product "${productLabel}" has an unsupported media reference type`;
}

function validateSeedFile({ rootDir, seedPath, publicDir }) {
  const failures = [];
  if (!existsSync(seedPath)) {
    return { productCount: 0, failures: [`seed file not found: ${relative(rootDir, seedPath) || seedPath}`] };
  }
  let seed;
  try {
    seed = JSON.parse(readFileSync(seedPath, "utf8"));
  } catch (error) {
    return { productCount: 0, failures: [`failed to parse seed JSON (${seedPath}): ${error.message}`] };
  }

  const hasSeedMediaManifest = Array.isArray(seed?.media);
  const seedMediaIds = new Set();
  if (hasSeedMediaManifest) {
    for (const item of seed.media) {
      if (!isObject(item)) continue;
      for (const key of [item.id, item.slug]) {
        if (typeof key === "string" && key.trim()) seedMediaIds.add(key.trim());
      }
      const localPath = item.path ?? item.file;
      if (typeof localPath === "string" && localPath.trim() && !/^https?:\/\//iu.test(localPath)) {
        const cleaned = localPath.trim().replace(/^\/+/u, "");
        const inRoot = resolveWithin(rootDir, cleaned);
        const inPublic = resolveWithin(publicDir, cleaned);
        if (!(inRoot && existsSync(inRoot)) && !(inPublic && existsSync(inPublic))) {
          failures.push(`seed.media entry "${item.id ?? item.slug ?? localPath}" references missing file "${localPath}"`);
        }
      }
    }
  }

  const products = Array.isArray(seed?.content?.products) ? seed.content.products : [];
  for (const entry of products) {
    const productLabel = String(entry?.slug || entry?.id || "(unnamed product)");
    const data = isObject(entry?.data) ? entry.data : {};
    const explicitKey = SEED_MEDIA_FIELDS.find((field) => data[field] !== undefined && data[field] !== null && data[field] !== "");

    if (explicitKey) {
      const err = validateSeedMediaReference(data[explicitKey], {
        seedPath,
        rootDir,
        publicDir,
        seedMediaIds,
        hasSeedMediaManifest,
        productLabel,
      });
      if (err) failures.push(err);
      continue;
    }

    failures.push(`seed product "${productLabel}" is missing an explicit media asset or seed-upload mapping`);
  }

  return { productCount: products.length, failures };
}

async function validateDemoSeedPolicy({ rootDir, demoSeedPath, publicDir, requireDemoSeed }) {
  const failures = [];
  if (!existsSync(demoSeedPath)) {
    if (requireDemoSeed) {
      failures.push(`demo seed policy not found: ${relative(rootDir, demoSeedPath) || demoSeedPath}`);
    }
    return { productCount: 0, failures };
  }

  let mod;
  try {
    dynamicImportSeq += 1;
    mod = await import(`${pathToFileURL(resolve(demoSeedPath)).href}?v=${dynamicImportSeq}`);
  } catch (error) {
    return { productCount: 0, failures: [`failed to load demo seed policy (${demoSeedPath}): ${error.message}`] };
  }

  const demoProducts = mod?.DEMO_PRODUCTS;
  if (!Array.isArray(demoProducts)) {
    return { productCount: 0, failures: [`demo seed policy does not export DEMO_PRODUCTS array`] };
  }

  for (const product of demoProducts) {
    const sku = typeof product?.sku === "string" ? product.sku.trim() : "";
    if (!sku) {
      failures.push("demo seed product is missing a sku");
      continue;
    }
    const explicitAsset = product.mediaAsset ?? product.image ?? product.imagePath ?? product.media;
    if (typeof explicitAsset === "string" && explicitAsset.trim()) {
      const trimmed = explicitAsset.trim();
      if (/^https?:\/\//iu.test(trimmed) || trimmed.startsWith("/_emdash/api/media/")) continue;
      const target = trimmed.startsWith("/")
        ? resolveWithin(publicDir, trimmed.slice(1))
        : resolveWithin(rootDir, trimmed) ?? resolveWithin(publicDir, trimmed);
      if (!target || !existsSync(target)) {
        failures.push(`demo seed product "${sku}" references missing media asset "${trimmed}"`);
      }
      continue;
    }

    const stem = demoProductAssetStem(product);
    if (!SAFE_SEGMENT.test(stem) || !hasPublicAsset(publicDir, `images/products/${stem}.svg`)) {
      failures.push(`demo seed product "${sku}" is missing media asset "starter/public/images/products/${stem}.svg"`);
    }
  }

  return { productCount: demoProducts.length, failures };
}

/**
 * Verify that the primary side of a `??`, `||`, or `? ... :` fallback expression directly
 * references a real resolved Commerce/CMS media expression (never `undefined`/`null`/literal).
 */
function hasDirectMediaPrimary(primarySide) {
  const trimmed = primarySide.trim();
  if (!trimmed || TRIVIAL_NON_MEDIA_LITERAL.test(trimmed)) return false;
  return DIRECT_MEDIA_EXPR_SIGNAL.test(trimmed);
}

/**
 * Inspect an expression containing a `/images/` fallback (e.g. `resolved?.src ?? "/images/..."`
 * or `resolved ? resolved.src : "/images/..."`) and ensure the primary branch directly reads
 * Commerce/CMS media.
 */
function isDirectMediaFallbackExpression(expr) {
  const imageIdx = expr.search(/["'`][^"'`]*\/images\//u);
  if (imageIdx <= 0) return false;
  const before = expr.slice(0, imageIdx).trimEnd();
  if (before.endsWith("??") || before.endsWith("||")) {
    return hasDirectMediaPrimary(before.slice(0, -2));
  }
  if (before.endsWith(":")) {
    const qIdx = before.lastIndexOf("?");
    if (qIdx === -1) return false;
    const cond = before.slice(0, qIdx).trim();
    const consequent = before.slice(qIdx + 1, -1).trim();
    return hasDirectMediaPrimary(cond) || hasDirectMediaPrimary(consequent);
  }
  return false;
}

/**
 * Determine whether a `/images/...` literal at `index` in comment-stripped source is
 * strictly scoped to a legitimate fallback/placeholder helper or direct media fallback expression.
 */
function classifyStaticImageReference(source, index) {
  const lineStart = source.lastIndexOf("\n", index) + 1;
  const beforeOnLine = source.slice(lineStart, index);

  // Direct fallback side of `??`, `||`, or ternary `:` where the LHS itself reads Commerce/CMS media
  const stmtStart = Math.max(
    source.lastIndexOf(";", index),
    source.lastIndexOf("{", index),
    source.lastIndexOf("\n", index - 1),
  ) + 1;
  const exprSlice = source.slice(Math.max(lineStart, stmtStart), source.indexOf("\n", index) === -1 ? source.length : source.indexOf("\n", index));
  const assignIdx = exprSlice.indexOf("=");
  const rhs = assignIdx !== -1 && !/^[=!<>]/u.test(exprSlice.slice(assignIdx + 1))
    ? exprSlice.slice(assignIdx + 1)
    : exprSlice;
  if (/(?:\?\?|\|\||:)\s*$/u.test(beforeOnLine) && isDirectMediaFallbackExpression(rhs)) {
    return { allowed: true, exportedHelper: null };
  }

  // Inside an exported fallback/placeholder helper function (e.g. demoPlaceholderImage)
  const exportedFnMatches = [...source.slice(0, index).matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/gu)];
  const lastExportedFn = exportedFnMatches.at(-1);
  if (lastExportedFn && FALLBACK_NAME_SIGNAL.test(lastExportedFn[1])) {
    const bodyStart = source.indexOf("{", lastExportedFn.index + lastExportedFn[0].length);
    if (bodyStart !== -1 && bodyStart < index) {
      let depth = 0;
      let closedBeforeIndex = false;
      for (let i = bodyStart; i < index; i += 1) {
        if (source[i] === "{") depth += 1;
        else if (source[i] === "}") {
          depth -= 1;
          if (depth === 0) {
            closedBeforeIndex = true;
            break;
          }
        }
      }
      if (!closedBeforeIndex) {
        return { allowed: true, exportedHelper: lastExportedFn[1] };
      }
    }
  }

  return { allowed: false, exportedHelper: null };
}

/**
 * Extract real string and template literals from comment-stripped source.
 * Single/double-quoted literals stop at unescaped newlines so stray apostrophes
 * in Astro prose never swallow subsequent lines.
 */
function findStringLiterals(source) {
  const literals = [];
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === "\n") break;
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (closed) {
        literals.push({ start, end: i, value: source.slice(start + 1, i - 1) });
      }
      continue;
    }

    if (ch === "`") {
      const start = i;
      i += 1;
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === "`") {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (closed) {
        literals.push({ start, end: i, value: source.slice(start + 1, i - 1) });
      }
      continue;
    }

    i += 1;
  }

  return literals;
}

function scanStorefrontSources({ rootDir, srcDirs }) {
  const files = srcDirs.flatMap((srcDir) => listSourceFiles(srcDir));
  const failures = [];
  const exportedPlaceholderHelpers = new Set();
  const strippedByFile = new Map();

  for (const filePath of files) {
    const raw = readFileSync(filePath, "utf8");
    const stripped = stripComments(raw, filePath);
    const relPath = relative(rootDir, filePath) || filePath;
    strippedByFile.set(relPath, stripped);

    const checkedRanges = [];

    // 1. Ensure <ProductMedia> and <ProductGallery> never pass fallbackSrc while omitting or nulling `image`.
    for (const tag of findOpeningTags(stripped, ["ProductMedia", "ProductGallery"])) {
      const fallbackAttr = readTagAttribute(tag.attrs, "fallbackSrc");
      if (!fallbackAttr) continue;
      const imageAttr = readTagAttribute(tag.attrs, "image");
      const validImageProp =
        imageAttr !== null &&
        ((imageAttr.kind === "expression" && !TRIVIAL_NON_MEDIA_LITERAL.test(imageAttr.value) && imageAttr.value.length > 0) ||
          (imageAttr.kind === "literal" && imageAttr.value.trim().length > 0));
      if (!validImageProp) {
        failures.push(`${relPath}:${tag.line}: <${tag.tagName}> passes fallbackSrc without a Commerce/CMS image prop`);
      } else {
        // Legitimate fallbackSrc inside a valid <ProductMedia image={...}> / <ProductGallery image={...}>
        checkedRanges.push([tag.start, tag.end]);
      }
    }

    // 2. Flag unguarded static `/images/...` inside <img> / <source> tags.
    //    Direct literal `/images/...` on <img>/<source> is NEVER exempt (even with data-placeholder="true").
    //    Dynamic expressions are exempt ONLY when the LHS directly references resolved Commerce/CMS media.
    for (const tag of findOpeningTags(stripped, ["img", "source"])) {
      checkedRanges.push([tag.start, tag.end]);
      for (const attrName of ["src", "srcset"]) {
        const attr = readTagAttribute(tag.attrs, attrName);
        if (!attr || !/\/images\//u.test(attr.value)) continue;

        if (attr.kind === "literal") {
          failures.push(
            `${relPath}:${tag.line}: unguarded static /images/ ${attrName} in <${tag.tagName}> bypasses EmDash Media Library / Commerce image fields`,
          );
        } else if (!isDirectMediaFallbackExpression(attr.value)) {
          failures.push(
            `${relPath}:${tag.line}: unguarded /images/ expression in <${tag.tagName} ${attrName}={...}> bypasses EmDash Media Library / Commerce image fields`,
          );
        }
      }
    }

    // 3. Scan remaining string/template literals containing `/images/` outside checked tags.
    for (const literal of findStringLiterals(stripped)) {
      if (!/\/images\//u.test(literal.value)) continue;
      // Raw source bytes for the seed uploader are not a storefront URL.
      if (literal.value === "../../../public/images/products/*.svg" &&
          stripped.slice(0, literal.start).endsWith("import.meta.glob<string>(") &&
          stripped.slice(literal.end).startsWith(', { query: "?raw"')) continue;
      const idx = literal.start;
      if (checkedRanges.some(([start, end]) => idx >= start && idx < end)) continue;
      const classification = classifyStaticImageReference(stripped, idx);
      if (classification.allowed) {
        if (classification.exportedHelper) exportedPlaceholderHelpers.add(classification.exportedHelper);
      } else {
        const line = lineNumberAt(stripped, idx);
        failures.push(
          `${relPath}:${line}: unguarded static /images/ reference bypasses EmDash Media Library / Commerce image fields`,
        );
      }
    }
  }

  // 4. Verify exported placeholder helpers (e.g., demoPlaceholderImage) are never wired directly into <img src={...}>.
  if (exportedPlaceholderHelpers.size > 0) {
    const helperPattern = new RegExp(`\\b(?:${[...exportedPlaceholderHelpers].join("|")})\\s*\\(`, "u");
    for (const [relPath, stripped] of strippedByFile) {
      for (const tag of findOpeningTags(stripped, ["img", "source"])) {
        for (const attrName of ["src", "srcset"]) {
          const attr = readTagAttribute(tag.attrs, attrName);
          if (attr && helperPattern.test(attr.value)) {
            failures.push(
              `${relPath}:${tag.line}: placeholder helper used directly in <${tag.tagName} ${attrName}> instead of fallbackSrc behind Commerce/CMS media`,
            );
          }
        }
      }
    }
  }

  return { scannedFileCount: files.length, failures };
}

/**
 * Run static CI checks for seeded product media mappings and storefront source usage.
 */
export async function verifyStaticMediaMapping(options = {}) {
  const rootDir = resolve(options.rootDir ?? DEFAULT_ROOT);
  const seedPath = resolve(rootDir, options.seedPath ?? "starter/seed/seed.json");
  const demoSeedPath = resolve(rootDir, options.demoSeedPath ?? "starter/src/features/demo-catalog/demo-seed-policy.ts");
  const publicDir = resolve(rootDir, options.publicDir ?? "starter/public");
  // The store's pages, and what the playground and the proof store add to them.
  const srcDirs = (options.srcDirs ?? ["starter/src", "apps"]).map((dir) => resolve(rootDir, dir));
  const requireDemoSeed = Boolean(options.demoSeedPath);

  const seedResult = validateSeedFile({ rootDir, seedPath, publicDir });
  const demoResult = await validateDemoSeedPolicy({ rootDir, demoSeedPath, publicDir, requireDemoSeed });
  const srcResult = scanStorefrontSources({ rootDir, srcDirs });

  const failures = [...seedResult.failures, ...demoResult.failures, ...srcResult.failures];
  return {
    ok: failures.length === 0,
    mode: "static",
    seedProductCount: seedResult.productCount,
    demoProductCount: demoResult.productCount,
    scannedFileCount: srcResult.scannedFileCount,
    failures,
  };
}

function defaultCandidatePluginIds() {
  const ids = [];
  for (const name of ["stable", "beta"]) {
    try {
      const id = commerceProfile(name).runtimeId;
      if (id && !ids.includes(id)) ids.push(id);
    } catch {
      // Ignore profile lookup errors
    }
  }
  if (!ids.includes("dinkus-commerce")) ids.push("dinkus-commerce");
  return ids;
}

function sanitizeRedirectLocation(location, baseUrl) {
  if (!location) return "(missing Location header)";
  try {
    const resolved = new URL(location, baseUrl);
    return `${resolved.origin}${resolved.pathname}`;
  } catch {
    return location.split(/[?#]/u, 1)[0] || "(unparseable redirect)";
  }
}

/**
 * Fetch JSON with `redirect: "manual"` so auth/Access headers are NEVER forwarded
 * across redirects (same-origin or cross-origin). Any 3xx response fails immediately.
 */
async function fetchJsonWithTimeout(fetchImpl, url, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "application/json", ...headers },
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {});
      return {
        status: response.status,
        ok: false,
        redirected: true,
        redirectLocation: sanitizeRedirectLocation(response.headers.get("location"), url),
        json: null,
        text: "",
      };
    }
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, ok: response.ok, redirected: false, redirectLocation: null, json, text };
  } finally {
    clearTimeout(timer);
  }
}

function unwrapEnvelope(body) {
  if (!isObject(body)) return null;
  if (body.success === false) return null;
  if (isObject(body.data)) return body.data;
  return body;
}

/**
 * Read public `/agents.md` anonymously with `redirect: "manual"` to discover custom plugin IDs.
 */
async function discoverPluginIdsFromAgentsDoc(fetchImpl, baseUrl, timeoutMs) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${baseUrl}/agents.md`, {
        method: "GET",
        redirect: "manual",
        headers: { accept: "text/markdown,text/plain;q=0.9,*/*;q=0.8" },
        signal: controller.signal,
      });
      if (response.status !== 200) {
        await response.body?.cancel?.().catch(() => {});
        return [];
      }
      const text = await response.text();
      const ids = [];
      for (const match of text.matchAll(/\/_emdash\/api\/plugins\/([A-Za-z0-9_-]{1,128})\//gu)) {
        if (!ids.includes(match[1])) ids.push(match[1]);
      }
      return ids;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return [];
  }
}

function decodeHtmlEntities(value) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&#38;", "&")
    .replaceAll("&#x26;", "&")
    .replaceAll("&#X26;", "&")
    .replaceAll("&quot;", '"');
}

function resolveCandidateImageUrl(rawUrl, baseUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = decodeHtmlEntities(rawUrl).trim();
  if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return null;
  try {
    const resolved = new URL(trimmed, `${baseUrl}/`);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function resolveSameOriginUrl(rawUrl, baseUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = decodeHtmlEntities(rawUrl).trim();
  if (!trimmed) return null;
  try {
    const baseOrigin = new URL(baseUrl).origin;
    const resolved = new URL(trimmed, `${baseUrl}/`);
    if ((resolved.protocol !== "http:" && resolved.protocol !== "https:") || resolved.origin !== baseOrigin) {
      return null;
    }
    return resolved.href;
  } catch {
    return null;
  }
}

function parseSrcsetUrls(rawSrcset, baseUrl) {
  if (typeof rawSrcset !== "string" || !rawSrcset.trim()) return [];
  const decoded = decodeHtmlEntities(rawSrcset);
  const urls = [];
  for (const part of decoded.split(",")) {
    const candidate = part.trim().split(/\s+/u, 1)[0];
    if (!candidate) continue;
    const resolved = resolveCandidateImageUrl(candidate, baseUrl);
    if (resolved && !urls.includes(resolved)) urls.push(resolved);
  }
  return urls;
}

function validProjectedDimension(value) {
  if (value === null) return true;
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Validate a projected Commerce image against `readCommerceImage` (`starter/src/features/commerce-catalog/media.ts`)
 * AND require `placeholder === false`.
 */
export function validateProjectedCommerceImage(value, productName, label) {
  if (value === null || value === undefined) {
    return { ok: false, error: `${label} has image === null` };
  }
  if (!isObject(value)) {
    return { ok: false, error: `${label} has malformed image payload` };
  }
  if (typeof value.id !== "string" || !MEDIA_ID.test(value.id)) {
    return { ok: false, error: `${label} has missing or invalid media id` };
  }
  if (typeof value.alt !== "string" || value.alt.length > MAX_ALT_LENGTH) {
    return { ok: false, error: `${label} has missing or invalid image alt text` };
  }
  const effectiveAlt = value.alt.trim() || (typeof productName === "string" ? productName.trim() : "");
  if (!effectiveAlt) {
    return { ok: false, error: `${label} has empty image alt text` };
  }
  if (typeof value.placeholder !== "boolean") {
    return { ok: false, error: `${label} has missing or non-boolean image.placeholder` };
  }
  if (value.placeholder === true) {
    return { ok: false, error: `${label} has image.placeholder === true` };
  }
  if (!Object.hasOwn(value, "width") || !validProjectedDimension(value.width)) {
    return { ok: false, error: `${label} has missing or invalid image.width` };
  }
  if (!Object.hasOwn(value, "height") || !validProjectedDimension(value.height)) {
    return { ok: false, error: `${label} has missing or invalid image.height` };
  }
  return { ok: true, id: value.id, src: value.src ?? value.url ?? null };
}

/**
 * Extract `/_emdash/api/media/file/...` URLs (including inside `/_image?href=...`),
 * rendered `<img data-commerce-image ... src="...">` URLs, and same-origin product detail
 * page links (`<a data-commerce-product="..." href="...">`) from homepage HTML.
 */
function extractHomepageMediaInfo(html, baseUrl) {
  const urls = [];
  const productImages = new Map();
  const productLinks = new Map();
  const placeholderProductIds = new Set();

  const add = (raw) => {
    const resolved = resolveCandidateImageUrl(raw, baseUrl);
    if (resolved && !urls.includes(resolved)) urls.push(resolved);
    return resolved;
  };

  for (const match of html.matchAll(/(?:https?:\/\/[^"'\s)<>]+)?\/_emdash\/api\/media\/file\/[^"'\s)<>?#]+/gu)) {
    add(match[0]);
  }
  for (const match of html.matchAll(/\/_image\?[^"'\s)<>]*\bhref=([^&"'\s)<>]+)/gu)) {
    try {
      const decoded = decodeURIComponent(decodeHtmlEntities(match[1]));
      if (decoded.includes("/_emdash/api/media/file/")) add(decoded);
    } catch {
      // Ignore malformed percent-encoding
    }
  }
  for (const tag of findOpeningTags(html, ["a"])) {
    const commerceProductAttr = readTagAttribute(tag.attrs, "data-commerce-product");
    if (!commerceProductAttr || commerceProductAttr.kind !== "literal" || !commerceProductAttr.value.trim()) continue;
    const hrefAttr = readTagAttribute(tag.attrs, "href");
    if (!hrefAttr || hrefAttr.kind !== "literal") continue;
    const resolvedHref = resolveSameOriginUrl(hrefAttr.value, baseUrl);
    if (resolvedHref && !productLinks.has(commerceProductAttr.value.trim())) {
      productLinks.set(commerceProductAttr.value.trim(), resolvedHref);
    }
  }
  for (const tag of findOpeningTags(html, ["img"])) {
    const commerceAttr = readTagAttribute(tag.attrs, "data-commerce-image");
    if (!commerceAttr || commerceAttr.kind !== "literal" || !commerceAttr.value.trim()) continue;
    const productId = commerceAttr.value.trim();
    const placeholderAttr = readTagAttribute(tag.attrs, "data-placeholder");
    const isDemoPlaceholder = /\bdata-demo-placeholder\b/u.test(tag.attrs) || placeholderAttr?.value === "true";
    if (isDemoPlaceholder) {
      placeholderProductIds.add(productId);
      continue;
    }
    const src = readTagAttribute(tag.attrs, "src");
    const srcset = readTagAttribute(tag.attrs, "srcset");
    const resolved = src?.kind === "literal" ? add(src.value) : null;
    const srcsetUrls = srcset?.kind === "literal" ? parseSrcsetUrls(srcset.value, baseUrl) : [];
    for (const candidate of srcsetUrls) add(candidate);
    if (resolved && !productImages.has(productId)) {
      productImages.set(productId, { src: resolved, srcsetUrls });
    }
  }

  return { urls, productImages, productLinks, placeholderProductIds };
}

async function fetchHomepageMediaInfoAnonymously(fetchImpl, baseUrl, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl}/`, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" },
      signal: controller.signal,
    });
    const contentType = response.headers.get("content-type") ?? "";
    if (response.status !== 200 || !/\btext\/html\b/iu.test(contentType)) {
      await response.body?.cancel?.().catch(() => {});
      return { urls: [], productImages: new Map(), productLinks: new Map(), placeholderProductIds: new Set() };
    }
    const html = await response.text();
    return extractHomepageMediaInfo(html, baseUrl);
  } catch {
    return { urls: [], productImages: new Map(), productLinks: new Map(), placeholderProductIds: new Set() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Extract rendered primary and gallery images from a public product detail page (PDP).
 * Matches `ProductMedia.astro` (`data-commerce-image`) and `ProductGallery.astro`
 * (`data-gallery-picture`), collecting both `src` and valid `srcset` URLs.
 */
function extractPdpMediaInfo(html, baseUrl, productId) {
  let primary = null;
  let placeholderRendered = false;
  const galleryPictures = [];
  const imagesByMediaId = new Map();
  const urls = [];

  const addUrl = (raw) => {
    const resolved = resolveCandidateImageUrl(raw, baseUrl);
    if (resolved && !urls.includes(resolved)) urls.push(resolved);
    return resolved;
  };

  for (const tag of findOpeningTags(html, ["img"])) {
    const commerceAttr = readTagAttribute(tag.attrs, "data-commerce-image");
    const isGalleryPicture = /\bdata-gallery-picture\b/u.test(tag.attrs);
    const placeholderAttr = readTagAttribute(tag.attrs, "data-placeholder");
    const isPlaceholder = /\bdata-demo-placeholder\b/u.test(tag.attrs) || placeholderAttr?.value === "true";
    const srcAttr = readTagAttribute(tag.attrs, "src");
    const srcsetAttr = readTagAttribute(tag.attrs, "srcset");
    const altAttr = readTagAttribute(tag.attrs, "alt");

    const resolvedSrc = srcAttr?.kind === "literal" ? addUrl(srcAttr.value) : null;
    const srcsetUrls = srcsetAttr?.kind === "literal" ? parseSrcsetUrls(srcsetAttr.value, baseUrl) : [];
    const alt = altAttr?.kind === "literal" ? decodeHtmlEntities(altAttr.value).trim() : "";

    if (commerceAttr?.kind === "literal" && commerceAttr.value.trim()) {
      const attrId = commerceAttr.value.trim();
      if (attrId === productId) {
        if (isPlaceholder) {
          placeholderRendered = true;
        } else if (resolvedSrc && !primary) {
          primary = { src: resolvedSrc, srcsetUrls, alt };
        }
      } else if (!isPlaceholder && resolvedSrc && !imagesByMediaId.has(attrId)) {
        imagesByMediaId.set(attrId, { src: resolvedSrc, srcsetUrls, alt });
      }
    }

    if (isGalleryPicture && !isPlaceholder && resolvedSrc) {
      galleryPictures.push({ src: resolvedSrc, srcsetUrls, alt });
    }
  }

  return { primary, placeholderRendered, galleryPictures, imagesByMediaId, urls };
}

/**
 * Fetch a same-origin product detail page anonymously (`redirect: "manual"`, zero auth headers).
 */
async function fetchPdpMediaInfoAnonymously(fetchImpl, pdpUrl, baseUrl, productId, timeoutMs) {
  const safeUrl = resolveSameOriginUrl(pdpUrl, baseUrl);
  if (!safeUrl) {
    return { ok: false, url: pdpUrl, status: 0, error: "refused non-same-origin product page URL" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(safeUrl, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" },
      signal: controller.signal,
    });
    const contentType = response.headers.get("content-type") ?? "";
    if (response.status !== 200 || !/\btext\/html\b/iu.test(contentType)) {
      await response.body?.cancel?.().catch(() => {});
      return { ok: false, url: safeUrl, status: response.status, error: `HTTP ${response.status}` };
    }
    const html = await response.text();
    return {
      ok: true,
      url: safeUrl,
      status: response.status,
      ...extractPdpMediaInfo(html, baseUrl, productId),
    };
  } catch (error) {
    return { ok: false, url: safeUrl, status: 0, error: error.message };
  } finally {
    clearTimeout(timer);
  }
}

function mediaFileUrlFromItem(item, baseUrl) {
  if (!isObject(item)) return { ok: false, error: "malformed media item" };
  if (typeof item.mimeType === "string" && !item.mimeType.startsWith("image/")) {
    return { ok: false, error: `media item has non-image mimeType "${item.mimeType}"` };
  }
  if (item.status !== undefined && item.status !== "ready") {
    return { ok: false, error: `media item has status "${item.status}" (expected "ready")` };
  }
  if (typeof item.url === "string" && item.url.trim()) {
    const resolved = resolveCandidateImageUrl(item.url, baseUrl);
    if (resolved) return { ok: true, url: resolved };
  }
  if (typeof item.storageKey === "string" && item.storageKey.trim()) {
    const key = item.storageKey.trim();
    if (key.length <= STORAGE_KEY_MAX && key !== "." && key !== ".." && SAFE_STORAGE_KEY.test(key)) {
      const resolved = resolveCandidateImageUrl(`/_emdash/api/media/file/${encodeURIComponent(key)}`, baseUrl);
      if (resolved) return { ok: true, url: resolved };
    }
    return { ok: false, error: `media item has unsafe storageKey "${key}"` };
  }
  return { ok: false, error: "media item has neither url nor storageKey" };
}

/**
 * Resolve a projected EmDash media ID via `GET /_emdash/api/media/<id>` with `redirect: "manual"`.
 */
async function resolveMediaIdViaApi(fetchImpl, baseUrl, mediaId, headers, timeoutMs) {
  const url = `${baseUrl}/_emdash/api/media/${encodeURIComponent(mediaId)}`;
  let res;
  try {
    res = await fetchJsonWithTimeout(fetchImpl, url, headers, timeoutMs);
  } catch (error) {
    return { ok: false, redirected: false, status: 0, error: `network error: ${error.message}` };
  }
  if (res.redirected) {
    return {
      ok: false,
      redirected: true,
      status: res.status,
      error: `GET /_emdash/api/media/${mediaId} returned HTTP ${res.status} redirect to ${res.redirectLocation} (redirects refused to prevent credential forwarding)`,
    };
  }
  if (!res.ok) {
    return { ok: false, redirected: false, status: res.status, error: `HTTP ${res.status}` };
  }
  const payload = unwrapEnvelope(res.json);
  const item = isObject(payload?.item) ? payload.item : payload;
  const resolved = mediaFileUrlFromItem(item, baseUrl);
  if (!resolved.ok) {
    return { ok: false, redirected: false, status: res.status, error: resolved.error };
  }
  return { ok: true, redirected: false, status: res.status, url: resolved.url };
}

/**
 * Probe a public image URL anonymously (no auth headers, `redirect: "manual"`).
 * Fails unless HTTP 200 is returned with an `image/*` Content-Type.
 */
async function probeImageAnonymously(fetchImpl, url, baseUrl, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "image/*,*/*;q=0.8" },
      signal: controller.signal,
    });
    await response.body?.cancel?.().catch(() => {});
    const status = response.status;
    const contentType = response.headers.get("content-type") ?? "";
    const isImageContentType = /^image\//iu.test(contentType.trim());

    if (status >= 300 && status < 400) {
      const location = sanitizeRedirectLocation(response.headers.get("location"), baseUrl);
      return {
        url,
        status,
        contentType,
        ok: false,
        error: `media image not served / failed anonymous fetch for "${url}": returned HTTP ${status} (redirect to ${location}) instead of HTTP 200 image/* (ensure public access for /_emdash/api/media/file/*)`,
      };
    }
    if (status !== 200 || !isImageContentType) {
      return {
        url,
        status,
        contentType,
        ok: false,
        error: `media image not served / failed anonymous fetch for "${url}": returned HTTP ${status} with Content-Type "${contentType || "(missing)"}" (expected HTTP 200 image/*)`,
      };
    }
    return { url, status, contentType, ok: true, error: null };
  } catch (error) {
    return {
      url,
      status: 0,
      contentType: "",
      ok: false,
      error: `media image not served / failed anonymous fetch for "${url}": ${error.message}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run live/runtime checks against a deployed or local storefront origin.
 */
export async function verifyLiveMediaMapping(options) {
  const {
    baseUrl: rawBaseUrl,
    pluginId: explicitPluginId = null,
    requireMediaLibrary = false,
    headers = {},
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options ?? {};

  if (typeof rawBaseUrl !== "string" || !rawBaseUrl.trim()) {
    throw new Error("--base <url> is required for live mode");
  }
  let parsedBase;
  try {
    parsedBase = new URL(rawBaseUrl.trim());
  } catch {
    throw new Error(`Invalid --base URL: ${rawBaseUrl}`);
  }
  if (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") {
    throw new Error(`--base URL must use http or https: ${rawBaseUrl}`);
  }
  const baseUrl = parsedBase.href.replace(/\/+$/u, "");

  if (explicitPluginId !== null && !SAFE_PLUGIN_ID.test(explicitPluginId)) {
    throw new Error(`Invalid --plugin-id: ${explicitPluginId}`);
  }

  const candidates = explicitPluginId ? [explicitPluginId] : defaultCandidatePluginIds();
  const attempted = [];
  let resolvedPluginId = null;
  let firstPagePayload = null;
  let redirectBlocker = null;

  const probeCandidate = async (candidateId) => {
    const url = `${baseUrl}/_emdash/api/plugins/${encodeURIComponent(candidateId)}/catalog/public`;
    let res;
    try {
      res = await fetchJsonWithTimeout(fetchImpl, url, headers, timeoutMs);
    } catch (error) {
      attempted.push(`${candidateId} (network error: ${error.message})`);
      return null;
    }
    if (res.redirected) {
      redirectBlocker = `catalog/public for "${candidateId}" returned HTTP ${res.status} redirect to ${res.redirectLocation} (redirects refused to prevent credential forwarding)`;
      attempted.push(`${candidateId} (HTTP ${res.status} redirect refused)`);
      return null;
    }
    const payload = res.ok ? unwrapEnvelope(res.json) : null;
    if (payload && Array.isArray(payload.products)) {
      return payload;
    }
    attempted.push(`${candidateId} (HTTP ${res.status})`);
    return null;
  };

  for (const candidateId of candidates) {
    const payload = await probeCandidate(candidateId);
    if (payload) {
      resolvedPluginId = candidateId;
      firstPagePayload = payload;
      break;
    }
    if (redirectBlocker) break;
  }

  if (!resolvedPluginId && !explicitPluginId && !redirectBlocker) {
    const discovered = await discoverPluginIdsFromAgentsDoc(fetchImpl, baseUrl, timeoutMs);
    for (const candidateId of discovered) {
      if (candidates.includes(candidateId)) continue;
      const payload = await probeCandidate(candidateId);
      if (payload) {
        resolvedPluginId = candidateId;
        firstPagePayload = payload;
        break;
      }
      if (redirectBlocker) break;
    }
  }

  if (!resolvedPluginId || !firstPagePayload) {
    return {
      ok: false,
      mode: "live",
      baseUrl,
      pluginId: explicitPluginId,
      productCount: 0,
      validImageCount: 0,
      anonymousImageChecks: [],
      mediaLibraryChecked: requireMediaLibrary,
      mediaLibraryItemCount: null,
      failures: [
        redirectBlocker ?? `could not read Commerce public catalog endpoint; attempted: ${attempted.join(", ")}`,
      ],
    };
  }

  // Paginate through all pages of catalog/public (with redirect: "manual")
  const failures = [];
  const products = [];
  const seenCursors = new Set();
  let pagePayload = firstPagePayload;
  let pageCount = 0;

  while (pagePayload) {
    pageCount += 1;
    products.push(...pagePayload.products);
    const nextCursor = pagePayload.cursor;
    if (nextCursor === undefined || nextCursor === null || nextCursor === "") break;
    if (typeof nextCursor !== "string" || seenCursors.has(nextCursor)) {
      failures.push(`invalid or repeating catalog cursor on page ${pageCount}`);
      break;
    }
    if (pageCount >= MAX_CATALOG_PAGES) {
      failures.push(`catalog pagination exceeded safety limit of ${MAX_CATALOG_PAGES} pages`);
      break;
    }
    seenCursors.add(nextCursor);
    const nextUrl = `${baseUrl}/_emdash/api/plugins/${encodeURIComponent(resolvedPluginId)}/catalog/public?cursor=${encodeURIComponent(nextCursor)}`;
    let res;
    try {
      res = await fetchJsonWithTimeout(fetchImpl, nextUrl, headers, timeoutMs);
    } catch (error) {
      failures.push(`catalog page ${pageCount + 1} failed: ${error.message}`);
      break;
    }
    if (res.redirected) {
      failures.push(
        `catalog page ${pageCount + 1} returned HTTP ${res.status} redirect to ${res.redirectLocation} (redirects refused to prevent credential forwarding)`,
      );
      break;
    }
    const unwrapped = res.ok ? unwrapEnvelope(res.json) : null;
    if (!unwrapped || !Array.isArray(unwrapped.products)) {
      failures.push(`catalog page ${pageCount + 1} returned HTTP ${res.status} with invalid payload`);
      break;
    }
    pagePayload = unwrapped;
  }

  // Validate every published product's primary image and gallery against readCommerceImage contract
  let validImageCount = 0;
  const catalogImageUrls = [];
  const unresolvedMediaRefs = [];
  const productPageCandidates = new Map();

  const addUniqueUrl = (list, rawUrl) => {
    const resolved = resolveCandidateImageUrl(rawUrl, baseUrl);
    if (resolved && !list.includes(resolved)) list.push(resolved);
    return resolved;
  };

  const recordPageCandidate = (productId, rawCandidate) => {
    const safeUrl = resolveSameOriginUrl(rawCandidate, baseUrl);
    if (!safeUrl) return;
    const list = productPageCandidates.get(productId) ?? [];
    if (!list.includes(safeUrl)) list.push(safeUrl);
    productPageCandidates.set(productId, list);
  };

  for (const product of products) {
    const id = isObject(product) && typeof product.id === "string" && product.id ? product.id : "(unknown)";
    const productName = isObject(product) && typeof product.name === "string" ? product.name : "";
    const detail = isObject(product)
      ? [product.name, product.sku].filter((v) => typeof v === "string" && v.trim()).join(" / ")
      : "";
    const label = detail ? `published Commerce product "${id}" (${detail})` : `published Commerce product "${id}"`;

    if (!isObject(product)) {
      failures.push(`catalog entry "${id}" is not an object`);
      continue;
    }

    if (typeof product.pagePath === "string") recordPageCandidate(id, product.pagePath);
    if (typeof product.url === "string") recordPageCandidate(id, product.url);
    if (typeof product.page === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(product.page)) {
      recordPageCandidate(id, `/products/${product.page}`);
    }

    const primary = validateProjectedCommerceImage(product.image, productName, label);
    let primaryId = null;
    if (!primary.ok) {
      failures.push(primary.error);
    } else {
      validImageCount += 1;
      primaryId = primary.id;
      const directUrl = primary.src ? addUniqueUrl(catalogImageUrls, primary.src) : null;
      if (!directUrl) {
        unresolvedMediaRefs.push({
          productId: id,
          label,
          mediaId: primary.id,
          isPrimary: true,
          duplicateOfPrimary: false,
          extraGalleryIndex: -1,
          resolved: false,
        });
      }
    }

    if (product.gallery !== undefined) {
      if (!Array.isArray(product.gallery)) {
        failures.push(`${label} has malformed non-array gallery payload`);
      } else {
        // Mirror ProductGallery.astro deduplication: distinct gallery items beyond the primary
        // render in order as `<img data-gallery-picture>`.
        const seenExtraIds = new Map();
        let nextExtraIndex = 0;
        for (let i = 0; i < product.gallery.length; i += 1) {
          const galleryLabel = `${label} gallery[${i}]`;
          const galleryItem = validateProjectedCommerceImage(product.gallery[i], productName, galleryLabel);
          if (!galleryItem.ok) {
            failures.push(galleryItem.error);
          } else {
            const duplicateOfPrimary = primaryId !== null && galleryItem.id === primaryId;
            let extraGalleryIndex = -1;
            if (!duplicateOfPrimary) {
              if (seenExtraIds.has(galleryItem.id)) {
                extraGalleryIndex = seenExtraIds.get(galleryItem.id);
              } else {
                extraGalleryIndex = nextExtraIndex;
                seenExtraIds.set(galleryItem.id, extraGalleryIndex);
                nextExtraIndex += 1;
              }
            }
            const directUrl = galleryItem.src ? addUniqueUrl(catalogImageUrls, galleryItem.src) : null;
            if (!directUrl) {
              unresolvedMediaRefs.push({
                productId: id,
                label: galleryLabel,
                mediaId: galleryItem.id,
                isPrimary: false,
                duplicateOfPrimary,
                extraGalleryIndex,
                resolved: false,
              });
            }
          }
        }
      }
    }
  }

  let mediaLibraryItemCount = null;
  const mediaListItemsById = new Map();
  let mediaFallbackUrl = null;
  if (requireMediaLibrary) {
    const mediaUrl = `${baseUrl}/_emdash/api/media?limit=1`;
    try {
      const res = await fetchJsonWithTimeout(fetchImpl, mediaUrl, headers, timeoutMs);
      if (res.redirected) {
        failures.push(
          `EmDash Media Library check failed: GET /_emdash/api/media?limit=1 returned HTTP ${res.status} redirect to ${res.redirectLocation} (redirects refused to prevent credential forwarding)`,
        );
      } else if (!res.ok) {
        const hint = res.status === 401 || res.status === 403
          ? " (supply auth credentials via --header or EMDASH_AUTH_COOKIE / EMDASH_AUTH_TOKEN)"
          : "";
        failures.push(`EmDash Media Library check failed: GET /_emdash/api/media?limit=1 returned HTTP ${res.status}${hint}`);
      } else {
        const payload = unwrapEnvelope(res.json);
        const items = Array.isArray(payload?.items) ? payload.items : null;
        if (items === null) {
          failures.push("EmDash Media Library check failed: unexpected response shape from /_emdash/api/media?limit=1");
        } else {
          mediaLibraryItemCount = items.length;
          if (products.length > 0 && items.length === 0) {
            failures.push(
              `EmDash Media Library is empty (0 items) while ${products.length} published Commerce product(s) exist`,
            );
          }
          for (const item of items) {
            if (!isObject(item)) continue;
            const resolved = mediaFileUrlFromItem(item, baseUrl);
            if (resolved.ok) {
              if (!mediaFallbackUrl) mediaFallbackUrl = resolved.url;
              if (typeof item.id === "string" && item.id.trim()) {
                mediaListItemsById.set(item.id.trim(), resolved.url);
              }
            }
          }
        }
      }
    } catch (error) {
      failures.push(`EmDash Media Library check failed: ${error.message}`);
    }
  }

  // Fetch homepage HTML anonymously to discover hero/rendered product URLs and PDP links.
  const homepageInfo = await fetchHomepageMediaInfoAnonymously(fetchImpl, baseUrl, timeoutMs);
  for (const [productId, href] of homepageInfo.productLinks) {
    // Homepage canonical link takes precedence over guessed slug paths.
    const existing = productPageCandidates.get(productId) ?? [];
    productPageCandidates.set(productId, [href, ...existing.filter((u) => u !== href)]);
  }
  for (const placeholderProductId of homepageInfo.placeholderProductIds) {
    failures.push(
      `rendered homepage <img data-commerce-image="${placeholderProductId}"> is a placeholder fallback instead of Commerce/Media Library imagery`,
    );
  }

  // Resolve projected media IDs first from media list or homepage primary images.
  const uniqueMissingIds = [];
  for (const ref of unresolvedMediaRefs) {
    if (mediaListItemsById.has(ref.mediaId)) {
      addUniqueUrl(catalogImageUrls, mediaListItemsById.get(ref.mediaId));
      ref.resolved = true;
      continue;
    }
    if ((ref.isPrimary || ref.duplicateOfPrimary) && homepageInfo.productImages.has(ref.productId)) {
      const rendered = homepageInfo.productImages.get(ref.productId);
      addUniqueUrl(catalogImageUrls, rendered.src);
      for (const srcsetUrl of rendered.srcsetUrls) addUniqueUrl(catalogImageUrls, srcsetUrl);
      ref.resolved = true;
      continue;
    }
    if (!uniqueMissingIds.includes(ref.mediaId)) {
      uniqueMissingIds.push(ref.mediaId);
    }
  }

  // Attempt EmDash media metadata lookup (`/_emdash/api/media/<id>`) for remaining IDs.
  const resolvedMediaById = new Map();
  if (uniqueMissingIds.length > 0) {
    const lookups = await mapWithConcurrency(uniqueMissingIds, PROBE_CONCURRENCY, async (mediaId) => {
      const lookup = await resolveMediaIdViaApi(fetchImpl, baseUrl, mediaId, headers, timeoutMs);
      return [mediaId, lookup];
    });
    for (const [mediaId, lookup] of lookups) {
      resolvedMediaById.set(mediaId, lookup);
      if (lookup.ok && lookup.url) {
        addUniqueUrl(catalogImageUrls, lookup.url);
      }
    }
  }

  for (const ref of unresolvedMediaRefs) {
    if (ref.resolved) continue;
    const lookup = resolvedMediaById.get(ref.mediaId);
    if (lookup?.ok && lookup.url) {
      ref.resolved = true;
    }
  }

  // Anonymous PDP rendered-gallery fallback: when `/_emdash/api/media/<id>` requires auth
  // (HTTP 401/403), fetch each affected product's same-origin detail page anonymously and
  // resolve rendered primary + gallery images (`data-commerce-image` & `data-gallery-picture`).
  const productsNeedingPdp = [];
  for (const ref of unresolvedMediaRefs) {
    if (ref.resolved) continue;
    const lookup = resolvedMediaById.get(ref.mediaId);
    if (lookup?.redirected) continue;
    if (lookup && (lookup.status === 401 || lookup.status === 403)) {
      if (!productsNeedingPdp.includes(ref.productId)) {
        productsNeedingPdp.push(ref.productId);
      }
    }
  }

  const pdpByProductId = new Map();
  if (productsNeedingPdp.length > 0) {
    const pdpResults = await mapWithConcurrency(productsNeedingPdp, PROBE_CONCURRENCY, async (productId) => {
      const candidatesForProduct = productPageCandidates.get(productId) ?? [];
      if (candidatesForProduct.length === 0) {
        return [productId, { ok: false, noCandidate: true, url: null, status: 0, error: "no product page URL" }];
      }
      let lastFailure = null;
      for (const candidateUrl of candidatesForProduct) {
        const pdp = await fetchPdpMediaInfoAnonymously(fetchImpl, candidateUrl, baseUrl, productId, timeoutMs);
        if (pdp.ok) return [productId, pdp];
        lastFailure = pdp;
      }
      return [productId, lastFailure];
    });
    for (const [productId, pdp] of pdpResults) {
      pdpByProductId.set(productId, pdp);
      if (pdp?.ok && pdp.placeholderRendered) {
        failures.push(
          `rendered product page "${pdp.url}" <img data-commerce-image="${productId}"> is a placeholder fallback instead of Commerce/Media Library imagery`,
        );
      }
    }
  }

  for (const ref of unresolvedMediaRefs) {
    if (ref.resolved) continue;
    const lookup = resolvedMediaById.get(ref.mediaId);
    if (lookup?.redirected) {
      failures.push(lookup.error);
      continue;
    }

    const isMetadataAuthRequired = lookup && (lookup.status === 401 || lookup.status === 403);
    if (isMetadataAuthRequired) {
      const pdp = pdpByProductId.get(ref.productId);
      if (pdp?.ok) {
        let matched = null;
        if (ref.isPrimary || ref.duplicateOfPrimary) {
          matched = pdp.primary;
        } else {
          matched = pdp.imagesByMediaId.get(ref.mediaId) ?? pdp.galleryPictures[ref.extraGalleryIndex] ?? null;
        }
        if (matched?.src) {
          addUniqueUrl(catalogImageUrls, matched.src);
          for (const srcsetUrl of matched.srcsetUrls ?? []) addUniqueUrl(catalogImageUrls, srcsetUrl);
          ref.resolved = true;
          continue;
        }
      }

      const subject = ref.isPrimary ? "media metadata" : "gallery metadata";
      let pdpNote;
      if (!pdp || pdp.noCandidate) {
        pdpNote = "no same-origin product detail page URL was available for rendered fallback";
      } else if (!pdp.ok) {
        pdpNote = `anonymous fetch of product detail page "${pdp.url}" returned ${pdp.error}`;
      } else if (ref.isPrimary || ref.duplicateOfPrimary) {
        pdpNote = `product detail page "${pdp.url}" did not render a non-placeholder primary image`;
      } else {
        pdpNote = `product detail page "${pdp.url}" rendered ${pdp.galleryPictures.length} gallery image(s) (missing slot ${ref.extraGalleryIndex} for media id "${ref.mediaId}")`;
      }
      failures.push(
        `${subject} requires authorization (GET /_emdash/api/media/${ref.mediaId} returned HTTP ${lookup.status}) and ${pdpNote} for ${ref.label}`,
      );
      continue;
    }

    failures.push(
      `could not resolve servable URL for ${ref.label} media id "${ref.mediaId}" (/_emdash/api/media/${ref.mediaId}: ${lookup?.error ?? "unavailable"})`,
    );
  }

  // Probe EVERY unique discovered image URL anonymously (no truncation cap, bounded concurrency).
  const urlsToProbe = [];
  for (const url of [...catalogImageUrls, ...homepageInfo.urls]) {
    if (!urlsToProbe.includes(url)) urlsToProbe.push(url);
  }
  if (mediaFallbackUrl && !urlsToProbe.includes(mediaFallbackUrl)) {
    urlsToProbe.push(mediaFallbackUrl);
  }

  const probeResults = await mapWithConcurrency(urlsToProbe, PROBE_CONCURRENCY, (imageUrl) =>
    probeImageAnonymously(fetchImpl, imageUrl, baseUrl, timeoutMs));

  const anonymousImageChecks = probeResults.map((check) => {
    if (!check.ok && check.error) failures.push(check.error);
    return {
      url: check.url,
      status: check.status,
      contentType: check.contentType,
      ok: check.ok,
    };
  });

  if (products.length > 0 && anonymousImageChecks.length === 0) {
    failures.push(
      `no public image URLs could be resolved or probed anonymously while ${products.length} published Commerce product(s) exist`,
    );
  }

  return {
    ok: failures.length === 0,
    mode: "live",
    baseUrl,
    pluginId: resolvedPluginId,
    productCount: products.length,
    validImageCount,
    anonymousImageChecks,
    mediaLibraryChecked: requireMediaLibrary,
    mediaLibraryItemCount,
    failures,
  };
}

/** Build live-mode request headers from environment variables and explicit CLI `--header` flags. */
export function buildAuthHeaders(env = process.env, extraHeaders = []) {
  const headers = {};
  if (typeof env.EMDASH_AUTH_COOKIE === "string" && env.EMDASH_AUTH_COOKIE.trim()) {
    headers.cookie = env.EMDASH_AUTH_COOKIE.trim();
  }
  if (typeof env.EMDASH_AUTH_TOKEN === "string" && env.EMDASH_AUTH_TOKEN.trim()) {
    headers.authorization = /^bearer\s+/iu.test(env.EMDASH_AUTH_TOKEN.trim())
      ? env.EMDASH_AUTH_TOKEN.trim()
      : `Bearer ${env.EMDASH_AUTH_TOKEN.trim()}`;
  }
  if (typeof env.CF_ACCESS_CLIENT_ID === "string" && env.CF_ACCESS_CLIENT_ID.trim()) {
    headers["cf-access-client-id"] = env.CF_ACCESS_CLIENT_ID.trim();
  }
  if (typeof env.CF_ACCESS_CLIENT_SECRET === "string" && env.CF_ACCESS_CLIENT_SECRET.trim()) {
    headers["cf-access-client-secret"] = env.CF_ACCESS_CLIENT_SECRET.trim();
  }
  for (const raw of extraHeaders) {
    const colon = raw.indexOf(":");
    if (colon <= 0) {
      throw new Error('Invalid --header format (expected "Name: Value")');
    }
    const name = raw.slice(0, colon).trim().toLowerCase();
    const value = raw.slice(colon + 1).trim();
    if (!name || !value) {
      throw new Error('Invalid --header format (expected non-empty "Name: Value")');
    }
    headers[name] = value;
  }
  return headers;
}

export function parseCliArgs(argv) {
  const args = {
    base: null,
    pluginId: null,
    requireMediaLibrary: false,
    headers: [],
    format: "text",
    rootDir: DEFAULT_ROOT,
    seedPath: undefined,
    demoSeedPath: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const nextValue = (flag) => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      return value;
    };

    if (token === "--help" || token === "-h") {
      args.help = true;
    } else if (token === "--base") {
      args.base = nextValue("--base");
    } else if (token.startsWith("--base=")) {
      args.base = token.slice("--base=".length);
    } else if (token === "--plugin-id") {
      args.pluginId = nextValue("--plugin-id");
    } else if (token.startsWith("--plugin-id=")) {
      args.pluginId = token.slice("--plugin-id=".length);
    } else if (token === "--require-media-library") {
      args.requireMediaLibrary = true;
    } else if (token === "--header" || token === "--auth-header") {
      args.headers.push(nextValue(token));
    } else if (token.startsWith("--header=")) {
      args.headers.push(token.slice("--header=".length));
    } else if (token.startsWith("--auth-header=")) {
      args.headers.push(token.slice("--auth-header=".length));
    } else if (token === "--format") {
      args.format = nextValue("--format");
    } else if (token.startsWith("--format=")) {
      args.format = token.slice("--format=".length);
    } else if (token === "--root") {
      args.rootDir = nextValue("--root");
    } else if (token.startsWith("--root=")) {
      args.rootDir = token.slice("--root=".length);
    } else if (token === "--seed") {
      args.seedPath = nextValue("--seed");
    } else if (token.startsWith("--seed=")) {
      args.seedPath = token.slice("--seed=".length);
    } else if (token === "--demo-seed") {
      args.demoSeedPath = nextValue("--demo-seed");
    } else if (token.startsWith("--demo-seed=")) {
      args.demoSeedPath = token.slice("--demo-seed=".length);
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  if (args.format !== "text" && args.format !== "json") {
    throw new Error(`Unknown --format=${args.format}; expected text or json`);
  }
  return args;
}

const USAGE = `Usage:
  node scripts/verify-media-mapping.mjs [--root <dir>] [--seed <path>] [--demo-seed <path>] [--format=text|json]
  node scripts/verify-media-mapping.mjs --base <url> [--plugin-id <id>] [--require-media-library] [--header "Name: Value"] [--format=text|json]

Auth env vars (live mode, never logged):
  EMDASH_AUTH_COOKIE, EMDASH_AUTH_TOKEN, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET`;

async function main() {
  let args;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`media mapping guard: ${error.message}`);
    console.error(USAGE);
    process.exit(2);
  }

  if (args.help) {
    console.log(USAGE);
    process.exit(0);
  }

  let result;
  try {
    if (args.base) {
      const headers = buildAuthHeaders(process.env, args.headers);
      result = await verifyLiveMediaMapping({
        baseUrl: args.base,
        pluginId: args.pluginId,
        requireMediaLibrary: args.requireMediaLibrary,
        headers,
      });
    } else {
      result = await verifyStaticMediaMapping({
        rootDir: args.rootDir,
        seedPath: args.seedPath,
        demoSeedPath: args.demoSeedPath,
      });
    }
  } catch (error) {
    console.error(`media mapping guard: ${error.message}`);
    process.exit(2);
  }

  if (args.format === "json") {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    if (result.mode === "static") {
      console.log(
        `media mapping guard: ok (seed=${result.seedProductCount}, demo=${result.demoProductCount}, src=${result.scannedFileCount} files)`,
      );
    } else {
      const mediaNote = result.mediaLibraryChecked ? `, media=${result.mediaLibraryItemCount}` : "";
      const anonNote = result.anonymousImageChecks.length > 0
        ? `, anonImages=${result.anonymousImageChecks.length}`
        : "";
      console.log(
        `media mapping guard: ok (origin=${result.baseUrl}, plugin=${result.pluginId}, products=${result.productCount}, validImages=${result.validImageCount}${anonNote}${mediaNote})`,
      );
    }
  } else {
    for (const failure of result.failures) {
      console.error(`media mapping guard: ${failure}`);
    }
  }

  if (!result.ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
