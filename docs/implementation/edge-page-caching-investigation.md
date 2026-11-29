# Edge page caching investigation (#228)

Decision brief + reproducible proof for storefront edge page caching after the server cart lands.
Do not enable production storefront edge caching by default in `astro.config.mjs` until the prerequisites below are met and the owner approves.

## Recommendation: No (yet) — investigate and prototype, keep caching off by default

**Verdict: NO.** Do not turn on production storefront edge caching now. The build has no cache provider, CMS content can be purged by tag, but Commerce price/stock/variant truth has no invalidation contract. Turning on edge caching today would serve stale prices and sold-out flags indefinitely. Ship the guard tests and the prototype first; enable only behind the invalidation contract in §3.

## 1. Astro.cache on this exact build (EmDash + Cloudflare)

**Stack.** `astro@7.1.3` + `emdash@1.6.0` + `@astrojs/cloudflare@14.1.7`. `output: "server"`, adapter Cloudflare (`cloudflare({ configPath })`) or Node standalone. `astro.config.mjs` defines **no** `cache.provider` and no `routeRules`.

**What `Astro.cache` does here.** `Astro.cache.set(cacheHint)` is gated everywhere as `if (hint && Astro.cache?.enabled) Astro.cache.set(hint)` (StoreFooter). With no provider configured Astro provides `DisabledAstroCache` (`enabled=false`); in `astro dev` it provides `NoopAstroCache` (`enabled=false`). Both ignore `set()` and emit nothing. Proof harness asserts this: `scripts/edge-caching-verify.mjs`.

**What happens if a provider is added.** `AstroCache` merges `maxAge/swr/tags/lastModified/etag` and `applyCacheHeaders` calls `provider.setHeaders` or the default. The default emits **`CDN-Cache-Control: max-age=…, stale-while-revalidate=…`** and **`Cache-Tag: …`** — it never emits `Cache-Control:`. Cloudflare's Worker cache is enabled by the adapter only when `config.cache.provider.name === "cloudflare"` (`wrangler.js: cache: { enabled: true }`). There is no first-party `@astrojs/cloudflare/cache` provider entrypoint shipped in this install; enabling requires supplying a custom `cache.provider.entrypoint`.

**Gap.** No route is marked cacheable via `routeRules` or `prerender`. Every `.astro` storefront page is SSR (`output: "server"`) with no `prerender = false` except mutating handlers. Two separate hint sources must be distinguished. (a) Component-contributed tag hints: every storefront page mounts `StoreFooter` (`src/features/store-shell/StoreFooter.astro`), which calls `Astro.cache.set` for settings, both footer menus, and the footer widget area when the provider is enabled. With a provider on, those merged tag-only hints produce a `Cache-Tag` header on public pages even when the page file itself contains no `Astro.cache.set` call — absence of a call in the page file does not establish an inactive response cache. (b) Missing page-level policy: home, product, category, and CMS `[slug]` page files never call `set()` with catalog/entry tags and never supply explicit freshness (`maxAge`/`swr`), so a provider-on response for those routes carries only footer `Cache-Tag` and no `CDN-Cache-Control` freshness (the default provider omits `CDN-Cache-Control` for tag-only hints; see `tests/unit/edge-caching-cache-headers.test.ts`).

**Proof.** `PATH="…/node/24.22.0/bin:$PATH" node scripts/edge-caching-verify.mjs`

## 2. CMS publish/unpublish cache invalidation

**Read side.** EmDash live-collection loader (`loader-*.mjs`, `query-*.mjs`) returns a `cacheHint` per entry: `{ tags: [entryId] }` for single entries and `{ tags: [collectionType] }` for collections. Chrome helpers return stable tags `emdash:settings`, `emdash:menu:<name>`, `emdash:taxonomy:<name>`, `emdash:widget-area:<name>` (`chrome-tags.mjs`). Storefront code only consumes chrome hints in StoreFooter; product/category/home read via `getEmDashEntry`/`getEmDashCollection` without `Astro.cache.set`, so those entry/collection hints are dropped today (footer chrome hints above are consumed separately).

