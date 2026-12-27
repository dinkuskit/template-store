import { globSync, readFileSync } from "node:fs";
import type { APIContext } from "astro";
import { OptionsRepository } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { staging, later } = vi.hoisted(() => ({ staging: vi.fn(async () => false), later: { work: Promise.resolve(), failed: vi.fn() } }));
// EmDash runs this work once the answer is out, and logs what it throws. Here the test waits for it.
vi.mock("emdash", async (original) => ({
  ...await original<typeof import("emdash")>(), after: (work: () => Promise<void>) => { later.work = work().catch(later.failed); },
}));
vi.mock("astro:middleware", () => ({ defineMiddleware: (handler: unknown) => handler }));
vi.mock("@dinkuskit/host", async (original) => ({
  ...await original<typeof import("@dinkuskit/host")>(), createStoreHost: () => ({ webhook: async () => null, scheduled: () => undefined }),
}));
vi.mock("@astrojs/cloudflare/entrypoints/server", () => ({ default: { fetch: vi.fn() } }));
vi.mock("@emdash-cms/cloudflare/worker", () => ({ createScheduledHandler: () => () => undefined, PluginBridge: class PluginBridge {} }));
vi.mock("../../starter/src/features/site-visibility/index.js", async (original) => ({
  ...await original<typeof import("../../starter/src/features/site-visibility/index.js")>(), siteIsStaging: staging,
}));

import astroEntry from "@astrojs/cloudflare/entrypoints/server";
import { CATALOG_SHOWN_OPTION, clearPagesWhenCatalogChanged, offerSharedPage } from "../../starter/src/features/page-caching/index.js";
import { PRIVATE_PAGE, SHARED_BROWSER_PAGE, SHARED_EDGE_PAGE, isPrivateLabel, settleEdgeCaching } from "../../starter/src/features/page-caching/labels.js";
import { providePlaygroundStore } from "../../apps/playground/src/features/playground/store-services.js";
import { onRequest } from "../../starter/src/middleware.js";
import worker from "../../starter/src/worker.js";

const SHOP = "https://shop.example";
const astro = astroEntry.fetch as unknown as ReturnType<typeof vi.fn>;

/** What one request looks like to the middleware; `cache` stands in for Astro's own. */
function visit(request: Request, { locals = {}, setCookies = [] as string[] } = {}) {
  const cache = { enabled: true, set: vi.fn(), invalidate: vi.fn(async (_input: unknown) => undefined) };
  const context = { request, url: new URL(request.url), locals, cache, cookies: { get: () => undefined, headers: () => setCookies.values() } };
  return { context: context as unknown as APIContext, cache };
}

type Page = { status?: number; headers?: Record<string, string>; offered?: boolean; body?: string };
/** A storefront page as the middleware answers it. A page offers itself unless the test says otherwise. */
async function open(path: string, page: Page = {}, init: RequestInit = {}, extra: Parameters<typeof visit>[1] = {}, origin = SHOP) {
  const { context, cache } = visit(new Request(`${origin}${path}`, init), extra);
  const response = await onRequest(context, async () => {
    if (page.offered !== false) offerSharedPage(context.locals);
    return new Response(page.body ?? "<!doctype html><p>Camp mug</p>", { status: page.status ?? 200, headers: { "Content-Type": "text/html", ...page.headers } });
  }) as Response;
  return { response, cache, label: response.headers.get("Cache-Control") };
}

beforeEach(() => {
  vi.stubEnv("EMDASH_SITE_URL", SHOP);
  for (const name of ["DINKUS_STOREFRONT_PROFILE", "DINKUS_PROOF_MODE", "DINKUS_HOSTING_PROFILE", "ASTRO_ADAPTER", "DINKUS_LOCAL_PROOF"]) vi.stubEnv(name, "");
  staging.mockResolvedValue(false);
});
afterEach(() => vi.unstubAllEnvs());

