import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { APIContext, MiddlewareHandler } from "astro";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMERCE_REGISTRY_RUNTIME_ID } from "../../starter/src/features/guest-cart/checkout-protocol.js";

type MockEntryRecord = {
  id: string;
  data: Record<string, unknown>;
  references?: Record<
    string,
    { entries: Array<{ id: string; data: Record<string, unknown> }>; nextCursor?: string }
  >;
};

const emdashState = vi.hoisted(() => ({
  productsByKey: new Map<string, MockEntryRecord>(),
  categoriesBySlug: new Map<string, MockEntryRecord>(),
  productEntriesCalls: [] as Array<{ key: string; options?: unknown }>,
  categoryEntriesCalls: [] as Array<{ slug: string; options?: unknown }>,
  collectionCalls: [] as string[],
  refPageHandler: null as null | ((id: string, cursor: string) => { entries: Array<{ id: string; data: Record<string, unknown> }>; nextCursor?: string; error?: Error }),
  previewEntryKeys: new Set<string>(),
  errorEntryKeys: new Set<string>(),
}));

vi.mock("astro:middleware", () => ({ defineMiddleware: (handler: MiddlewareHandler) => handler }));
vi.mock("../../starter/src/features/demo-catalog/demo-products.js", () => ({ isDemoCatalogProfile: () => false }));
vi.mock("../../apps/playground/src/features/playground/demo-commerce-seed.js", () => ({
  ensurePlaygroundDemoCatalog: () => { throw new Error("Unexpected catalog seed"); },
}));
vi.mock("emdash", async (original) => ({
  ...(await original<typeof import("emdash")>()),
  getEmDashCollection: vi.fn(async (collection: string) => {
    emdashState.collectionCalls.push(collection);
    throw new Error(`Unexpected full-collection scan on ${collection}`);
  }),
  getEmDashEntry: vi.fn(async (collection: string, key: string, options?: unknown) => {
    if (collection === "products") {
      emdashState.productEntriesCalls.push({ key, options });
      if (emdashState.errorEntryKeys.has(key)) {
        return { entry: null, error: new Error("CMS error"), isPreview: false, cacheHint: {} };
      }
      const entry = emdashState.productsByKey.get(key) ?? null;
      return {
        entry,
        isPreview: emdashState.previewEntryKeys.has(key),
        cacheHint: {},
      };
    }
    if (collection === "categories") {
      emdashState.categoryEntriesCalls.push({ slug: key, options });
      const entry = emdashState.categoriesBySlug.get(key) ?? null;
      return { entry, isPreview: false, cacheHint: {} };
    }
    return { entry: null, isPreview: false, cacheHint: {} };
  }),
  getEmDashReferences: vi.fn(async (_collection: string, id: string, _field: string, options?: { cursor?: string }) => {
    if (emdashState.refPageHandler && options?.cursor) {
      return emdashState.refPageHandler(id, options.cursor);
    }
    return { entries: [] };
  }),
}));

import { onRequest } from "../../starter/src/middleware.js";
import {
  INTERIM_SEARCH_LIMIT,
  INTERIM_SUGGEST_LIMIT,
  clampPublicSearchLimit,
  createOptionACommerceVerifier,
  filterPublicSearchApiResponse,
  filterStorefrontSearchCandidates,
  provideDemonstrations,
  type SearchVisibilityDiagnostics,
} from "../../starter/src/features/store-shell/index.js";

function validCommercePayload(itemId: string, pageId: string, extra: Record<string, unknown> = {}) {
  return {
    id: itemId,
    name: `Product ${itemId}`,
    sku: `SKU-${itemId}`,
    page: pageId,
    price: { currency: "USD", minor: "2500" },
    availability: { status: "in-stock", sellable: true, listable: true },
    ...extra,
  };
}