**Write side.** Admin content/media writes call `invalidateRouteCache(cache, tags)` (`route-cache-*.mjs`) which does `await cache.invalidate({ tags })` when `cache.enabled`. It never throws — a failed purge leaves pages cached until `maxAge`. System cleanup also purges removed media keys via `mediaCacheTag`. Object-cache invalidation (`invalidateObjectCache`, `invalidateCollectionCache`, etc.) is per-isolate in-memory; it does not purge the edge.

**Effect.** Publish/unpublish/delete correctly purges the entry id and containing collection tag *if* pages had previously called `set()` with those tags. Because storefront pages today do not call `set()`, nothing is cached or purged for product/category/home — which is safe (always fresh) but means enabling edge caching requires wiring these hints through each page.

**Keys/tags.** Edge purge key is `Cache-Tag` (comma-joined). Path purge is `astro-path:<path>`. Invalidation batches by tag, not by URL.

## 3. Commerce price/stock/variant staleness + required contract

**How storefront reads Commerce.** `readCommerceCatalog` / `readInstalledCommerceCatalog` call `runtime.handlePublicPluginApiRoute(pluginId, "GET", "catalog/public", …)`; single-item reads use `catalog/public/item`. The installed Commerce route is `publicRead(…, cacheControl: "no-store")` — every read is a fresh public GET (no incoming cookies, no credentials, unbounded cursor following).

**Where live price/stock renders.**
- `src/pages/index.astro`: full catalog → `CommerceCatalog` cards (price + availability summary).
- `src/pages/products/[id].astro`: `readInstalledCommerceProduct(ByPage)` → chosen variant's `priceText` (default `variantPriceText` = lowest member price) and `availability.sellable/status`. JSON-LD `Offer` mirrors the same.
- `src/pages/categories/[slug].astro`: full catalog → filter by page linkage.
- `/cart`, `/checkout`: `readServerCart` (cart from Commerce) + `readCommerceCatalogSnapshots` (per-line price/thumb) — per request, cookie-keyed.
Cart-count cookie (`dk_cart_count`) is readable; cart key (`dk_cart`) is HttpOnly. Auth is never cached.

**Stale vectors if HTML is edge-cached.**
1. **Price:** Regular/Sale edit → old price still served.
2. **Stock/sold-out:** `in-stock ↔ out-of-stock`, `sellable`, variant `listable` changes → cached "Add to cart" still shows wrong state.
3. **Variant membership:** a new member becomes listable/price changes.
4. **Page linkage:** Commerce `page` field changes which page sells the item.
5. **Cart-checkout admission + snapshots:** must never be cached — already `no-store` (see §4), but a cached header/footer with wrong checkout availability would leak.

**Required invalidation contract (before enabling).**
- **Option A (preferred): tag purge on every Commerce write.** Commerce write routes (price, stockStatus, variants, `page`, onSale) emit a purge for tags `product:<itemId>`, `collection:catalog`, plus per-variant `variant:<memberId>`. Storefront pages call `Astro.cache.set({ maxAge, swr, tags: [...] })` with those tags. Short `maxAge` (e.g. 30–60s) + `swr` as safety net.
- **Option B:** versioned cache key. Commerce returns a monotonic `catalogVersion` (or `updatedAt` per item); pages include it in `etag`/`lastModified` and the edge revalidates via 304.
- **Minimum viable:** short `maxAge` (30s) + `swr: 60` + tag purge on publish. No indefinite caching. Cookie handling is **not** waived: the shared footer reads the theme and preset cookies and renders `aria-pressed` from them, so shared cached HTML would serve another visitor's selected controls (visible before hydration or without JavaScript). Removing that server-rendered per-shopper output, varying the cached response safely by cookie, or reconciling it client-side is a mandatory prerequisite before enabling shared edge HTML caching (see Prerequisites).

**No webhook today.** The pinned Commerce emits no `cache.purge` or `publish` event the template subscribes to. The template will need a contract from Commerce (hook or webhook) defined before the GrillTrack slice.