describe("which storefront pages are shared", () => {
  it("shares a whole page at the edge for two minutes while asking browsers to revalidate every time", async () => {
    for (const path of ["/", "/products/camp-mug", "/categories/camp", "/shipping", "/returns", "/about-us"]) {
      const { response, cache, label } = await open(path);
      expect(label, path).toBe("public, max-age=0, must-revalidate");
      expect(response.headers.get("Vary")).toBe("Host, Cookie, Authorization, Cf-Access-Jwt-Assertion");
      expect(cache.set.mock.calls).toEqual([[{ maxAge: 60, swr: 60, tags: expect.arrayContaining(["all", "products", "categories", "pages", "emdash:settings", "emdash:menu:primary", "emdash:menu:footer_account"]) }]]);
    }
    expect((await open("/", {}, { method: "HEAD" })).label).toBe(SHARED_BROWSER_PAGE);
    expect(SHARED_EDGE_PAGE).toBe("public, max-age=60, stale-while-revalidate=60, stale-if-error=0");
    // Cloudflare turns stale-while-revalidate off beside each of these, so must-revalidate stays on browser Cache-Control only.
    expect(SHARED_EDGE_PAGE).not.toMatch(/s-maxage|must-revalidate|proxy-revalidate/u);
  });

  it.each<[string, RequestInit]>([
    ["a cart", { headers: { cookie: "dk_cart=key.secret; dk_cart_count=2" } }],
    ["only a cart count", { headers: { cookie: "dk_cart_count=0" } }],
    ["a theme", { headers: { cookie: "dinkus_theme=dark" } }],
    ["an EmDash sign-in", { headers: { cookie: "astro-session=abc" } }],
    ["edit mode", { headers: { cookie: "emdash-edit-mode=true" } }],
    ["a cookie nobody knows", { headers: { cookie: "x=1" } }],
    ["an empty cookie header", { headers: { cookie: "" } }],
    ["an API token", { headers: { authorization: "Bearer token" } }],
    ["a Cloudflare Access sign-in", { headers: { "cf-access-jwt-assertion": "jwt" } }],
    ["a form", { method: "POST", body: "id=1" }],
  ])("keeps a page private for a visitor with %s", async (_who, init) => {
    for (const path of ["/", "/products/camp-mug", "/categories/camp", "/about-us"]) {
      const { response, cache, label } = await open(path, {}, init);
      expect(label, path).toBe("private, no-store");
      expect(response.headers.has("Vary")).toBe(false);
      expect(cache.set.mock.calls).toEqual([[false]]);
    }
  });

  it.each(["?variant=mug-red", "?_preview=token", "?_edit", "?reviews=cursor", "?utm_source=mail", "?x"])("keeps %s private", async (search) => {
    expect((await open(`/products/camp-mug${search}`)).label).toBe(PRIVATE_PAGE);
  });

  it("shares only the copy drawn for the store's own address, whatever Host a request names", async () => {
    for (const origin of ["https://camp-shop.owner.workers.dev", "http://shop.example", "https://shop.example:8443", "https://evil.example"]) {
      expect((await open("/", {}, {}, {}, origin)).label, origin).toBe(PRIVATE_PAGE);
    }
    for (const address of ["", "not an address", "https://shop.example/store"]) {
      vi.stubEnv("EMDASH_SITE_URL", address);
      expect((await open("/")).label, address).toBe(PRIVATE_PAGE);
    }
  });

  it("keeps an answer private that is not a whole, plain page", async () => {
    const answers: Record<string, Page> = {
      "never offered": { offered: false }, "not found": { status: 404 }, unavailable: { status: 503 }, broken: { status: 500 }, "a redirect": { status: 302 },
      "not a page": { headers: { "Content-Type": "application/json" } }, "sets a cookie": { headers: { "Set-Cookie": "a=1" } },
      "public on its own": { offered: false, headers: { "Cache-Control": "public, max-age=3600" } },
    };
    for (const [what, page] of Object.entries(answers)) expect((await open("/products/camp-mug", page)).label, what).toBe(PRIVATE_PAGE);
    expect((await open("/", {}, {}, { setCookies: ["dk_cart_count=0; Path=/"] })).label).toBe(PRIVATE_PAGE);
  });

  it("shares nothing in staging, in the playground or in a proof store", async () => {
    staging.mockResolvedValue(true);
    const early = await open("/");
    expect([early.label, early.response.headers.get("X-Robots-Tag")]).toEqual([PRIVATE_PAGE, "noindex, nofollow"]);
    staging.mockResolvedValue(false);
    const visitor = { __playgroundDb: {} };
    providePlaygroundStore(visitor);
    expect((await open("/", {}, {}, { locals: visitor })).label).toBe(PRIVATE_PAGE);
    vi.stubEnv("DINKUS_STOREFRONT_PROFILE", "proof");
    expect((await open("/")).label).toBe(PRIVATE_PAGE);
  });

  it("leaves what a cart, checkout or feed already says, and the label of an image or robots.txt", async () => {
    for (const path of ["/cart", "/checkout", "/checkout/success", "/checkout/pay", "/track-order", "/review"]) {
      const { label, cache } = await open(path, { headers: { "Cache-Control": "no-store" } });
      expect(label, path).toBe("no-store");
      expect(cache.set.mock.calls).toEqual([[false]]);
    }
    const robots = await open("/robots.txt", { offered: false, headers: { "Content-Type": "text/plain", "Cache-Control": "public, max-age=86400" } });
    expect([robots.label, robots.cache.set.mock.calls]).toEqual(["public, max-age=86400", []]);
  });
});