function registerProduct(
  slug: string,
  pageId: string,
  options: {
    title?: string;
    status?: string;
    categories?: Array<{ id: string; title?: string; status?: string }>;
    legacyCategories?: string[];
  } = {},
) {
  const categories = options.categories ?? [{ id: "tees", title: "Tees", status: "published" }];
  const entry: MockEntryRecord = {
    id: slug,
    data: {
      id: pageId,
      status: options.status ?? "published",
      ...(options.title === undefined ? { title: `Title ${slug}` } : { title: options.title }),
      ...(options.legacyCategories ? { categories: options.legacyCategories } : {}),
    },
    ...(options.legacyCategories
      ? {}
      : {
          references: {
            categories: {
              entries: categories.map((cat) => ({
                id: cat.id,
                data: {
                  id: `cat-${cat.id}`,
                  status: cat.status ?? "published",
                  ...(cat.title === undefined ? {} : { title: cat.title }),
                },
              })),
            },
          },
        }),
  };
  emdashState.productsByKey.set(pageId, entry);
  emdashState.productsByKey.set(slug, entry);
  return entry;
}

function makeCommerceRuntime(
  responder: (route: string, url: URL) => Promise<{ success: boolean; data?: unknown }> | { success: boolean; data?: unknown },
) {
  const calls: Array<{ route: string; url: URL }> = [];
  let active = 0;
  let maxConcurrent = 0;
  const runtime = {
    getPluginRouteMeta: vi.fn((pluginId: string, route: string) =>
      pluginId === COMMERCE_REGISTRY_RUNTIME_ID && (route === "catalog/public" || route === "catalog/public/item")
        ? { public: true, methods: ["GET"] }
        : null,
    ),
    handlePublicPluginApiRoute: vi.fn(async (_pluginId: string, _method: string, route: string, request: Request) => {
      const url = new URL(request.url);
      calls.push({ route, url });
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      try {
        return await responder(route, url);
      } finally {
        active -= 1;
      }
    }),
  };
  return { runtime, calls, getMaxConcurrent: () => maxConcurrent };
}