## 4. Private-route `no-store` guard

**Audit.** Every private/dynamic/mutating route must send `Cache-Control: no-store` and never call `Astro.cache.set`:

| Route | Mechanism |
|---|---|
| `/cart`, `/checkout`, `/checkout/success`, `/track-order`, `/review`, `/playground-tour`, `/account` (302), `/search`, `/connect-to-dinkuskit` | `Astro.response.headers.set("Cache-Control","no-store")` in frontmatter |
| `/cart/*`, `/cart.js`, `/cart/update.js` | `NO_STORE` on every JSON/redirect/`cartJson` |
| `/variants/[id]`, `/api/guest-cart/snapshot`, `/api/proof/*` | `no-store` + `prerender=false` |
| `/feeds/*`, `/agents.md`, `/llms.txt` | `cache-control: no-store` on `Response` |
| `/_emdash/api/plugins/.../checkout/guest/*` | guarded by `checkoutRouteKind` + 503/405 `no-store` in middleware |
| `src/middleware.ts` slash redirects; `src/worker.ts` redirects + 405 | `no-store` |

Add to regression suite: `tests/unit/edge-caching-no-store.test.ts`. It fails if a private page drops the header, if a handler lacks `prerender=false`, or if any private page calls `Astro.cache.set`.

## 5. Illustrative cost model (NOT measured performance)

`scripts/edge-caching-benchmark.mjs` is an illustrative cost model, not measured performance and not local-replay timings. It runs no storefront handler, database read, cache lookup, or elapsed-time measurement; latency and read counts are assumed constants and every iteration after the first is declared a cache hit. The savings it prints are a consequence of those assumptions, so they would be unchanged even if real caching were broken. Deterministic, zero live traffic. Real cache-header behavior is covered separately by unit tests that exercise the provider's header function (`tests/unit/edge-caching-cache-headers.test.ts`). Live/real storefront cache measurement (elapsed time, origin reads, hit rate on a deployed provider) remains explicitly outstanding and is not satisfied by this model.

```sh
# with Node 24.22.0 on PATH
node scripts/edge-caching-benchmark.mjs
node scripts/edge-caching-verify.mjs
```

Illustrative model output (200 iterations, assumed not measured):

```text
home (assumed, not measured): OFF originReads=800 avgLatency=42ms -> ON originReads=4 avgLatency=2.2ms (assumed saving -99.5% reads, -94.8% latency)
```

In production the MISS would pay origin cost and HITs would skip DB/Commerce; this model only illustrates that arithmetic. It does not measure it.

## Prerequisites for the follow-up GrillTrack slice

1. **Commerce emits invalidation** (`product:<id>`, `collection:catalog`, `variant:<id>`) on price/stock/variant/page/onSale writes (webhook or EmDash `cache.invalidate`).
2. **Storefront wires `Astro.cache.set`** on home/product/category/CMS pages with those tags + `maxAge:30-60`, `swr:60`.
3. **Provider selected** (`@astrojs/cloudflare/cache` or custom `cache.provider.entrypoint`) and `output` stays `server`.
4. **Private-route suite green** (this brief ships it).
5. **Cookie-dependent footer output resolved.** Remove the server-rendered theme/preset `aria-pressed` values from the shared footer, vary the cached response safely by cookie, or reconcile them client-side, so a shared cached HTML response never carries another visitor's selections. Mandatory prerequisite before enabling shared edge HTML caching (not optional).
6. **Owner approval** to flip `astro.config.mjs` — default stays off until then.

## Links

- Proof harness: `scripts/edge-caching-verify.mjs`; illustrative cost model (not measured performance): `scripts/edge-caching-benchmark.mjs`
- Guards: `tests/unit/edge-caching-no-store.test.ts`; real provider header tests: `tests/unit/edge-caching-cache-headers.test.ts`
- Footprint: `src/features/store-shell/StoreFooter.astro`, `src/features/commerce-catalog/installed.ts`, `src/middleware.ts`, `src/worker.ts`