it("lets only these pages offer themselves, so a new page stays private until someone decides", () => {
  const offering = globSync("starter/src/pages/**/*.{astro,ts}").filter((file) => /offerSharedPage\(/u.test(readFileSync(file, "utf8"))).sort();
  expect(offering).toEqual([
    "starter/src/pages/[slug].astro", "starter/src/pages/categories/[slug].astro", "starter/src/pages/index.astro",
    "starter/src/pages/products/[id].astro", "starter/src/pages/returns.astro", "starter/src/pages/shipping.astro",
  ]);
  // Each on a condition: a page that could not read its catalog or content must not be the one everybody gets.
  for (const file of offering) expect(readFileSync(file, "utf8"), file).toMatch(/^if \(.+\) offerSharedPage\(Astro\.locals\);$/mu);
});

describe("the Worker's last word", () => {
  const settle = (said: Record<string, string>) => { const headers = new Headers(said); settleEdgeCaching(headers); return Object.fromEntries(headers); };

  it("never lets Astro's edge label overrule a private answer", () => {
    // What the header's own cache hint makes of a cart page when it arrives after the page opted out.
    for (const label of ["no-store", "private, no-store", "private", "max-age=0, No-Store"]) {
      expect(settle({ "Cache-Control": label, "Cloudflare-CDN-Cache-Control": "public", "CDN-Cache-Control": "public, max-age=60", "Cache-Tag": "emdash:settings" }))
        .toEqual({ "cache-control": label, "cloudflare-cdn-cache-control": "no-store" });
    }
  });

  it("takes an answer that says nothing, or sets a cookie, for private", () => {
    expect(settle({})).toEqual({ "cache-control": PRIVATE_PAGE });
    expect(settle({ "Cloudflare-CDN-Cache-Control": "public", "Cache-Tag": "emdash:settings" })).toEqual({ "cache-control": PRIVATE_PAGE, "cloudflare-cdn-cache-control": "no-store" });
    expect(settle({ "Cache-Control": SHARED_BROWSER_PAGE, "Cloudflare-CDN-Cache-Control": "public, max-age=60, stale-while-revalidate=60", "Set-Cookie": "a=1" }))
      .toEqual({ "cache-control": PRIVATE_PAGE, "cloudflare-cdn-cache-control": "no-store", "set-cookie": "a=1" });
  });

  it("splits browser and edge labels for a shared page, and rejects opt-outs or late hints without route sharing", () => {
    expect(settle({ "Cache-Control": SHARED_BROWSER_PAGE, "Cloudflare-CDN-Cache-Control": "public, max-age=60, stale-while-revalidate=60", "Cache-Tag": "all" }))
      .toEqual({ "cache-control": "public, max-age=0, must-revalidate", "cloudflare-cdn-cache-control": "public, max-age=60, stale-while-revalidate=60, stale-if-error=0", "cache-tag": "all" });
    expect(settle({ "Cache-Control": SHARED_BROWSER_PAGE, "Cloudflare-CDN-Cache-Control": SHARED_EDGE_PAGE, "Cache-Tag": "all" }))
      .toEqual({ "cache-control": SHARED_BROWSER_PAGE, "cloudflare-cdn-cache-control": SHARED_EDGE_PAGE, "cache-tag": "all" });
    expect(settle({ "Cache-Control": SHARED_BROWSER_PAGE, "Cloudflare-CDN-Cache-Control": "no-store", "Cache-Tag": "all" }))
      .toEqual({ "cache-control": SHARED_BROWSER_PAGE, "cloudflare-cdn-cache-control": "no-store" });
    expect(settle({ "Cache-Control": SHARED_BROWSER_PAGE, "Cloudflare-CDN-Cache-Control": "public", "Cache-Tag": "emdash:settings" }))
      .toEqual({ "cache-control": SHARED_BROWSER_PAGE, "cloudflare-cdn-cache-control": "no-store" });
  });

  it("keeps an image out of the edge, where a refused purge would leave a deleted one up for a year, and the build's own files as they are", () => {
    expect(settle({ "Cache-Control": "public, max-age=0, must-revalidate", "Cloudflare-CDN-Cache-Control": "public, max-age=31536000", "Cache-Tag": "emdash:media:mug.webp" }))
      .toEqual({ "cache-control": "public, max-age=0, must-revalidate", "cloudflare-cdn-cache-control": "no-store" });
    expect(settle({ "Cache-Control": "public, max-age=31536000, immutable" })).toEqual({ "cache-control": "public, max-age=31536000, immutable" });
  });

  it("labels every answer the Worker makes itself", async () => {
    const env = { RATE_LIMITER: { limit: async () => ({ success: true }) } };
    const ask = (path: string, init: RequestInit = {}, bindings: Record<string, unknown> = env) =>
      worker.fetch(new Request(`${SHOP}${path}`, { headers: { "cf-connecting-ip": "198.51.100.1" }, ...init }), bindings, { waitUntil() {}, passThroughOnException() {} });
    astro.mockResolvedValue(new Response("not found", { status: 404 }));
    const answers = await Promise.all([ask("/api/nope"), ask("/_emdash/api/schema"), ask("/cart", { method: "PUT" }), ask("/about-us/"), ask("/", {}, {}), ask("/", { headers: {} }),
      ask("/", {}, { RATE_LIMITER: { limit: async () => ({ success: false }) } })]);
    expect(answers.map(({ status }) => status)).toEqual([404, 403, 405, 301, 503, 503, 429]);
    for (const { headers } of answers) expect(isPrivateLabel(headers.get("Cache-Control") ?? "")).toBe(true);
  });
});

/**
 * The most careless cache a page could meet: one copy for each path and query, whoever asks and from whichever host. It
 * ignores Vary and cookies and believes only the labels, the edge's before the browser's, as Cloudflare does.
 */
function carelessCache(ask: (request: Request) => Promise<Response>) {
  const kept = new Map<string, string>();
  const handedOn = vi.fn();
  return {
    kept, handedOn,
    async fetch(request: Request) {
      const { pathname, search } = new URL(request.url), key = pathname + search, hit = kept.get(key);
      if (hit !== undefined && request.method === "GET") { handedOn(key); return hit; }
      const response = await ask(request), body = await response.text();
      const label = response.headers.get("Cloudflare-CDN-Cache-Control") ?? response.headers.get("Cache-Control");
      if (request.method === "GET" && response.status === 200 && !(label && isPrivateLabel(label))) kept.set(key, body);
      return body;
    },
  };
}

it("cannot leak one buyer's page to another, even from a page that shows who is looking and offers itself", async () => {
  const env = { RATE_LIMITER: { limit: async () => ({ success: true }) } };
  // The worst page there could be, behind Astro's worst label: a late hint made everything public.
  astro.mockImplementation(async (request: Request) => {
    const { context, cache } = visit(request);
    const response = await onRequest(context, async () => {
      offerSharedPage(context.locals);
      const seen = Object.fromEntries(["cookie", "authorization", "cf-access-jwt-assertion"].map((name) => [name, request.headers.get(name)]));
      return new Response(JSON.stringify({ ...seen, address: request.url }), { headers: { "Content-Type": "text/html" } });
    }) as Response;
    const lastSet = cache.set.mock.calls.at(-1)?.[0];
    if (lastSet && typeof lastSet === "object" && "maxAge" in lastSet) {
      response.headers.set("Cloudflare-CDN-Cache-Control", `public, max-age=${lastSet.maxAge}, stale-while-revalidate=${lastSet.swr}`);
      response.headers.set("Cache-Tag", [...lastSet.tags, "emdash:settings"].join(","));
    } else {
      response.headers.set("Cloudflare-CDN-Cache-Control", "public");
      response.headers.set("Cache-Tag", "emdash:settings");
    }
    return response;
  });
  const strangerResponse = await worker.fetch(new Request(`${SHOP}/`, { headers: { "cf-connecting-ip": "198.51.100.1" } }), env, { waitUntil() {}, passThroughOnException() {} });
  expect(strangerResponse.headers.get("Cache-Control")).toBe(SHARED_BROWSER_PAGE);
  expect(strangerResponse.headers.get("Cloudflare-CDN-Cache-Control")).toBe(SHARED_EDGE_PAGE);
  const cache = carelessCache((request) => worker.fetch(request, env, { waitUntil() {}, passThroughOnException() {} }));
  const visitors: Array<[string, Record<string, string>, string?, string?]> = [
    ["buyer with a cart", { cookie: "dk_cart=SECRET-A" }], ["buyer with another cart", { cookie: "dk_cart=SECRET-B" }], ["owner", { cookie: "astro-session=SECRET-C" }],
    ["agent", { authorization: "Bearer SECRET-D" }], ["staff behind Access", { "cf-access-jwt-assertion": "SECRET-E" }],
    ["poisoner", {}, "https://evil.example"], ["preview link", {}, SHOP, "?_preview=SECRET-F"], ["stranger", {}],
  ];
  const paths = ["/", "/products/camp-mug", "/categories/camp", "/about-us", "/cart", "/checkout"];
  // Every pair of visitors in both orders, on every page.
  for (const path of paths) for (const first of visitors) for (const second of visitors) {
    cache.kept.clear();
    for (const [who, headers, origin = SHOP, search = ""] of [first, second]) {
      const seen = JSON.parse(await cache.fetch(new Request(`${origin}${path}${search}`, { headers: { "cf-connecting-ip": "198.51.100.1", ...headers } }))) as Record<string, string | null>;
      const mine = Object.values(headers)[0];
      for (const value of Object.values(seen)) if (value?.includes("SECRET")) expect([who, value]).toEqual([who, search ? `${SHOP}${path}${search}` : mine]);
    }
    // Whatever was kept, a stranger at the store's own address would have been given the same.
    for (const [key, body] of cache.kept) expect(JSON.parse(body)).toEqual({ cookie: null, authorization: null, "cf-access-jwt-assertion": null, address: `${SHOP}${key}` });
  }
  // It did hand copies on: a stranger's, then the same page to each of the seven visitors whose address has no question mark.
  expect(cache.handedOn).toHaveBeenCalledTimes(paths.length * 7);
});

describe("clearing pages after a change in Commerce", () => {
  const COMMERCE = "/_emdash/api/plugins/r_gshdrqaldna3r7sn/catalog";
  let db: Kysely<never>, price: string, name: string, catalogReads: number;
  beforeEach(async () => {
    db = new Kysely<never>({ dialect: createDialect({ url: ":memory:" }) });
    await runMigrations(db as never);
    price = "1800"; name = "Camp mug"; catalogReads = 0;
  });
  afterEach(() => db.destroy());

  const emdash = () => ({
    db, getPluginRouteMeta: () => ({ public: true, methods: ["GET"] }),
    handlePublicPluginApiRoute: async () => {
      catalogReads += 1;
      return { success: true, data: { products: [{ id: "mug", name, sku: "MUG", price: { currency: "USD", minor: price }, availability: { status: "in-stock", sellable: true, listable: true } }] } };
    },
  });
  /** One admin request that has been answered; returns what was cleared once the work behind it is done. */
  async function write({ path = COMMERCE, method = "POST", locals = { user: { id: "owner" }, emdash: emdash() }, status = 200, enabled = true, purge = async () => undefined as undefined } = {}) {
    const { context, cache } = visit(new Request(`${SHOP}${path}`, { method }), { locals });
    Object.assign(cache, { enabled }); cache.invalidate.mockImplementation(purge);
    later.work = Promise.resolve();
    clearPagesWhenCatalogChanged(context, new Response("{}", { status }));
    await later.work;
    return cache.invalidate.mock.calls.map(([input]) => input);
  }
  const everyPage = [{ tags: ["all"] }];

  it("clears once for each change shoppers can see, and not for a request that changed nothing", async () => {
    expect(await write()).toEqual(everyPage);
    // The admin's screens read with POST too: opening one costs none of the five purges a minute.
    expect(await write()).toEqual([]);
    price = "2000";
    expect(await write({ path: "/_emdash/api/content/products/01PAGE/plugin-extensions/r_gshdrqaldna3r7sn/panel/product" })).toEqual(everyPage);
    expect(await write({ path: "/_emdash/api/mcp" })).toEqual([]);
    price = "1800";
    expect(await write({ path: "/_emdash/api/content/products/01PAGE/publish" })).toEqual(everyPage);
    name = "Trail mug";
    const path = "/_emdash/api/visual-editing/content/products/01PAGE/publish";
    expect(await write({ path })).toEqual(everyPage);
    expect(await write({ path })).toEqual([]);
  });

  it("asks again when a purge failed", async () => {
    expect(await write({ purge: async () => { throw new Error("refused"); } })).toEqual(everyPage);
    expect(await new OptionsRepository(db as never).get(CATALOG_SHOWN_OPTION)).toBeNull();
    expect(await write()).toEqual(everyPage);
    expect(later.failed).toHaveBeenCalledOnce();
  });

  it("does not even read the catalog for a shopper, a read, a refusal, other work, a store without an edge cache or one in staging", async () => {
    for (const quiet of [{ locals: { emdash: emdash() } as never }, { method: "GET" }, { status: 422 }, { path: "/_emdash/api/media" }, { path: "/_emdash/api/content/pages/01PAGE/publish" }, { enabled: false }]) {
      expect(await write(quiet)).toEqual([]);
    }
    staging.mockResolvedValue(true);
    expect(await write()).toEqual([]);
    expect(catalogReads).toBe(0);
  });
});
