import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { GET } from "../../src/pages/api/guest-cart/snapshot.js";
import { getVariant } from "../../src/features/guest-cart/variant-route.js";
import { evaluatePublicBoundary } from "../../src/features/security/public-boundary.js";

// Real provider header function: exercises the installed Astro cache
// runtime directly so caching behaviour is tested, not bypassed by the
// illustrative cost model in scripts/edge-caching-benchmark.mjs.
import { defaultSetHeaders } from "../../node_modules/astro/dist/core/cache/runtime/utils.js";
import { AstroCache, applyCacheHeaders, isCacheActive } from "../../node_modules/astro/dist/core/cache/runtime/cache.js";
import { DisabledAstroCache, NoopAstroCache } from "../../node_modules/astro/dist/core/cache/runtime/noop.js";

const request = (path: string): Request => new Request(`https://store.invalid${path}`);

describe("provider default header function (CDN-Cache-Control, Cache-Tag, Cache-Control, Vary, Set-Cookie)", () => {
  it("emits CDN-Cache-Control and Cache-Tag but never Cache-Control, Vary, or Set-Cookie", () => {
    const headers = defaultSetHeaders({ maxAge: 60, swr: 30, tags: ["emdash:settings", "products"] });
    expect(headers.get("CDN-Cache-Control")).toBe("max-age=60, stale-while-revalidate=30");
    expect(headers.get("Cache-Tag")).toBe("emdash:settings, products");
    expect(headers.get("Cache-Control")).toBeNull();
    expect(headers.get("Vary")).toBeNull();
    expect(headers.get("Set-Cookie")).toBeNull();
  });

  it("omits CDN-Cache-Control when only tags are set and omits Cache-Tag when only maxAge is set", () => {
    expect(defaultSetHeaders({ tags: ["emdash:settings"] }).get("CDN-Cache-Control")).toBeNull();
    expect(defaultSetHeaders({ maxAge: 45 }).get("Cache-Tag")).toBeNull();
  });

  it("carries Last-Modified and ETag for revalidation", () => {
    const lastModified = new Date("2026-11-29T00:00:00.000Z");
    const headers = defaultSetHeaders({ maxAge: 60, lastModified, etag: "abc123" });
    expect(headers.get("Last-Modified")).toBe(lastModified.toUTCString());
    expect(headers.get("ETag")).toBe("abc123");
  });

  it("emits nothing for empty options", () => {
    const headers = defaultSetHeaders({});
    expect(headers.get("CDN-Cache-Control")).toBeNull();
    expect(headers.get("Cache-Tag")).toBeNull();
  });
});

describe("AstroCache apply path with the real default provider", () => {
  it("writes CDN-Cache-Control onto a public cacheable response", () => {
    const cache = new AstroCache(null);
    cache.set({ maxAge: 60, swr: 60, tags: ["product:01ABC", "collection:catalog"] });
    const response = new Response(null, { status: 200 });
    applyCacheHeaders(cache, response, request("/products/sized-tee"));
    expect(response.headers.get("CDN-Cache-Control")).toBe("max-age=60, stale-while-revalidate=60");
    expect(response.headers.get("Cache-Tag")).toBe("product:01ABC, collection:catalog");
    expect(response.headers.get("Cache-Control")).toBeNull();
    expect(response.headers.get("Vary")).toBeNull();
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(isCacheActive(cache)).toBe(true);
  });

  it("set(false) opts out of caching and apply writes nothing", () => {
    const cache = new AstroCache(null);
    cache.set({ maxAge: 60, tags: ["product:01ABC"] });
    cache.set(false);
    const response = new Response(null, { status: 200 });
    applyCacheHeaders(cache, response, request("/cart"));
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("Cache-Tag")).toBeNull();
    expect(isCacheActive(cache)).toBe(false);
  });

  it("cache with no set() is inactive and writes nothing", () => {
    const cache = new AstroCache(null);
    const response = new Response(null, { status: 200 });
    applyCacheHeaders(cache, response, request("/"));
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
    expect(isCacheActive(cache)).toBe(false);
  });
});

describe("disabled and development caches never emit headers", () => {
  it("DisabledAstroCache ignores set() and stays disabled", () => {
    const cache = new DisabledAstroCache();
    expect(cache.enabled).toBe(false);
    (cache.set as (input: unknown) => void)({ maxAge: 60, tags: ["products"] });
    expect(cache.tags).toEqual([]);
    expect(isCacheActive(cache)).toBe(false);
    const response = new Response(null, { status: 200 });
    applyCacheHeaders(cache, response, request("/"));
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("Cache-Tag")).toBeNull();
  });

  it("NoopAstroCache stays disabled and ignores set()", () => {
    const cache = new NoopAstroCache();
    expect(cache.enabled).toBe(false);
    (cache.set as (input: unknown) => void)({ maxAge: 60, tags: ["products"] });
    const response = new Response(null, { status: 200 });
    applyCacheHeaders(cache, response, request("/"));
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
  });
});

