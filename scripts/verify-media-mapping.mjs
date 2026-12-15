#!/usr/bin/env node

/**
 * Media Library & Commerce Media Mapping guard for EmDash + DinkusKit storefronts.
 *
 * Static mode (default in CI / `pnpm verify:media-mapping`):
 *   1. Verifies every seeded product in `seed/seed.json` and `scripts/demo-seed-policy.ts`
 *      has an explicit media asset or seed-upload mapping that resolves on disk or in `seed.media`.
 *   2. Scans `src/` to catch unguarded static `/images/...` references that bypass EmDash
 *      Media Library / Commerce `image` fields, while permitting explicit fallback-only usage
 *      wired behind Commerce/CMS media resolution.
 *
 * Live/Runtime mode (`--base <url>`):
 *   1. Queries `<base>/_emdash/api/plugins/<pluginId>/catalog/public` (explicit `--plugin-id`
 *      or auto-discovered) and fails non-zero if any published Commerce product has
 *      `image === null`, a malformed image, or `image.placeholder === true`.
 *   2. Fetches returned product `image.src` / `image.url` values and homepage
 *      `/_emdash/api/media/file/...` URLs anonymously (no auth headers, `redirect: "manual"`)
 *      and fails non-zero if any returns non-200 (e.g., 302 redirect to an access login page)
 *      or a non-`image/*` Content-Type.
 *   3. With `--require-media-library`, queries `<base>/_emdash/api/media?limit=1` (using
 *      supplied auth headers/env) and fails non-zero if `items.length === 0` while published
 *      products exist, or if the media endpoint fails/refuses auth.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { commerceProfile } from "../src/features/commerce-profile/profiles.mjs";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");
const ASSET_EXTENSIONS = [".svg", ".png", ".jpg", ".jpeg", ".webp", ".avif"];
const SOURCE_EXTENSIONS = new Set([".astro", ".ts", ".tsx", ".js", ".jsx", ".mjs"]);
const SEED_MEDIA_FIELDS = ["image", "featured_image", "featuredImage", "media", "mediaId", "mediaAsset", "gallery"];
const SAFE_SEGMENT = /^[a-z0-9-]+$/u;
const SAFE_PLUGIN_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_CATALOG_PAGES = 100;
const MAX_ANONYMOUS_PROBES_PER_SOURCE = 3;
const DEFAULT_TIMEOUT_MS = 15_000;
let dynamicImportSeq = 0;

const COMMERCE_CMS_MEDIA_SIGNAL =
  /\b(?:resolveCommerceImage|ProductMedia|ProductGallery|handleMediaGet|getPublicMediaUrl|mediaUrl|commerceImage|product\.image|commerce\.image|linkedProduct\.image|\$media)\b/u;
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

function findAssetWithExtension(baseDir, relStem) {
  for (const ext of ASSET_EXTENSIONS) {
    const candidate = resolveWithin(baseDir, `${relStem}${ext}`);
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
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

  // Strip <!-- ... --> and {/* ... */} and CSS /* ... */ inside <style> blocks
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
    return null;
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
        rootDir,
        publicDir,
        seedMediaIds,
        hasSeedMediaManifest,
        productLabel,
      });
      if (err) failures.push(err);
      continue;
    }

    if (typeof data.visual_label === "string" && data.visual_label.trim()) {
      const stem = data.visual_label.trim().toLowerCase();
      if (!SAFE_SEGMENT.test(stem) || !findAssetWithExtension(publicDir, `merch/${stem}`)) {
        failures.push(
          `seed product "${productLabel}" visual_label "${data.visual_label}" has no matching asset under public/merch/${stem}.*`,
        );
      }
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
    if (!SAFE_SEGMENT.test(stem) || !findAssetWithExtension(publicDir, `images/products/${stem}`)) {
      failures.push(`demo seed product "${sku}" is missing media asset "public/images/products/${stem}.svg"`);
    }
  }

  return { productCount: demoProducts.length, failures };
}

/**
 * Determine whether a `/images/...` literal at `index` in comment-stripped source is
 * strictly scoped to a legitimate fallback/placeholder helper or fallback expression.
 */
