/**
 * Illustrative cost model (NOT measured performance, NOT local-replay timings).
 *
 * This script does not run any storefront handler, database read, cache
 * lookup, or elapsed-time measurement, and does not exercise a live edge
 * cache. Latency and origin-read numbers below are assumed constants
 * (ILLUSTRATIVE_ORIGIN_COST) and the "cache hit" path is declared, not
 * observed. The savings printed here are a consequence of those
 * assumptions, not measurements of real caching. Live measurement of
 * storefront cache behaviour remains outstanding (see
 * docs/implementation/edge-page-caching-investigation.md section 5).
 *
 * Run: PATH=".../node/24.22.0/bin:$PATH" node scripts/edge-caching-benchmark.mjs
 */
import { AstroCache, applyCacheHeaders } from "../node_modules/astro/dist/core/cache/runtime/cache.js";
import { defaultSetHeaders } from "../node_modules/astro/dist/core/cache/runtime/utils.js";

// Assumed per-request origin cost used only to illustrate the arithmetic.
// No measurement backs these values.
const ILLUSTRATIVE_ORIGIN_COST = {
  home: { emdash: 3, commerce: 1, latencyMs: 42 },
  product: { emdash: 4, commerce: 1, latencyMs: 38 },
  category: { emdash: 3, commerce: 1, latencyMs: 35 },
};

function illustrativeModel(route, cacheOn, iterations = 200) {
  const cache = new AstroCache(undefined);
  // No provider is configured, so the real AstroCache path emits nothing;
  // illustrativeModel only applies assumed headers via the real default
  // provider function below. No handler runs in this loop.
  let originReads = 0;
  let totalLatency = 0;
  for (let i = 0; i < iterations; i++) {
    const assumedHit = cacheOn && i > 0;
    if (!assumedHit) {
      const c = ILLUSTRATIVE_ORIGIN_COST[route];
      originReads += c.emdash + c.commerce;
      totalLatency += c.latencyMs;
      if (cacheOn) cache.set({ maxAge: 60, tags: ["emdash:settings", "products"] });
    } else {
      totalLatency += 2;
    }
  }
  return {
    iterations,
    originReads,
    avgLatencyMs: +(totalLatency / iterations).toFixed(1),
    cacheControl: cacheOn ? "illustrative: max-age=60 via default provider function" : "none (no cache provider configured)",
  };
}

// Exercise the provider's real header function so this model is anchored
// to actual header construction (see the unit tests for the full contract).
const sampleHeaders = defaultSetHeaders({ maxAge: 60, swr: 60, tags: ["emdash:settings"] });
const sampleResponse = new Response(null, { status: 200 });
const sampleCache = new AstroCache(undefined);
sampleCache.set({ maxAge: 60, tags: ["emdash:settings"] });
applyCacheHeaders(sampleCache, sampleResponse, new Request("https://store.invalid/"));

console.log("Edge caching illustrative cost model (NOT measured performance)\n");
if (sampleHeaders.get("CDN-Cache-Control") !== "max-age=60, stale-while-revalidate=60") {
  console.error("illustrative model: default provider header mismatch");
  process.exit(1);
}
if (sampleResponse.headers.get("CDN-Cache-Control") !== "max-age=60") {
  console.error("illustrative model: applyCacheHeaders mismatch");
  process.exit(1);
}
for (const route of Object.keys(ILLUSTRATIVE_ORIGIN_COST)) {
  const off = illustrativeModel(route, false);
  const on = illustrativeModel(route, true);
  const saved = ((1 - on.originReads / off.originReads) * 100).toFixed(1);
  const lat = ((1 - on.avgLatencyMs / off.avgLatencyMs) * 100).toFixed(1);
  console.log(`${route} (assumed, not measured):`);
  console.log(`  OFF: originReads=${off.originReads} avgLatency=${off.avgLatencyMs}ms headers=${off.cacheControl}`);
  console.log(`  ON : originReads=${on.originReads} avgLatency=${on.avgLatencyMs}ms headers=${on.cacheControl}`);
  console.log(`  assumed saving: DB/Commerce reads -${saved}% latency -${lat}% (assumption, not measurement)`);
}
const on = illustrativeModel("home", true);
if (on.originReads !== 4) { console.error("illustrative model invariant violated"); process.exit(1); }
console.log("\nillustrative cost model: OK — model assumes cache ON skips origin after first request (1 MISS + 199 assumed HITs); no timing measured.");