beforeEach(() => {
  vi.stubEnv("DINKUS_HOSTING_PROFILE", "node");
  vi.stubEnv("DINKUS_STOREFRONT_PROFILE", "shipping");
  vi.stubEnv("DINKUS_PROOF_MODE", "0");
  vi.stubEnv("DINKUS_EMDASH_ADMIN_ENABLED", "0");
  emdashState.productsByKey.clear();
  emdashState.categoriesBySlug.clear();
  emdashState.productEntriesCalls.length = 0;
  emdashState.categoryEntriesCalls.length = 0;
  emdashState.collectionCalls.length = 0;
  emdashState.refPageHandler = null;
  emdashState.previewEntryKeys.clear();
  emdashState.errorEntryKeys.clear();
  provideDemonstrations(null);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("candidate-only storefront search visibility (Step 1 / Option A)", () => {
  it("clamps limit pre-EmDash across missing, malformed, and repeated query parameters", () => {
    const cases: Array<[string, number, number]> = [
      ["q=tee", 10, 10],
      ["q=tee&limit=50", 10, 10],
      ["q=tee&limit=4", 10, 4],
      ["q=tee&limit=3&limit=50", 10, 10],
      ["q=tee&limit=50&limit=3", 10, 3],
      ["q=tee&limit=0", 10, 10],
      ["q=tee&limit=-5", 10, 10],
      ["q=tee&limit=abc", 10, 10],
      ["q=tee&limit=1.5", 10, 10],
      ["q=te", 5, 5],
      ["q=te&limit=20", 5, 5],
      ["q=te&limit=2", 5, 2],
      ["q=te&limit=2&limit=9", 5, 5],
    ];
    for (const [query, maxLimit, expected] of cases) {
      const params = new URLSearchParams(query);
      expect(clampPublicSearchLimit(params, maxLimit), query).toBe(expected);
      expect(params.getAll("limit"), query).toEqual([String(expected)]);
    }
  });

  it("wires pre-EmDash limit clamp and look-ahead off across middleware and /search", () => {
    const searchPage = readFileSync(resolve("starter/src/pages/search.astro"), "utf8");
    expect(searchPage).toContain("limit: INTERIM_SEARCH_LIMIT");
    expect(searchPage).toContain("lookAhead: false");
    expect(searchPage).not.toContain("loadVisibleStorefrontProductSlugs");
    expect(searchPage).toContain("filterStorefrontSearchCandidates");
  });

  it("never calls catalog/public or getEmDashCollection during /_emdash/api/search and /_emdash/api/search/suggest regardless of catalog size (250 products)", async () => {
    const catalogMap = new Map<string, ReturnType<typeof validCommercePayload>>();
    for (let i = 1; i <= 250; i++) {
      const slug = `product-${i}`;
      const pageId = `01PAGE${String(i).padStart(4, "0")}`;
      const itemId = `item-${i}`;
      registerProduct(slug, pageId);
      if (i % 2 === 1) {
        catalogMap.set(pageId, validCommercePayload(itemId, pageId));
      }
    }

    const { runtime, calls, getMaxConcurrent } = makeCommerceRuntime(async (route, url) => {
      expect(route).toBe("catalog/public/item");
      await Promise.resolve();
      const pageId = url.searchParams.get("pageId") ?? "";
      return { success: true, data: catalogMap.get(pageId) ?? null };
    });

    const invokeMiddleware = async (pathWithQuery: string, rawHitsCount: number) => {
      let seenLimit: string | null = null;
      let seenCollections: string | null = null;
      const request = new Request(`https://shop.example.test${pathWithQuery}`);
      const url = new URL(request.url);
      const context = {
        request,
        url,
        locals: { emdash: runtime },
        cookies: { get: () => undefined },
      } as unknown as APIContext;
      const next = vi.fn(async () => {
        seenLimit = url.searchParams.get("limit");
        seenCollections = url.searchParams.get("collections");
        const limitNum = Number(seenLimit);
        const items = Array.from({ length: Math.min(limitNum, rawHitsCount) }, (_, idx) => {
          const n = idx + 1;
          return {
            collection: "products",
            id: `01PAGE${String(n).padStart(4, "0")}`,
            slug: `product-${n}`,
            title: `Title product-${n}`,
          };
        });
        return Response.json({
          success: true,
          data: {
            items,
            nextCursor: "opaque-next-cursor",
            total: 250,
            facets: { products: 250 },
          },
        });
      });
      const response = (await onRequest(context, next)) as Response;
      return { response, seenLimit, seenCollections };
    };

    const searchRes = await invokeMiddleware("/_emdash/api/search?q=product&limit=99&limit=50", 50);
    expect(searchRes.seenLimit).toBe(String(INTERIM_SEARCH_LIMIT));
    expect(searchRes.seenCollections).toBe("products,categories,pages");
    expect(searchRes.response.status).toBe(200);
    expect(searchRes.response.headers.get("cache-control")).toBe("private, no-store");
    const searchBody = (await searchRes.response.json()) as {
      data: { items: Array<{ slug: string }>; nextCursor?: string; total?: number; facets?: unknown };
    };
    expect(searchBody.data.items.map((item) => item.slug)).toEqual([
      "product-1",
      "product-3",
      "product-5",
      "product-7",
      "product-9",
    ]);
    expect(searchBody.data.nextCursor).toBe("opaque-next-cursor");
    expect(searchBody.data.total).toBeUndefined();
    expect(searchBody.data.facets).toBeUndefined();
    expect(calls.length).toBe(10);
    expect(calls.every((call) => call.route === "catalog/public/item")).toBe(true);
    expect(getMaxConcurrent()).toBeLessThanOrEqual(4);

    calls.length = 0;
    const suggestRes = await invokeMiddleware("/_emdash/api/search/suggest?q=prod&limit=20", 20);
    expect(suggestRes.seenLimit).toBe(String(INTERIM_SUGGEST_LIMIT));
    expect(suggestRes.response.status).toBe(200);
    expect(suggestRes.response.headers.get("cache-control")).toBe("private, no-store");
    const suggestBody = (await suggestRes.response.json()) as {
      data: { items: Array<{ slug: string }> };
    };
    expect(suggestBody.data.items.map((item) => item.slug)).toEqual([
      "product-1",
      "product-3",
      "product-5",
    ]);
    expect(calls.length).toBe(5);
    expect(emdashState.collectionCalls).toEqual([]);
  });

  it("enforces bounded concurrency 4 on Option A item lookups", async () => {
    const pageIds: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const pageId = `01CONC${i}`;
      registerProduct(`conc-${i}`, pageId);
      pageIds.push(pageId);
    }

    const { runtime, getMaxConcurrent } = makeCommerceRuntime(async (_route, url) => {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
      const pageId = url.searchParams.get("pageId") ?? "";
      return { success: true, data: validCommercePayload(`item-${pageId}`, pageId) };
    });

    const hits = pageIds.map((pageId, idx) => ({
      collection: "products",
      id: pageId,
      slug: `conc-${idx + 1}`,
    }));
    const kept = await filterStorefrontSearchCandidates(hits, {
      runtime,
      request: new Request("https://shop.example.test/search?q=conc"),
    });
    expect(kept).toHaveLength(10);
    expect(getMaxConcurrent()).toBeLessThanOrEqual(4);
    expect(getMaxConcurrent()).toBeGreaterThan(1);
  });

  it("keeps timed-out uncancellable dispatches within concurrency limit without blocking or unhandled rejections", async () => {
    const pageIds = Array.from({ length: 10 }, (_, idx) => {
      const pageId = `01SLOWCONC${idx + 1}`;
      registerProduct(`slow-conc-${idx + 1}`, pageId);
      return pageId;
    });

    let inFlight = 0;
    let maxInFlight = 0;
    let dispatched = 0;
    const underlyingDone: Array<Promise<void>> = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const verifier = createOptionACommerceVerifier({
        concurrency: 4,
        callTimeoutMs: 30,
        batchTimeoutMs: 1000,
        lookupByPage: (pageId) => {
          const callIndex = dispatched++;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          let finishTracking!: () => void;
          underlyingDone.push(new Promise<void>((done) => { finishTracking = done; }));
          return new Promise((resolveLookup, rejectLookup) => {
            setTimeout(() => {
              inFlight -= 1;
              finishTracking();
              if (callIndex % 2 === 1) rejectLookup(new Error(`late failure for ${pageId}`));
              else resolveLookup({ id: `item-${pageId}`, page: pageId });
            }, 200);
          });
        },
      });

      const startedAt = performance.now();
      const outcomes = await verifier.verifyPages(pageIds, {
        runtime: null,
        request: new Request("https://shop.example.test/search?q=slow"),
      });
      const elapsedMs = performance.now() - startedAt;

      expect(maxInFlight).toBeLessThanOrEqual(4);
      expect(dispatched).toBe(4);
      expect(inFlight).toBeGreaterThan(0);
      expect(elapsedMs).toBeLessThan(150);
      expect(outcomes.size).toBe(10);
      for (const id of pageIds.slice(0, 4)) {
        expect(outcomes.get(id)).toEqual({ status: "error", reason: "timeout" });
      }
      for (const id of pageIds.slice(4)) {
        expect(outcomes.get(id)).toEqual({ status: "error", reason: "unverified" });
      }

      await Promise.all(underlyingDone);
      await new Promise((done) => setTimeout(done, 10));
      expect(inFlight).toBe(0);
      expect(unhandledRejections).toEqual([]);

      // Candidates fail closed through filterStorefrontSearchCandidates too.
      maxInFlight = 0;
      dispatched = 0;
      underlyingDone.length = 0;
      const diagnostics: SearchVisibilityDiagnostics[] = [];
      const kept = await filterStorefrontSearchCandidates(
        pageIds.map((id, idx) => ({ collection: "products", id, slug: `slow-conc-${idx + 1}` })),
        { runtime: null, request: new Request("https://shop.example.test/search?q=slow") },
        { verifier, onDiagnostics: (d) => diagnostics.push(d) },
      );
      expect(kept).toEqual([]);
      expect(diagnostics[0]?.unavailable).toBe(10);
      expect(maxInFlight).toBeLessThanOrEqual(4);
      expect(dispatched).toBe(4);

      await Promise.all(underlyingDone);
      await new Promise((done) => setTimeout(done, 10));
      expect(inFlight).toBe(0);
      expect(unhandledRejections).toEqual([]);

      // Partial timeouts: retiring 2 hung slots still allows the remaining 2 slots to finish 8 fast items within <= 4 in-flight.
      const slowIds = new Set(pageIds.slice(0, 2));
      maxInFlight = 0;
      underlyingDone.length = 0;
      const mixedVerifier = createOptionACommerceVerifier({
        concurrency: 4,
        callTimeoutMs: 30,
        batchTimeoutMs: 1000,
        lookupByPage: (pageId) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const delayMs = slowIds.has(pageId) ? 200 : 10;
          let finishTracking!: () => void;
          underlyingDone.push(new Promise<void>((done) => { finishTracking = done; }));
          return new Promise((resolveLookup, rejectLookup) => {
            setTimeout(() => {
              inFlight -= 1;
              finishTracking();
              if (slowIds.has(pageId)) rejectLookup(new Error(`late failure for ${pageId}`));
              else resolveLookup({ id: `item-${pageId}`, page: pageId });
            }, delayMs);
          });
        },
      });
      const mixedStarted = performance.now();
      const mixedOutcomes = await mixedVerifier.verifyPages(pageIds, {
        runtime: null,
        request: new Request("https://shop.example.test/search?q=mixed"),
      });
      expect(performance.now() - mixedStarted).toBeLessThan(150);
      expect(maxInFlight).toBeLessThanOrEqual(4);
      for (const id of pageIds.slice(0, 2)) {
        expect(mixedOutcomes.get(id)).toEqual({ status: "error", reason: "timeout" });
      }
      for (const id of pageIds.slice(2)) {
        expect(mixedOutcomes.get(id)).toEqual({ status: "visible", itemId: `item-${id}` });
      }

      await Promise.all(underlyingDone);
      await new Promise((done) => setTimeout(done, 10));
      expect(inFlight).toBe(0);
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("validates CMS and categories for every products hit including previews and demos before profile predicate", async () => {
    // Valid preview stays visible with 0 Commerce calls.
    registerProduct("boxy-tee-preview", "01PREVIEW1");
    // Preview with empty title fails CMS validation.
    registerProduct("pullover-hoodie-preview", "01PREVIEW2", { title: "   " });
    // Preview referencing a category without a title fails category validation.
    registerProduct("ribbed-beanie-preview", "01PREVIEW3", {
      categories: [{ id: "hats", title: "" }],
    });
    // Draft product fails CMS status validation even if present in hit list.
    registerProduct("draft-tee", "01DRAFT", { status: "draft" });
    // Preview mode entry fails validation.
    registerProduct("preview-token-tee", "01PREVTOK");
    emdashState.previewEntryKeys.add("01PREVTOK");
    // Product with invalid slug fails validation.
    registerProduct("bad/slug", "01BADSLUG");
    // Valid category via legacy data.categories slug fallback.
    emdashState.categoriesBySlug.set("caps", {
      id: "caps",
      data: { id: "cat-caps", status: "published", title: "Caps" },
    });
    registerProduct("everyday-tee", "01DEMO", { legacyCategories: ["caps"] });

    vi.stubEnv("DINKUS_STOREFRONT_PROFILE", "proof");
    provideDemonstrations({
      path: "/proof",
      read: async () => ({
        managed: { price: { listable: true, regularText: "$20.00", saleText: null }, inventory: { available: "5" } },
        unmanaged: { price: { listable: false, regularText: null, saleText: null }, storefront: { status: "unavailable" } },
      }),
    });

    const { runtime, calls } = makeCommerceRuntime(async () => ({ success: true, data: null }));
    const diagnostics: SearchVisibilityDiagnostics[] = [];
    const hits = [
      { collection: "products", id: "01PREVIEW1", slug: "boxy-tee-preview" },
      { collection: "products", id: "01PREVIEW2", slug: "pullover-hoodie-preview" },
      { collection: "products", id: "01PREVIEW3", slug: "ribbed-beanie-preview" },
      { collection: "products", id: "01DRAFT", slug: "draft-tee" },
      { collection: "products", id: "01PREVTOK", slug: "preview-token-tee" },
      { collection: "products", id: "01BADSLUG", slug: "bad/slug" },
      { collection: "products", id: "01DEMO", slug: "everyday-tee" },
      { collection: "categories", id: "01CAT", slug: "tees" },
      { collection: "pages", id: "01PAGE", slug: "shipping" },
      { collection: "merchandise", id: "01LEGACY", slug: "legacy" },
    ];

    const kept = await filterStorefrontSearchCandidates(
      hits,
      { runtime, request: new Request("https://shop.example.test/search?q=tee") },
      { onDiagnostics: (d) => diagnostics.push(d) },
    );

    expect(kept.map((h) => h.slug)).toEqual([
      "boxy-tee-preview",
      "everyday-tee",
      "tees",
      "shipping",
    ]);
    // Previews and proof demos require zero Commerce calls (D9).
    expect(calls).toHaveLength(0);
    expect(diagnostics[0]?.validationRejected).toBe(5);
  });

  it("excludes all candidates claiming a duplicate commerceItemId without crashing or misattributing (D8)", async () => {
    registerProduct("tee-alpha", "01PAGEA");
    registerProduct("tee-beta", "01PAGEB");
    registerProduct("tee-gamma", "01PAGEC");

    const { runtime } = makeCommerceRuntime(async (_route, url) => {
      const pageId = url.searchParams.get("pageId");
      if (pageId === "01PAGEA") return { success: true, data: validCommercePayload("item-dup", "01PAGEA") };
      if (pageId === "01PAGEB") return { success: true, data: validCommercePayload("item-dup", "01PAGEB") };
      if (pageId === "01PAGEC") return { success: true, data: validCommercePayload("item-unique", "01PAGEC") };
      return { success: true, data: null };
    });

    const diagnostics: SearchVisibilityDiagnostics[] = [];
    const kept = await filterStorefrontSearchCandidates(
      [
        { collection: "products", id: "01PAGEA", slug: "tee-alpha" },
        { collection: "products", id: "01PAGEB", slug: "tee-beta" },
        { collection: "products", id: "01PAGEC", slug: "tee-gamma" },
      ],
      { runtime, request: new Request("https://shop.example.test/search?q=tee") },
      { onDiagnostics: (d) => diagnostics.push(d) },
    );

    expect(kept.map((h) => h.slug)).toEqual(["tee-gamma"]);
    expect(diagnostics[0]?.validationRejected).toBe(2);
  });

  it("fails closed on unexpected payload version WITHOUT latching the isolate into unsupported mode (D13 dissent)", async () => {
    registerProduct("live-tee", "01LIVE");
    let mode: "bad-version" | "valid" = "bad-version";

    const { runtime } = makeCommerceRuntime(async () => {
      if (mode === "bad-version") {
        return {
          success: true,
          data: validCommercePayload("item-live", "01LIVE", { version: 2 }),
        };
      }
      return {
        success: true,
        data: validCommercePayload("item-live", "01LIVE"),
      };
    });

    const ctx = { runtime, request: new Request("https://shop.example.test/search?q=live") };
    const hits = [
      { collection: "products", id: "01LIVE", slug: "live-tee" },
      { collection: "pages", id: "01SHIP", slug: "shipping" },
    ];

    // Request 1: version: 2 fails closed for product hit while preserving pages.
    const first = await filterStorefrontSearchCandidates(hits, ctx);
    expect(first.map((h) => h.slug)).toEqual(["shipping"]);

    // Request 2: valid payload succeeds immediately — isolate was NOT latched unsupported!
    mode = "valid";
    const second = await filterStorefrontSearchCandidates(hits, ctx);
    expect(second.map((h) => h.slug)).toEqual(["live-tee", "shipping"]);
  });

  it("fails closed on missing, hidden, error, timeout, linkage mismatch, and unavailable routes while keeping pages/categories/previews", async () => {
    registerProduct("live-tee", "01LIVE");
    registerProduct("hidden-tee", "01HIDDEN");
    registerProduct("mismatch-tee", "01MISMATCH");
    registerProduct("error-tee", "01ERR");
    registerProduct("slow-tee", "01SLOW");
    registerProduct("boxy-tee-preview", "01PREVIEW");

    const { runtime } = makeCommerceRuntime(async (_route, url) => {
      const pageId = url.searchParams.get("pageId");
      if (pageId === "01LIVE") return { success: true, data: validCommercePayload("item-live", "01LIVE") };
      if (pageId === "01HIDDEN") return { success: true, data: null };
      if (pageId === "01MISMATCH") return { success: true, data: validCommercePayload("item-other", "01OTHER") };
      if (pageId === "01ERR") return { success: false };
      if (pageId === "01SLOW") {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
        return { success: true, data: validCommercePayload("item-slow", "01SLOW") };
      }
      return { success: true, data: null };
    });

    const verifier = createOptionACommerceVerifier({ callTimeoutMs: 25, batchTimeoutMs: 200 });
    const diagnostics: SearchVisibilityDiagnostics[] = [];
    const hits = [
      { collection: "products", id: "01LIVE", slug: "live-tee" },
      { collection: "products", id: "01HIDDEN", slug: "hidden-tee" },
      { collection: "products", id: "01MISMATCH", slug: "mismatch-tee" },
      { collection: "products", id: "01ERR", slug: "error-tee" },
      { collection: "products", id: "01SLOW", slug: "slow-tee" },
      { collection: "products", id: "01MISSING", slug: "missing-tee" },
      { collection: "products", id: "01PREVIEW", slug: "boxy-tee-preview" },
      { collection: "categories", id: "01CAT", slug: "tees" },
      { collection: "pages", id: "01PAGE", slug: "shipping" },
    ];

    const kept = await filterStorefrontSearchCandidates(
      hits,
      { runtime, request: new Request("https://shop.example.test/search?q=tee") },
      { verifier, onDiagnostics: (d) => diagnostics.push(d) },
    );

    expect(kept.map((h) => h.slug)).toEqual(["live-tee", "boxy-tee-preview", "tees", "shipping"]);
    expect(diagnostics[0]).toEqual({
      hidden: 1,
      validationRejected: 1,
      unavailable: 3,
      budgetDropped: 0,
    });

    // When Commerce item route metadata is unavailable, Commerce-linked products fail closed without dispatch.
    const blockedRuntime = {
      getPluginRouteMeta: vi.fn(() => ({ public: false, methods: ["GET"] })),
      handlePublicPluginApiRoute: vi.fn(),
    };
    const blocked = await filterStorefrontSearchCandidates(
      [{ collection: "products", id: "01LIVE", slug: "live-tee" }, { collection: "pages", id: "01PAGE", slug: "shipping" }],
      { runtime: blockedRuntime, request: new Request("https://shop.example.test/search?q=tee") },
    );
    expect(blocked.map((h) => h.slug)).toEqual(["shipping"]);
    expect(blockedRuntime.handlePublicPluginApiRoute).not.toHaveBeenCalled();
  });

  it("preserves untouched nextCursor when an entire API page filters empty (D10)", async () => {
    registerProduct("hidden-tee", "01HIDDEN");
    const { runtime } = makeCommerceRuntime(async () => ({ success: true, data: null }));
    const response = Response.json({
      success: true,
      data: {
        items: [{ collection: "products", id: "01HIDDEN", slug: "hidden-tee" }],
        nextCursor: "cursor-page-2",
        total: 42,
      },
    });
    const filtered = await filterPublicSearchApiResponse(response, {
      runtime,
      request: new Request("https://shop.example.test/_emdash/api/search?q=tee"),
    });
    expect(filtered.status).toBe(200);
    expect(filtered.headers.get("cache-control")).toBe("private, no-store");
    await expect(filtered.json()).resolves.toEqual({
      success: true,
      data: {
        items: [],
        nextCursor: "cursor-page-2",
      },
    });
  });

  it("allows custom pluggable verifiers (e.g., future Option C batch verifier) behind CommerceVisibilityVerifier", async () => {
    registerProduct("live-tee", "01LIVE");
    registerProduct("hidden-tee", "01HIDDEN");
    const batchVerifier = {
      kind: "option-c" as const,
      verifyPages: vi.fn(async (pageIds: readonly string[]) => {
        expect(pageIds).toEqual(["01LIVE", "01HIDDEN"]);
        return new Map([
          ["01LIVE", { status: "visible" as const, itemId: "item-live" }],
          ["01HIDDEN", { status: "hidden" as const }],
        ]);
      }),
    };

    const kept = await filterStorefrontSearchCandidates(
      [
        { collection: "products", id: "01LIVE", slug: "live-tee" },
        { collection: "products", id: "01HIDDEN", slug: "hidden-tee" },
      ],
      { runtime: null, request: new Request("https://shop.example.test/search?q=tee") },
      { verifier: batchVerifier },
    );
    expect(batchVerifier.verifyPages).toHaveBeenCalledTimes(1);
    expect(kept.map((h) => h.slug)).toEqual(["live-tee"]);
  });

  it("fails closed without falling back to raw hits when verifier.verifyPages rejects or hits contain non-object items", async () => {
    registerProduct("live-tee", "01LIVE");
    registerProduct("boxy-tee-preview", "01PREVIEW");
    emdashState.errorEntryKeys.add("01CMSERR");

    const rejectingVerifier = {
      kind: "option-c" as const,
      verifyPages: vi.fn(async () => {
        throw new Error("verifier transport exploded");
      }),
    };

    const diagnostics: SearchVisibilityDiagnostics[] = [];
    const kept = await filterStorefrontSearchCandidates(
      [
        null as unknown as { collection: string; id: string; slug: string },
        { collection: "products", id: "01LIVE", slug: "live-tee" },
        { collection: "products", id: "01CMSERR", slug: "cms-error-tee" },
        { collection: "products", id: "01PREVIEW", slug: "boxy-tee-preview" },
        { collection: "pages", id: "01SHIP", slug: "shipping" },
      ],
      { runtime: null, request: new Request("https://shop.example.test/search?q=tee") },
      { verifier: rejectingVerifier, onDiagnostics: (d) => diagnostics.push(d) },
    );

    expect(kept.map((h) => h.slug)).toEqual(["boxy-tee-preview", "shipping"]);
    expect(diagnostics[0]?.unavailable).toBe(2);

    // Throwing during filterPublicSearchApiResponse (e.g., throwing onDiagnostics) must still fail closed and never leak raw products.
    const upstream = Response.json({
      success: true,
      data: {
        items: [
          null,
          { collection: "products", id: "01LIVE", slug: "live-tee" },
          { collection: "categories", id: "01CAT", slug: "tees" },
          { collection: "pages", id: "01SHIP", slug: "shipping" },
          { collection: "merchandise", id: "01LEGACY", slug: "legacy" },
        ],
        total: 5,
        facets: { products: 1 },
      },
    });
    const filtered = await filterPublicSearchApiResponse(
      upstream,
      { runtime: null, request: new Request("https://shop.example.test/_emdash/api/search?q=tee") },
      {
        verifier: rejectingVerifier,
        onDiagnostics: () => {
          throw new Error("diagnostics sink failed");
        },
      },
    );
    expect(filtered.status).toBe(200);
    expect(filtered.headers.get("cache-control")).toBe("private, no-store");
    await expect(filtered.json()).resolves.toEqual({
      success: true,
      data: {
        items: [
          { collection: "categories", id: "01CAT", slug: "tees" },
          { collection: "pages", id: "01SHIP", slug: "shipping" },
        ],
        total: 2,
      },
    });
  });
});