function classifyStaticImageReference(source, index, fileHasMediaWiring) {
  const lineStart = source.lastIndexOf("\n", index) + 1;
  const lineEndIdx = source.indexOf("\n", index);
  const lineEnd = lineEndIdx === -1 ? source.length : lineEndIdx;
  const beforeOnLine = source.slice(lineStart, index);
  const windowBefore = source.slice(Math.max(0, index - 320), index);

  // Explicit `fallbackSrc` prop/assignment/property when the file wires Commerce/CMS media
  if (/\bfallbackSrc\s*[:=]\s*\{?\s*$/u.test(beforeOnLine) && fileHasMediaWiring) {
    return { allowed: true, exportedHelper: null };
  }

  // Fallback side of `??`, `||`, or ternary `:` after Commerce/CMS media expression
  if (/(?:\?\?|\|\||:)\s*$/u.test(beforeOnLine) && (COMMERCE_CMS_MEDIA_SIGNAL.test(windowBefore) || fileHasMediaWiring)) {
    return { allowed: true, exportedHelper: null };
  }

  // Inside an exported fallback/placeholder helper function (e.g. demoPlaceholderImage)
  const exportedFnMatches = [...source.slice(0, index).matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/gu)];
  const lastExportedFn = exportedFnMatches.at(-1);
  if (lastExportedFn && FALLBACK_NAME_SIGNAL.test(lastExportedFn[1])) {
    // Verify we are still inside that function body by brace balance from its opening `{`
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

  // Fallback-named local variable/property in a file that wires Commerce/CMS media
  if (/\b[A-Za-z_$][A-Za-z0-9_$]*(?:fallback|placeholder)[A-Za-z0-9_$]*\s*[:=]\s*$/iu.test(beforeOnLine) && fileHasMediaWiring) {
    return { allowed: true, exportedHelper: null };
  }

  // Check if entire line has a fallbackSrc attribute right before the literal
  const line = source.slice(lineStart, lineEnd);
  if (/\bfallbackSrc\s*=/u.test(line) && fileHasMediaWiring && /\bfallbackSrc\s*=\s*(?:["'`]|\{[^}]*$)/u.test(beforeOnLine)) {
    return { allowed: true, exportedHelper: null };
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

function scanStorefrontSources({ rootDir, srcDir }) {
  const files = listSourceFiles(srcDir);
  const failures = [];
  const exportedPlaceholderHelpers = new Set();
  const strippedByFile = new Map();

  for (const filePath of files) {
    const raw = readFileSync(filePath, "utf8");
    const stripped = stripComments(raw, filePath);
    const relPath = relative(rootDir, filePath) || filePath;
    strippedByFile.set(relPath, stripped);

    const fileHasMediaWiring = COMMERCE_CMS_MEDIA_SIGNAL.test(stripped);

    // 1. Ensure <ProductMedia> and <ProductGallery> never pass fallbackSrc while omitting or nulling `image`.
    for (const tag of findOpeningTags(stripped, ["ProductMedia", "ProductGallery"])) {
      const fallbackAttr = readTagAttribute(tag.attrs, "fallbackSrc");
      if (!fallbackAttr) continue;
      const imageAttr = readTagAttribute(tag.attrs, "image");
      if (
        !imageAttr ||
        (imageAttr.kind === "literal" && !imageAttr.value.trim()) ||
        (imageAttr.kind === "expression" && /^(?:null|undefined|false|""|''|``)$/u.test(imageAttr.value))
      ) {
        failures.push(`${relPath}:${tag.line}: <${tag.tagName}> passes fallbackSrc without a Commerce/CMS image prop`);
      }
    }

    // 2. Flag unguarded static `/images/...` inside <img> / <source> tags.
    const checkedRanges = [];
    for (const tag of findOpeningTags(stripped, ["img", "source"])) {
      checkedRanges.push([tag.start, tag.end]);
      for (const attrName of ["src", "srcset"]) {
        const attr = readTagAttribute(tag.attrs, attrName);
        if (!attr || !/\/images\//u.test(attr.value)) continue;

        if (attr.kind === "literal") {
          const isMarkedFallback = /\bdata-(?:placeholder\s*=\s*["']true["']|fallback\b)/u.test(tag.attrs);
          if (!(isMarkedFallback && fileHasMediaWiring)) {
            failures.push(
              `${relPath}:${tag.line}: unguarded static /images/ ${attrName} in <${tag.tagName}> bypasses EmDash Media Library / Commerce image fields`,
            );
          }
        } else {
          const isFallbackExpr =
            /(?:\?\?|\|\||\?[^:]*:)\s*(?:["'`][^"'`]*\/images\/|[^)]*\/images\/)/u.test(attr.value) &&
            (COMMERCE_CMS_MEDIA_SIGNAL.test(attr.value) || fileHasMediaWiring);
          if (!isFallbackExpr) {
            failures.push(
              `${relPath}:${tag.line}: unguarded /images/ expression in <${tag.tagName} ${attrName}={...}> bypasses EmDash Media Library / Commerce image fields`,
            );
          }
        }
      }
    }

    // 3. Scan remaining string/template literals containing `/images/` outside <img>/<source> tags.
    for (const literal of findStringLiterals(stripped)) {
      if (!/\/images\//u.test(literal.value)) continue;
      const idx = literal.start;
      if (checkedRanges.some(([start, end]) => idx >= start && idx < end)) continue;
      const classification = classifyStaticImageReference(stripped, idx, fileHasMediaWiring);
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
  const seedPath = resolve(rootDir, options.seedPath ?? "seed/seed.json");
  const demoSeedPath = resolve(rootDir, options.demoSeedPath ?? "scripts/demo-seed-policy.ts");
  const publicDir = resolve(rootDir, options.publicDir ?? "public");
  const srcDir = resolve(rootDir, options.srcDir ?? "src");
  const requireDemoSeed = Boolean(options.demoSeedPath);

  const seedResult = validateSeedFile({ rootDir, seedPath, publicDir });
  const demoResult = await validateDemoSeedPolicy({ rootDir, demoSeedPath, publicDir, requireDemoSeed });
  const srcResult = scanStorefrontSources({ rootDir, srcDir });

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

async function fetchJsonWithTimeout(fetchImpl, url, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, ok: response.ok, json, text };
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

async function discoverPluginIdsFromAgentsDoc(fetchImpl, baseUrl, headers, timeoutMs) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${baseUrl}/agents.md`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      if (!response.ok) return [];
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

function sanitizeRedirectLocation(location, baseUrl) {
  if (!location) return "(missing Location header)";
  try {
    const resolved = new URL(location, baseUrl);
    return `${resolved.origin}${resolved.pathname}`;
  } catch {
    return location.split(/[?#]/u, 1)[0] || "(unparseable redirect)";
  }
}

function resolveCandidateImageUrl(rawUrl, baseUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return null;
  try {
    const resolved = new URL(trimmed, `${baseUrl}/`);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    return resolved.href;
  } catch {
    return null;
  }
}

/**
 * Extract `/_emdash/api/media/file/...` URLs (including inside `/_image?href=...`)
 * and rendered `<img data-commerce-image ... src="...">` URLs from homepage HTML.
 */
function extractHomepageMediaUrls(html, baseUrl) {
  const urls = [];
  const add = (raw) => {
    const resolved = resolveCandidateImageUrl(raw, baseUrl);
    if (resolved && !urls.includes(resolved)) urls.push(resolved);
  };

  for (const match of html.matchAll(/(?:https?:\/\/[^"'\s)<>]+)?\/_emdash\/api\/media\/file\/[^"'\s)<>?#]+/gu)) {
    add(match[0]);
  }
  for (const match of html.matchAll(/\/_image\?[^"'\s)<>]*\bhref=([^&"'\s)<>]+)/gu)) {
    try {
      const decoded = decodeURIComponent(match[1]);
      if (decoded.includes("/_emdash/api/media/file/")) add(decoded);
    } catch {
      // Ignore malformed percent-encoding
    }
  }
  for (const tag of findOpeningTags(html, ["img"])) {
    if (!/\bdata-commerce-image\b/u.test(tag.attrs)) continue;
    const src = readTagAttribute(tag.attrs, "src");
    if (src?.kind === "literal") add(src.value);
  }
  return urls;
}

async function fetchHomepageMediaUrlsAnonymously(fetchImpl, baseUrl, timeoutMs) {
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
      return [];
    }
    const html = await response.text();
    return extractHomepageMediaUrls(html, baseUrl);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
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
    // Cancel unread response body so keep-alive sockets close cleanly.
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
        error: `anonymous image fetch failed for "${url}": returned HTTP ${status} (redirect to ${location}) instead of HTTP 200 image/* (ensure public access for /_emdash/api/media/file/*)`,
      };
    }
    if (status !== 200 || !isImageContentType) {
      return {
        url,
        status,
        contentType,
        ok: false,
        error: `anonymous image fetch failed for "${url}": returned HTTP ${status} with Content-Type "${contentType || "(missing)"}" (expected HTTP 200 image/*)`,
      };
    }
    return { url, status, contentType, ok: true, error: null };
  } catch (error) {
    return {
      url,
      status: 0,
      contentType: "",
      ok: false,
      error: `anonymous image fetch failed for "${url}": ${error.message}`,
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

  const probeCandidate = async (candidateId) => {
    const url = `${baseUrl}/_emdash/api/plugins/${encodeURIComponent(candidateId)}/catalog/public`;
    let res;
    try {
      res = await fetchJsonWithTimeout(fetchImpl, url, headers, timeoutMs);
    } catch (error) {
      attempted.push(`${candidateId} (network error: ${error.message})`);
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
  }

  if (!resolvedPluginId && !explicitPluginId) {
    const discovered = await discoverPluginIdsFromAgentsDoc(fetchImpl, baseUrl, headers, timeoutMs);
    for (const candidateId of discovered) {
      if (candidates.includes(candidateId)) continue;
      const payload = await probeCandidate(candidateId);
      if (payload) {
        resolvedPluginId = candidateId;
        firstPagePayload = payload;
        break;
      }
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
      failures: [`could not read Commerce public catalog endpoint; attempted: ${attempted.join(", ")}`],
    };
  }

  // Paginate through all pages of catalog/public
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
    const unwrapped = res.ok ? unwrapEnvelope(res.json) : null;
    if (!unwrapped || !Array.isArray(unwrapped.products)) {
      failures.push(`catalog page ${pageCount + 1} returned HTTP ${res.status} with invalid payload`);
      break;
    }
    pagePayload = unwrapped;
  }

  let validImageCount = 0;
  const catalogImageUrls = [];
  for (const product of products) {
    const id = isObject(product) && typeof product.id === "string" && product.id ? product.id : "(unknown)";
    const detail = isObject(product)
      ? [product.name, product.sku].filter((v) => typeof v === "string" && v.trim()).join(" / ")
      : "";
    const label = detail ? `"${id}" (${detail})` : `"${id}"`;

    if (!isObject(product)) {
      failures.push(`catalog entry ${label} is not an object`);
      continue;
    }
    if (product.image === null || product.image === undefined) {
      failures.push(`published Commerce product ${label} has image === null`);
    } else if (!isObject(product.image)) {
      failures.push(`published Commerce product ${label} has malformed image payload`);
    } else if (product.image.placeholder === true) {
      failures.push(`published Commerce product ${label} has image.placeholder === true`);
    } else if (typeof product.image.id !== "string" || !product.image.id.trim()) {
      failures.push(`published Commerce product ${label} has image without a media id`);
    } else {
      validImageCount += 1;
      const candidateSrc = resolveCandidateImageUrl(product.image.src ?? product.image.url, baseUrl);
      if (candidateSrc && !catalogImageUrls.includes(candidateSrc)) {
        catalogImageUrls.push(candidateSrc);
      }
    }

    if (Array.isArray(product.gallery)) {
      for (let i = 0; i < product.gallery.length; i += 1) {
        const item = product.gallery[i];
        if (isObject(item) && item.placeholder === true) {
          failures.push(`published Commerce product ${label} gallery[${i}] has placeholder === true`);
        }
      }
    }
  }

  let mediaLibraryItemCount = null;
  let mediaFallbackUrl = null;
  if (requireMediaLibrary) {
    const mediaUrl = `${baseUrl}/_emdash/api/media?limit=1`;
    try {
      const res = await fetchJsonWithTimeout(fetchImpl, mediaUrl, headers, timeoutMs);
      if (!res.ok) {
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
          const firstItem = items[0];
          if (isObject(firstItem)) {
            if (typeof firstItem.url === "string" && firstItem.url.trim()) {
              mediaFallbackUrl = resolveCandidateImageUrl(firstItem.url, baseUrl);
            } else if (typeof firstItem.storageKey === "string" && firstItem.storageKey.trim()) {
              mediaFallbackUrl = resolveCandidateImageUrl(
                `/_emdash/api/media/file/${encodeURIComponent(firstItem.storageKey.trim())}`,
                baseUrl,
              );
            }
          }
        }
      }
    } catch (error) {
      failures.push(`EmDash Media Library check failed: ${error.message}`);
    }
  }

  // Anonymous public image reachability check (catches auth/Access redirects and non-image responses).
  const homepageImageUrls = await fetchHomepageMediaUrlsAnonymously(fetchImpl, baseUrl, timeoutMs);
  const urlsToProbe = [];
  const addBounded = (list, limit) => {
    let added = 0;
    for (const url of list) {
      if (added >= limit) break;
      if (!urlsToProbe.includes(url)) {
        urlsToProbe.push(url);
        added += 1;
      }
    }
  };
  addBounded(catalogImageUrls, MAX_ANONYMOUS_PROBES_PER_SOURCE);
  addBounded(homepageImageUrls, MAX_ANONYMOUS_PROBES_PER_SOURCE);
  if (urlsToProbe.length === 0 && mediaFallbackUrl) {
    urlsToProbe.push(mediaFallbackUrl);
  }

  const anonymousImageChecks = [];
  for (const imageUrl of urlsToProbe) {
    const check = await probeImageAnonymously(fetchImpl, imageUrl, baseUrl, timeoutMs);
    anonymousImageChecks.push({
      url: check.url,
      status: check.status,
      contentType: check.contentType,
      ok: check.ok,
    });
    if (!check.ok && check.error) {
      failures.push(check.error);
    }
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