describe("private cart and variant handlers bypass the cache (no-store, no CDN headers)", () => {
  it("snapshot route answers no-store without CDN-Cache-Control", async () => {
    const response = await GET({
      url: new URL("https://store.invalid/api/guest-cart/snapshot?ids=../etc/passwd"),
    } as Parameters<typeof GET>[0]);
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("Cache-Tag")).toBeNull();
  });

  it("variant route answers no-store for an unsafe id without CDN-Cache-Control", async () => {
    const url = new URL("https://store.invalid/variants/..%2Fadmin");
    const response = await getVariant({
      params: { id: "..%2Fadmin" },
      url,
      request: new Request(url),
      locals: { emdash: {} },
    } as never);
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
  });
});

describe("bypass rules: public cacheable pages vs cart, checkout, and authenticated routes", () => {
  it("public product, category, and home pages are reachable for caching", () => {
    expect(evaluatePublicBoundary("GET", "/products/sized-tee").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/categories/apparel").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/").allowed).toBe(true);
  });

  it("cart and checkout pages are reachable but never cacheable (no-store)", () => {
    expect(evaluatePublicBoundary("GET", "/cart").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/checkout").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/checkout/success").allowed).toBe(true);
    // The store's own cart and checkout forms POST to these paths; only
    // the exact guest-checkout protocol and form posts are admitted.
    expect(evaluatePublicBoundary("POST", "/cart/add").allowed).toBe(true);
    expect(evaluatePublicBoundary("POST", "/cart/change").allowed).toBe(true);
    expect(evaluatePublicBoundary("POST", "/cart/update").allowed).toBe(true);
    expect(evaluatePublicBoundary("POST", "/checkout").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/cart/add").status).toBe(405);
    expect(evaluatePublicBoundary("GET", "/cart/stop").status).toBe(405);
  });

  it("authenticated and administrative routes are blocked, never cached", () => {
    expect(evaluatePublicBoundary("GET", "/_emdash/admin").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/_emdash/api/auth/sign-in").status).toBe(403);
    expect(evaluatePublicBoundary("POST", "/_emdash/api/auth/sign-in").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/api/proof/stock").status).toBe(403);
    expect(evaluatePublicBoundary("POST", "/api/guest-cart/snapshot").status).toBe(405);
    expect(evaluatePublicBoundary("PUT", "/cart").status).toBe(405);
    expect(evaluatePublicBoundary("DELETE", "/products/sized-tee").status).toBe(405);
  });

  it("account and search query-string abuse stay blocked or no-store", () => {
    expect(evaluatePublicBoundary("GET", "/account").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/search", "?q=hoodie").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/search", "?status=draft").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/search", "?collections=orders").status).toBe(403);
  });
});

describe("component-contributed footer hints vs page-level freshness policy", () => {
  const root = resolve(import.meta.dirname, "..", "..");
  const read = (path: string): string => readFileSync(resolve(root, path), "utf8");

  it("StoreFooter contributes four gated tag-only hints (settings, both menus, widget area)", () => {
    const footer = read("src/features/store-shell/StoreFooter.astro");
    expect(footer.match(/Astro\.cache\.set\(/g)?.length).toBe(4);
    expect(footer).toContain("settingsResult.cacheHint");
    expect(footer).toContain("shopMenuResult.cacheHint");
    expect(footer).toContain("policiesMenuResult.cacheHint");
    expect(footer).toContain("footerAreaResult.cacheHint");
    expect(footer).toMatch(/Astro\.cache\?\.\s*enabled/);
  });

  it("footer tag-only hints emit Cache-Tag without CDN-Cache-Control freshness", () => {
    const headers = defaultSetHeaders({
      tags: ["emdash:settings", "emdash:menu:footer_shop", "emdash:menu:footer_policies", "emdash:widget-area:footer"],
    });
    expect(headers.get("Cache-Tag")).toBe(
      "emdash:settings, emdash:menu:footer_shop, emdash:menu:footer_policies, emdash:widget-area:footer",
    );
    expect(headers.get("CDN-Cache-Control")).toBeNull();
  });

  it("public page files add no page-level tags or freshness policy", () => {
    for (const path of [
      "src/pages/index.astro",
      "src/pages/products/[id].astro",
      "src/pages/categories/[slug].astro",
      "src/pages/[slug].astro",
    ]) {
      expect(read(path), path).not.toContain("Astro.cache.set");
      expect(read(path), path).toContain("<StoreFooter profile={profile} />");
    }
  });

  it("StoreFooter renders cookie-dependent aria-pressed (shared-cache prerequisite)", () => {
    const footer = read("src/features/store-shell/StoreFooter.astro");
    expect(footer).toContain("Astro.cookies.get(THEME_COOKIE_NAME)");
    expect(footer).toContain("Astro.cookies.get(PRESET_COOKIE_NAME)");
    expect(footer).toContain("aria-pressed={activeTheme");
    expect(footer).toContain("aria-pressed={activePreset");
  });
});
