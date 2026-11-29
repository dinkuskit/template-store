/**
 * Reproducible proof harness for edge page caching (issue #228).
 * Neutral, deterministic checks against the installed Astro + EmDash build.
 * Run: PATH=".../node/24.22.0/bin:$PATH" node scripts/edge-caching-verify.mjs
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
import { readFileSync } from "node:fs";
const astroPkg = JSON.parse(readFileSync(new URL("../node_modules/astro/package.json", import.meta.url), "utf8"));
const emdashPkg = JSON.parse(readFileSync(new URL("../node_modules/emdash/package.json", import.meta.url), "utf8"));
const cfPkg = JSON.parse(readFileSync(new URL("../node_modules/@astrojs/cloudflare/package.json", import.meta.url), "utf8"));

console.log(`astro ${astroPkg.version} | emdash ${emdashPkg.version} | @astrojs/cloudflare ${cfPkg.version}`);

// 1. astro.config has no cache provider -> Astro.cache disabled
import { readFile as readFileAsync } from "node:fs/promises";
const cfg = await readFileAsync(new URL("../astro.config.mjs", import.meta.url), "utf8");
assert.ok(!/\bcache\s*:/.test(cfg), "astro.config must not define cache (expected gap)");
assert.ok(!/routeRules/.test(cfg), "astro.config must not define routeRules (expected gap)");

// 2. Default provider emits CDN-Cache-Control + Cache-Tag, NOT Cache-Control
const utils = readFileSync(new URL("../node_modules/astro/dist/core/cache/runtime/utils.js", import.meta.url), "utf8");
assert.ok(utils.includes("CDN-Cache-Control"), "default provider must emit CDN-Cache-Control");
assert.ok(!utils.includes('"Cache-Control"'), "default provider must not emit Cache-Control");
assert.ok(utils.includes("Cache-Tag"), "default provider must emit Cache-Tag");
console.log("default provider: CDN-Cache-Control + Cache-Tag only (no Cache-Control)");

// 3. Disabled / Noop cache when provider absent -> set() is no-op, enabled=false
import { DisabledAstroCache } from "./../node_modules/astro/dist/core/cache/runtime/noop.js";
let warned = false;
class FakeLogger { warn() { warned = true; } }
const disabled = new DisabledAstroCache(new FakeLogger());
assert.equal(disabled.enabled, false, "Disabled cache must be enabled=false");
disabled.set({ maxAge: 60 });
assert.deepEqual(disabled.options, { tags: [] }, "Disabled cache ignores set()");
console.log("DisabledAstroCache: enabled=false, set() ignored");

// 4. Noop (dev) cache
const noop = await import("./../node_modules/astro/dist/core/cache/runtime/noop.js");
const NoopClass = noop.NoopAstroCache;
const devCache = new NoopClass();
assert.equal(devCache.enabled, false);

// 5. Real AstroCache merges tags/maxAge and would emit via provider
const { AstroCache } = await import("./../node_modules/astro/dist/core/cache/runtime/cache.js");
const headers = new Headers();
const fakeProvider = {
  name: "test",
  setHeaders: (opts) => {
    const h = new Headers();
    if (opts.maxAge !== undefined) h.set("CDN-Cache-Control", `max-age=${opts.maxAge}`);
    if (opts.tags?.length) h.set("Cache-Tag", opts.tags.join(","));
    return h;
  },
  async invalidate() { return; },
};
const real = new AstroCache(fakeProvider);
real.set({ maxAge: 300, tags: ["emdash:settings", "products", "abc123"] });
assert.equal(real.enabled, true);
assert.deepEqual(real.tags.sort(), ["abc123", "emdash:settings", "products"]);
console.log("AstroCache merges maxAge+tags:", real.options);

// 6. StoreFooter calls Astro.cache.set only when enabled -> no-op today
const footer = await readFileAsync(new URL("../src/features/store-shell/StoreFooter.astro", import.meta.url), "utf8");
assert.ok(footer.includes("Astro.cache") && footer.includes("Astro.cache?.enabled"));
console.log("StoreFooter guards Astro.cache.set with enabled check: PASS");

// 7. EmDash chrome tags + loader hints present
assert.ok(footer.includes("getSiteSettingsWithCacheHint") && footer.includes("getMenuWithCacheHint"));
console.log("EmDash WithCacheHint helpers wired: PASS");

console.log("edge-caching-verify: all checks passed");
