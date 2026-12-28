import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { webhook } = vi.hoisted(() => ({ webhook: vi.fn() }));
// Its answers are its own to prove (packages/host); here it is what the Worker lets a notice reach.
vi.mock("@dinkuskit/host", () => ({ createStoreHost: () => ({ webhook, scheduled: () => undefined }) }));

vi.mock("@astrojs/cloudflare/entrypoints/server", () => ({
  default: {
    fetch: vi.fn().mockImplementation(async () => new Response("OK", { status: 200 })),
  },
}));

vi.mock("@emdash-cms/cloudflare/worker", () => ({
  createScheduledHandler: () => () => undefined,
  PluginBridge: class PluginBridge {},
}));

import {
  applySecurityHeaders,
  demoNoIndexEnabled,
  emdashAdminEnabled,
  evaluatePublicBoundary,
  slashlessRedirectPath,
} from "../../starter/src/features/security/public-boundary.js";
import astroEntry from "@astrojs/cloudflare/entrypoints/server";
import worker from "../../starter/src/worker.js";

const astroFetch = astroEntry.fetch as ReturnType<typeof vi.fn>;

describe("public boundary access evaluation", () => {
  it("allows standard storefront shopper GET endpoints", () => {
    expect(evaluatePublicBoundary("GET", "/").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/home").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/cart").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/checkout").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/sitemap.xml").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/sitemap-commerce.xml").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/categories/apparel").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/products/hoodie-black").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/api/guest-cart/snapshot").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/cart.js").allowed).toBe(true);
    expect(evaluatePublicBoundary("POST", "/api/checkout/status").allowed).toBe(false);
  });

  it("allows static assets and public media GET endpoints", () => {
    expect(evaluatePublicBoundary("GET", "/_astro/client.js").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/merch/hoodie.svg").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/images/products/hoodie.svg").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/_emdash/api/media/file/hero.png").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/favicon.ico").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/robots.txt").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/llms.txt").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/llms-full.txt").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/agents.md").allowed).toBe(true);
  });

  it("identifies only scoped slash variants for 301 redirects", () => {
    expect(slashlessRedirectPath("/checkout/")).toBe("/checkout");
    expect(slashlessRedirectPath("/checkout/success/")).toBe("/checkout/success");
    expect(slashlessRedirectPath("/products/hoodie-black/")).toBe("/products/hoodie-black");
    expect(slashlessRedirectPath("/shipping/")).toBe("/shipping");
    expect(slashlessRedirectPath("/returns/")).toBe("/returns");
    expect(slashlessRedirectPath("/feeds/google-merchant.xml/")).toBe("/feeds/google-merchant.xml");
    expect(slashlessRedirectPath("/feeds/meta-catalog.csv/")).toBe("/feeds/meta-catalog.csv");
    expect(slashlessRedirectPath("/feeds/agent-catalog.json/")).toBe("/feeds/agent-catalog.json");
    expect(slashlessRedirectPath("/api/checkout/status/")).toBeUndefined();
    expect(slashlessRedirectPath("/_emdash/admin/")).toBeUndefined();
    expect(evaluatePublicBoundary("GET", "/shipping").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/returns").allowed).toBe(true);
    expect(evaluatePublicBoundary("HEAD", "/feeds/google-merchant.xml").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/feeds/meta-catalog.csv").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/feeds/agent-catalog.json").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/feeds/agent-catalog.json/").allowed).toBe(false);
    expect(evaluatePublicBoundary("POST", "/feeds/agent-catalog.json").status).toBe(405);
    expect(evaluatePublicBoundary("GET", "/shipping/").allowed).toBe(false);
    expect(evaluatePublicBoundary("GET", "/feeds/google-merchant.xml/").allowed).toBe(false);
    expect(evaluatePublicBoundary("POST", "/feeds/google-merchant.xml").status).toBe(405);
    expect(evaluatePublicBoundary("GET", "/checkout").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/checkout/").allowed).toBe(false);
    expect(evaluatePublicBoundary("GET", "/checkout/success").allowed).toBe(true);
  });

  it("allows child sitemap names", () => {
    expect(evaluatePublicBoundary("GET", "/sitemap-a1-collection.xml").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/sitemap-a_collection.xml/").allowed).toBe(false);
  });

  it("allows HEAD requests on public read endpoints", () => {
    expect(evaluatePublicBoundary("HEAD", "/").allowed).toBe(true);
    expect(evaluatePublicBoundary("HEAD", "/cart").allowed).toBe(true);
    expect(evaluatePublicBoundary("HEAD", "/checkout").allowed).toBe(true);
  });

  it("allows only the exact installed guest POST protocol and safe callback reads", () => {
    const base = "/_emdash/api/plugins/r_gshdrqaldna3r7sn/checkout/guest";
    expect(evaluatePublicBoundary("POST", `${base}/prepare`).allowed).toBe(true);
    // Only the store's own code starts a checkout, so Commerce's public start is refused however it is spelled, also
    // where the admin is on and lets the rest of /_emdash/api through.
    for (const start of [`${base}/start`, `${base}/%73tart`, `${base}/%2573tart`, `${base.replace("r_", "%72_")}/start`, `${base}/start/`]) {
      expect(evaluatePublicBoundary("POST", start).status, start).toBe(405);
      expect(evaluatePublicBoundary("POST", start, "", undefined, { DINKUS_EMDASH_ADMIN_ENABLED: "1" }).allowed, start).toBe(false);
    }
    expect(evaluatePublicBoundary("POST", `${base}/cart`).allowed).toBe(true);
    expect(evaluatePublicBoundary("POST", `${base}/status`).allowed).toBe(false);
    expect(evaluatePublicBoundary("GET", `${base}/start`).status).toBe(405);
    expect(evaluatePublicBoundary("GET", "/checkout/success").allowed).toBe(true);
    expect(evaluatePublicBoundary("HEAD", "/checkout").allowed).toBe(true);
    expect(evaluatePublicBoundary("POST", "/cart/").status).toBe(405);
    // The store's own forms post to Shopify's paths (template-cart-real-form-20261113).
    for (const path of ["/checkout", "/cart/add", "/cart/add.js", "/cart/change", "/cart/change.js", "/cart/update", "/cart/update.js", "/cart/stop"]) {
      expect(evaluatePublicBoundary("POST", path).allowed).toBe(true);
    }
    expect(evaluatePublicBoundary("GET", "/cart/add").allowed).toBe(true);
    expect(evaluatePublicBoundary("HEAD", "/cart/add").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/cart/stop").status).toBe(405);
    // The abandoned cart email's link is a plain storefront GET (commerce-abandoned-cart-email-20261122).
    expect(evaluatePublicBoundary("GET", "/cart/c/86cb100a-a24d-40b8-980c-4d2907cde3a3", "?key=d0a86ad0472078253d24c08a370541f8920df8f0b66b1ce8e6287a7cfc78d2de&stop=1").allowed).toBe(true);
    expect(evaluatePublicBoundary("POST", "/cart/c/86cb100a-a24d-40b8-980c-4d2907cde3a3").allowed).toBe(false);
    expect(evaluatePublicBoundary("POST", "/cart/update/").status).toBe(405);
    expect(evaluatePublicBoundary("POST", "/cart.js").status).toBe(405);
    expect(evaluatePublicBoundary("PUT", "/checkout/success/").status).toBe(405);
    expect(evaluatePublicBoundary("DELETE", "/checkout/").status).toBe(405);
    expect(evaluatePublicBoundary("POST", "/checkout/success").status).toBe(405);
    expect(evaluatePublicBoundary("POST", "/_emdash/api/plugins/r_other/checkout/guest/start").status).toBe(405);
    expect(evaluatePublicBoundary("POST", `${base.replace("r_", "%72_")}/cart`).allowed).toBe(true);
    expect(evaluatePublicBoundary("POST", `${base}/%2563art`).allowed).toBe(true);
  });

  it("admits only same-host Commerce image transforms", () => {
    const origin = "https://shop.example.test/shop/hat";
    const href = encodeURIComponent("https://shop.example.test/_emdash/api/media/file/01HAT.png");
    const search = `?href=${href}&w=300&f=webp`;
    expect(evaluatePublicBoundary("GET", "/_image", search, origin).allowed).toBe(true);
    expect(evaluatePublicBoundary("HEAD", "/_image", search, origin).allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/_image", search).status).toBe(404);
    expect(evaluatePublicBoundary("POST", "/_image", search, origin).status).toBe(405);
    const foreign = encodeURIComponent("https://evil.example/_emdash/api/media/file/01HAT.png");
    expect(evaluatePublicBoundary("GET", "/_image", `?href=${foreign}&w=300&f=webp`, origin).status).toBe(404);
    expect(evaluatePublicBoundary("GET", "/_image", `?href=${href}&w=9000&f=webp`, origin).status).toBe(404);
    expect(evaluatePublicBoundary("GET", "/_image", `?href=${href}&w=300&f=png`, origin).status).toBe(404);
    expect(evaluatePublicBoundary("GET", "/_image", `?href=${href}&w=300&f=webp&q=1`, origin).status).toBe(404);
  });

  // template-cms-pages-and-redirects-20261027: plain storefront addresses reach
  // the site, which serves CMS pages and EmDash redirects or answers not found.
  it("lets plain storefront addresses reach the site", () => {
    for (const path of ["/about-us", "/setup-guide", "/products/badminton-set", "/product/runtz", "/product-category/seeds", "/shop/DEMO-HOSTED-SHIRT", "/admin", "/admin/settings", "/blog/2024/01/post", "/sitemap-a.xml/extra"]) {
      expect(evaluatePublicBoundary("GET", path), path).toEqual({ allowed: true, status: 200 });
      expect(evaluatePublicBoundary("HEAD", path).allowed, path).toBe(true);
    }
    expect(evaluatePublicBoundary("GET", "/search", "?q=badminton%20setup").allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/cart", "?next=admin").allowed).toBe(true);
    expect(slashlessRedirectPath("/product/runtz/")).toBe("/product/runtz");
    expect(slashlessRedirectPath("/about-us/")).toBe("/about-us");
  });

  it("keeps the API namespaces and odd addresses on the allowlist", () => {
    for (const path of ["/_emdash/api/content/pages/home", "/_emdash/anything", "/_internal", "/.env", "/.well-known/security.txt", "/about us", "/about%20us", "/caf%C3%A9", "/api", "/api/unknown-handler", "/__scheduled"]) {
      expect(evaluatePublicBoundary("GET", path).allowed, path).toBe(false);
    }
    expect(evaluatePublicBoundary("POST", "/about-us").status).toBe(405);
    expect(evaluatePublicBoundary("PUT", "/product/runtz").status).toBe(405);
  });

  it("denies unknown API routes with 404", () => {
    const apiOther = evaluatePublicBoundary("GET", "/api/unknown-handler");
    expect(apiOther.allowed).toBe(false);
    expect(apiOther.status).toBe(404);
  });

  it("denies mutations and POST requests on public read-only host with 405", () => {
    const postSnapshot = evaluatePublicBoundary("POST", "/api/guest-cart/snapshot");
    expect(postSnapshot.allowed).toBe(false);
    expect(postSnapshot.status).toBe(405);

    const postRoot = evaluatePublicBoundary("POST", "/");
    expect(postRoot.allowed).toBe(false);
    expect(postRoot.status).toBe(405);

    const putCart = evaluatePublicBoundary("PUT", "/cart");
    expect(putCart.allowed).toBe(false);
    expect(putCart.status).toBe(405);

    const patchProduct = evaluatePublicBoundary("PATCH", "/products/hoodie-black");
    expect(patchProduct.allowed).toBe(false);
    expect(patchProduct.status).toBe(405);

    const deleteProduct = evaluatePublicBoundary("DELETE", "/products/hoodie-black");
    expect(deleteProduct.allowed).toBe(false);
    expect(deleteProduct.status).toBe(405);
  });

  it("lets a payment provider's notice in at its exact address, as a POST", () => {
    for (const path of ["/webhooks/payments/stripe", "/webhooks/payments/authorize-net"]) {
      expect(evaluatePublicBoundary("POST", path).allowed).toBe(true);
      for (const method of ["GET", "HEAD", "PUT", "OPTIONS"]) expect(evaluatePublicBoundary(method, path).status).toBe(405);
      for (const other of [`${path}/`, `${path}/x`, path.replace("payments", "%70ayments"), path.replace("/payments", "//payments"), "/webhooks/payments/paypal"]) {
        expect(evaluatePublicBoundary("POST", other).allowed, other).toBe(false);
      }
      expect(evaluatePublicBoundary("POST", path, "?next=dev-bypass").status).toBe(403);
    }
  });

  it("opens the pay page for reading and exact POST submissions, and the owner's health check only with the admin", () => {
    expect(evaluatePublicBoundary("GET", "/checkout/pay").allowed).toBe(true);
    expect(evaluatePublicBoundary("POST", "/checkout/pay").allowed).toBe(true);
    for (const method of ["PUT", "PATCH", "DELETE"]) expect(evaluatePublicBoundary(method, "/checkout/pay").status).toBe(405);
    expect(evaluatePublicBoundary("POST", "/checkout/pay/").allowed).toBe(false);
    expect(evaluatePublicBoundary("GET", "/_emdash/api/dinkus/health").allowed).toBe(false);
    expect(evaluatePublicBoundary("GET", "/_emdash/api/dinkus/health", "", undefined, { DINKUS_EMDASH_ADMIN_ENABLED: "1" }).allowed).toBe(true);
    expect(slashlessRedirectPath("/checkout/pay/")).toBe("/checkout/pay");
  });

  it("denies unsupported HTTP methods with 405", () => {
    const optionsCheck = evaluatePublicBoundary("OPTIONS", "/");
    expect(optionsCheck.allowed).toBe(false);
    expect(optionsCheck.status).toBe(405);
  });

  it("denies administrative endpoints with 403", () => {
    expect(evaluatePublicBoundary("GET", "/_emdash/admin/settings").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/_EMDASH/ADMIN").status).toBe(403);

    const emdashAdmin = evaluatePublicBoundary("GET", "/_emdash/admin");
    expect(emdashAdmin.allowed).toBe(false);
    expect(emdashAdmin.status).toBe(403);
  });

  it("denies setup, auth, schema, and proof endpoints with 403", () => {
    expect(evaluatePublicBoundary("GET", "/_emdash/api/setup").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/_emdash/api/setup/status").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/api/setup").allowed).toBe(false);
    expect(evaluatePublicBoundary("GET", "/_emdash/api/auth").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/api/auth").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/_emdash/api/schema").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/api/proof/stock").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/api/proof/unmanaged-availability").status).toBe(403);
    const scheduled = evaluatePublicBoundary("GET", "/__scheduled");
    expect(scheduled.allowed).toBe(false);
    expect(scheduled.status).toBe(404);
    expect(evaluatePublicBoundary("POST", "/__scheduled").allowed).toBe(false);
  });

  it("keeps EmDash admin and auth routes blocked unless explicitly enabled", () => {
    expect(emdashAdminEnabled({})).toBe(false);
    expect(evaluatePublicBoundary("GET", "/_emdash/admin", "", undefined, {}).status).toBe(403);
    expect(evaluatePublicBoundary("POST", "/_emdash/api/auth/sign-in", "", undefined, {}).status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/_emdash/api/content/pages/home", "", undefined, {}).status).toBe(404);
  });

  it("passes EmDash admin and auth routes when explicitly enabled", () => {
    const env = { DINKUS_EMDASH_ADMIN_ENABLED: "1" };
    expect(emdashAdminEnabled(env)).toBe(true);
    expect(evaluatePublicBoundary("GET", "/_emdash/admin", "", undefined, env).allowed).toBe(true);
    expect(evaluatePublicBoundary("GET", "/_emdash/api/auth/sign-in", "", undefined, env).allowed).toBe(true);
    expect(evaluatePublicBoundary("POST", "/_emdash/api/auth/sign-in", "", undefined, env).allowed).toBe(true);
    expect(evaluatePublicBoundary("POST", "/_emdash/api/content/pages/home", "", undefined, env).allowed).toBe(true);
  });

  it("keeps encoded EmDash admin and API prefixes blocked when enabled", () => {
    const env = { DINKUS_EMDASH_ADMIN_ENABLED: "1" };
    expect(evaluatePublicBoundary("GET", "/%5femdash/admin", "", undefined, env).status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/%5Femdash/api/content", "", undefined, env).allowed).toBe(false);
    expect(evaluatePublicBoundary("POST", "/%5femdash/api/content/pages/home", "", undefined, env).allowed).toBe(false);
    expect(evaluatePublicBoundary("GET", "/%255femdash/admin", "", undefined, env).status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/_emdash/%61dmin", "", undefined, env).status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/_EMDASH/admin", "", undefined, env).status).toBe(403);
  });

  it("denies dev-bypass in path or query with 403", () => {
    expect(evaluatePublicBoundary("GET", "/_emdash/api/setup/dev-bypass").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/", "?dev-bypass=1").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/shop/DEMO-HOSTED-SHIRT", "?dev-bypass=true").status).toBe(403);
  });

  it("denies path traversal and percent-encoded attacks with 403", () => {
    expect(evaluatePublicBoundary("GET", "/shop/..").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/shop/../admin").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/shop/%2e%2e/admin").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/%5femdash/%61dmin").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/%255f%2565mdash/admin").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/%61dmin").allowed).toBe(false);
    expect(evaluatePublicBoundary("GET", "/products/test%00").status).toBe(403);
    expect(evaluatePublicBoundary("GET", "/cart", "?target=%2e%2e/admin").status).toBe(403);
  });

  it("applies standard security headers", () => {
    const headers = new Headers();
    applySecurityHeaders(headers, { DINKUS_STOREFRONT_PROFILE: "proof" });
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("X-Frame-Options")).toBe("DENY");
    expect(headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=()");
  });

  it("leaves a store's search visibility to Go live and keeps the proof storefront noindex", () => {
    // template-site-visibility-20261122: staging is the store's noindex (starter/src/features/site-visibility).
    const shipping = new Headers();
    applySecurityHeaders(shipping, { DINKUS_STOREFRONT_PROFILE: "shipping" });
    expect(shipping.get("X-Robots-Tag")).toBeNull();
    expect(demoNoIndexEnabled({ DINKUS_STOREFRONT_PROFILE: "shipping" })).toBe(false);
    expect(demoNoIndexEnabled({})).toBe(false);
    // The retired launch switch no longer changes anything.
    expect(demoNoIndexEnabled({ DINKUS_LAUNCH_INDEXABLE: "0" })).toBe(false);
    expect(demoNoIndexEnabled({ DINKUS_STOREFRONT_PROFILE: "proof" })).toBe(true);
    expect(demoNoIndexEnabled({ DINKUS_STOREFRONT_PROFILE: "development" })).toBe(true);
    expect(demoNoIndexEnabled({ DINKUS_PROOF_MODE: "1" })).toBe(true);
  });
});

describe("worker boundary handler", () => {
  const dummyCtx = {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  };

  it("fails closed with 503 when RATE_LIMITER binding is missing", async () => {
    const request = new Request("http://demo.dinkuskit.com/", {
      headers: { "cf-connecting-ip": "198.51.100.1" },
    });
    const res = await worker.fetch(request, {}, dummyCtx);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toMatch(/Rate limiter service unavailable/);
  });

  it("fails closed with 503 when cf-connecting-ip is missing", async () => {
    const limiter = { limit: vi.fn() };
    const request = new Request("http://demo.dinkuskit.com/", {
      headers: { "x-forwarded-for": "198.51.100.1" }, // untrusted header must NOT be used
    });
    const res = await worker.fetch(request, { RATE_LIMITER: limiter }, dummyCtx);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toMatch(/Client IP/);
    expect(limiter.limit).not.toHaveBeenCalled();
  });

  it("fails closed with 503 when rate limiter throws an error", async () => {
    const limiter = {
      limit: vi.fn().mockRejectedValue(new Error("Rate limiter backend down")),
    };
    const request = new Request("http://demo.dinkuskit.com/", {
      headers: { "cf-connecting-ip": "198.51.100.1" },
    });
    const res = await worker.fetch(request, { RATE_LIMITER: limiter }, dummyCtx);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toMatch(/Rate limiter failure/);
  });

  it("fails closed with 503 when rate limiter returns a malformed response", async () => {
    const limiter = {
      limit: vi.fn().mockResolvedValue(null as unknown as { success: boolean }),
    };
    const request = new Request("http://demo.dinkuskit.com/", {
      headers: { "cf-connecting-ip": "198.51.100.1" },
    });
    const res = await worker.fetch(request, { RATE_LIMITER: limiter }, dummyCtx);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toMatch(/Rate limiter malformed/);
  });

  it("returns 429 Too Many Requests with Retry-After when rate limit is exceeded", async () => {
    const limiter = {
      limit: vi.fn().mockResolvedValue({ success: false }),
    };
    const request = new Request("http://demo.dinkuskit.com/", {
      headers: { "cf-connecting-ip": "198.51.100.42" },
    });
    const res = await worker.fetch(request, { RATE_LIMITER: limiter }, dummyCtx);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(limiter.limit).toHaveBeenCalledWith({ key: "demo:public:198.51.100.42" });
  });

  it("hands payment notices to the store's own code, counted apart from shoppers and never to Astro", async () => {
    astroFetch.mockClear();
    webhook.mockReset().mockImplementation(async (request: Request) => (new URL(request.url).pathname.startsWith("/webhooks/") ? new Response(null, { status: 200 }) : null));
    const limiter = { limit: vi.fn().mockResolvedValue({ success: true }) }, env = { RATE_LIMITER: limiter };
    const send = (path: string, method = "POST", to: { RATE_LIMITER?: typeof limiter } = env) => worker.fetch(new Request(`https://shop.test${path}`, { method, headers: { "cf-connecting-ip": "198.51.100.7" } }), to, dummyCtx);

    const answer = await send("/webhooks/payments/stripe");
    expect([answer.status, answer.headers.get("X-Content-Type-Options"), answer.headers.get("X-Robots-Tag")]).toEqual([200, "nosniff", "noindex, nofollow"]);
    await send("/webhooks/payments/authorize-net");
    expect(webhook.mock.calls.map(([request, , ctx]) => [new URL(request.url).pathname, ctx === dummyCtx])).toEqual([["/webhooks/payments/stripe", true], ["/webhooks/payments/authorize-net", true]]);
    await send("/cart", "GET");
    expect(limiter.limit.mock.calls.map(([{ key }]) => key)).toEqual(["webhook:stripe:198.51.100.7", "webhook:authorize-net:198.51.100.7", "demo:public:198.51.100.7"]);
    expect(astroFetch).toHaveBeenCalledTimes(1);

    // Refused before the store's code sees them.
    webhook.mockClear();
    expect((await send("/webhooks/payments/stripe", "GET")).status).toBe(405);
    expect((await send("/webhooks/payments/%73tripe")).status).toBe(405);
    limiter.limit.mockResolvedValue({ success: false });
    expect((await send("/webhooks/payments/stripe")).status).toBe(429);
    expect((await send("/webhooks/payments/stripe", "POST", {})).status).toBe(503);
    expect(webhook).not.toHaveBeenCalled();
    webhook.mockReset();
  });

  it("does not call the framework for encoded, unknown, or mutation targets", async () => {
    astroFetch.mockClear();
    const limiter = { limit: vi.fn().mockResolvedValue({ success: true }) };
    const headers = { "cf-connecting-ip": "198.51.100.1" };
    const encoded = await worker.fetch(
      new Request("http://demo.dinkuskit.com/%2561dmin", { headers }),
      { RATE_LIMITER: limiter },
      dummyCtx,
    );
    const unknown = await worker.fetch(
      new Request("http://demo.dinkuskit.com/api/not-a-route", { headers }),
      { RATE_LIMITER: limiter },
      dummyCtx,
    );
    const mutation = await worker.fetch(
      new Request("http://demo.dinkuskit.com/cart", { method: "POST", headers }),
      { RATE_LIMITER: limiter },
      dummyCtx,
    );
    expect(encoded.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(mutation.status).toBe(405);
    expect(astroFetch).not.toHaveBeenCalled();
  });

  it("denies traversal attack before framework decoding", async () => {
    const limiter = {
      limit: vi.fn().mockResolvedValue({ success: true }),
    };
    // URL parsing folds the encoded dots, so this arrives as /_emdash/admin.
    const request = new Request("http://demo.dinkuskit.com/shop/%2e%2e/_emdash/admin", {
      headers: { "cf-connecting-ip": "198.51.100.1" },
    });
    const res = await worker.fetch(request, { RATE_LIMITER: limiter }, dummyCtx);
    expect(res.status).toBe(403);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("denies mutation methods before framework handler", async () => {
    const limiter = {
      limit: vi.fn().mockResolvedValue({ success: true }),
    };
    const request = new Request("http://demo.dinkuskit.com/api/guest-cart/snapshot", {
      method: "POST",
      headers: { "cf-connecting-ip": "198.51.100.1" },
    });
    const res = await worker.fetch(request, { RATE_LIMITER: limiter }, dummyCtx);
    expect(res.status).toBe(405);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("delegates allowed public GET requests to Astro handler and adds security headers", async () => {
    const limiter = {
      limit: vi.fn().mockResolvedValue({ success: true }),
    };
    const request = new Request("http://demo.dinkuskit.com/categories/apparel", {
      headers: { "cf-connecting-ip": "198.51.100.1" },
    });
    const res = await worker.fetch(request, { RATE_LIMITER: limiter }, dummyCtx);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("delegates EmDash admin requests only when the Worker flag is enabled", async () => {
    astroFetch.mockClear();
    const limiter = { limit: vi.fn().mockResolvedValue({ success: true }) };
    const headers = { "cf-connecting-ip": "198.51.100.1" };
    const res = await worker.fetch(
      new Request("http://demo.dinkuskit.com/_emdash/admin", { headers }),
      { RATE_LIMITER: limiter, DINKUS_EMDASH_ADMIN_ENABLED: "1" },
      dummyCtx,
    );
    expect(res.status).toBe(200);
    expect(astroFetch).toHaveBeenCalledTimes(1);
  });

  it("hands CMS page and old WooCommerce addresses to the site", async () => {
    astroFetch.mockClear();
    const limiter = { limit: vi.fn().mockResolvedValue({ success: true }) };
    const headers = { "cf-connecting-ip": "198.51.100.1" };
    for (const path of ["/about-us", "/product/runtz", "/setup-guide"]) {
      const res = await worker.fetch(new Request(`http://demo.dinkuskit.com${path}`, { headers }), { RATE_LIMITER: limiter }, dummyCtx);
      expect(res.status, path).toBe(200);
    }
    expect(astroFetch).toHaveBeenCalledTimes(3);
    const slashed = await worker.fetch(new Request("http://demo.dinkuskit.com/product/runtz/", { headers }), { RATE_LIMITER: limiter }, dummyCtx);
    expect(slashed.status).toBe(301);
    expect(slashed.headers.get("location")).toBe("http://demo.dinkuskit.com/product/runtz");
  });

  it("temporarily redirects /cart/ before the Cloudflare route allowlist", async () => {
    astroFetch.mockClear();
    const limiter = { limit: vi.fn().mockResolvedValue({ success: true }) };
    const request = new Request("http://demo.dinkuskit.com/cart/?from=bookmark", {
      headers: { "cf-connecting-ip": "198.51.100.1" },
    });
    const res = await worker.fetch(request, { RATE_LIMITER: limiter }, dummyCtx);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://demo.dinkuskit.com/cart?from=bookmark");
    expect(astroFetch).not.toHaveBeenCalled();
  });

  it("asks search engines to skip every answer the Worker makes itself, on a merchant store too", async () => {
    const limiter = { limit: vi.fn().mockResolvedValue({ success: true }) };
    const headers = { "cf-connecting-ip": "198.51.100.1" };
    // No storefront profile: a merchant store, whose pages follow EmDash's Go live instead.
    const env = { RATE_LIMITER: limiter, DINKUS_STOREFRONT_PROFILE: "shipping" };
    for (const [path, status] of [["/cart/", 302], ["/products/hoodie-black/", 301], ["/checkout/", 301]] as const) {
      const res = await worker.fetch(new Request(`http://store.test${path}`, { headers }), env, dummyCtx);
      expect(res.status, path).toBe(status);
      expect(res.headers.get("X-Robots-Tag"), path).toBe("noindex, nofollow");
    }
    const refused = await worker.fetch(new Request("http://store.test/cart/", { method: "POST", headers }), env, dummyCtx);
    expect(refused.status).toBe(405);
    expect(refused.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });

  it("permanently redirects scoped non-cart slash variants before the route allowlist", async () => {
    const limiter = { limit: vi.fn().mockResolvedValue({ success: true }) };
    const headers = { "cf-connecting-ip": "198.51.100.1" };
    for (const [from, to] of [
      ["/checkout/", "/checkout"],
      ["/checkout/success/", "/checkout/success"],
      ["/products/hoodie-black/", "/products/hoodie-black"],
    ]) {
      const res = await worker.fetch(new Request(`http://demo.dinkuskit.com${from}`, { headers }), { RATE_LIMITER: limiter }, dummyCtx);
      expect(res.status).toBe(301);
      expect(new URL(res.headers.get("location")!, "http://demo.dinkuskit.com").pathname).toBe(to);
    }
  });

  it("keeps non-read methods on /cart/ behind the route allowlist", async () => {
    astroFetch.mockClear();
    const limiter = { limit: vi.fn().mockResolvedValue({ success: true }) };
    const request = new Request("http://demo.dinkuskit.com/cart/", {
      method: "POST",
      headers: { "cf-connecting-ip": "198.51.100.1" },
    });
    const res = await worker.fetch(request, { RATE_LIMITER: limiter }, dummyCtx);
    expect(res.status).toBe(405);
    expect(astroFetch).not.toHaveBeenCalled();
  });

  it("reads the proof noindex policy from the Worker env binding", () => {
    const headers = new Headers();
    applySecurityHeaders(headers, { DINKUS_STOREFRONT_PROFILE: "proof" });
    expect(headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });

  it("keeps a noindex the store already set on the response", async () => {
    // The storefront middleware sets staging's noindex; the Worker's own headers never remove it.
    astroFetch.mockClear();
    astroFetch.mockResolvedValueOnce(new Response("<p>Shop</p>", { headers: { "X-Robots-Tag": "noindex, nofollow" } }));
    const limiter = { limit: vi.fn().mockResolvedValue({ success: true }) };
    const request = new Request("http://demo.dinkuskit.com/", { headers: { "cf-connecting-ip": "198.51.100.1" } });
    const res = await worker.fetch(request, { RATE_LIMITER: limiter, DINKUS_STOREFRONT_PROFILE: "shipping" }, dummyCtx);
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
  });

  // Old WooCommerce links end in a slash: the Worker answers with the site's own redirect, in one hop.
  describe("an old address with a trailing slash", () => {
    const limiter = { limit: vi.fn().mockResolvedValue({ success: true }) };
    const env = { RATE_LIMITER: limiter, DINKUS_STOREFRONT_PROFILE: "shipping" };
    const ask = (path: string, init: RequestInit = {}) => worker.fetch(
      new Request(`http://store.test${path}`, { ...init, headers: { "cf-connecting-ip": "198.51.100.1" } }), env, dummyCtx);
    const askedPaths = () => astroFetch.mock.calls.map(([request]) => {
      const url = new URL((request as Request).url);
      return url.pathname + url.search;
    });
    const expectWorkerHeaders = (res: Response) => {
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      expect(res.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
      expect(res.headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=()");
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    };
    // The site as the starter ships it: starter/seed/seed.json's two WooCommerce rules, every other address a page.
    const site = async (request: Request) => {
      const { pathname } = new URL(request.url);
      const moved = /^\/(product|product-category)\/([^/]+)$/u.exec(pathname);
      if (!moved) return new Response("page", { status: 200 });
      return new Response(null, { status: 301, headers: { Location: `/${moved[1] === "product" ? "products" : "categories"}/${moved[2]}` } });
    };

    beforeEach(() => { astroFetch.mockClear(); astroFetch.mockImplementation(site); dummyCtx.waitUntil.mockClear(); limiter.limit.mockClear(); });
    afterAll(() => { astroFetch.mockImplementation(async () => new Response("OK", { status: 200 })); });

    it("reaches its product or category in one 301 with the security headers", async () => {
      for (const [from, to] of [["/product/x/", "/products/x"], ["/product-category/x/", "/categories/x"]] as const) {
        for (const method of ["GET", "HEAD"]) {
          const res = await ask(from, { method });
          expect(res.status, from).toBe(301);
          expect(res.headers.get("location"), from).toBe(to);
          expectWorkerHeaders(res);
        }
      }
      expect(askedPaths()).toEqual(["/product/x", "/product/x", "/product-category/x", "/product-category/x"]);
      expect(limiter.limit).toHaveBeenCalledTimes(4);
    });

    it("keeps each redirect rule's own status", async () => {
      for (const status of [301, 302, 307, 308]) {
        astroFetch.mockResolvedValueOnce(new Response(null, { status, headers: { Location: "/categories/sale" } }));
        const res = await ask("/old-sale/");
        expect(res.status).toBe(status);
        expect(res.headers.get("location")).toBe("/categories/sale");
      }
    });

    it("only drops the slash when no rule answers, keeping the query and letting the unused page finish", async () => {
      for (const status of [200, 303, 404, 410, 500]) {
        astroFetch.mockClear();
        dummyCtx.waitUntil.mockClear();
        const page = new Response("page", { status });
        astroFetch.mockResolvedValueOnce(page);
        const res = await ask("/about-us/?utm_source=mail");
        expect(res.status, String(status)).toBe(301);
        expect(res.headers.get("location")).toBe("http://store.test/about-us?utm_source=mail");
        expectWorkerHeaders(res);
        expect(askedPaths()).toEqual(["/about-us?utm_source=mail"]);
        expect(dummyCtx.waitUntil).toHaveBeenCalledTimes(1);
        await dummyCtx.waitUntil.mock.calls[0]![0];
        expect(page.bodyUsed).toBe(true);
      }
    });

    it("still drops the slash when the site fails", async () => {
      astroFetch.mockRejectedValueOnce(new Error("render failed"));
      const res = await ask("/about-us/");
      expect(res.status).toBe(301);
      expect(res.headers.get("location")).toBe("http://store.test/about-us");
    });

    it("never opens a cart or checkout address just to look for a rule", async () => {
      for (const path of ["/checkout/", "/checkout/success/", "/cart/c/86cb100a-a24d-40b8-980c-4d2907cde3a3/?key=secret"]) {
        const res = await ask(path);
        expect(res.status, path).toBe(301);
        expect(res.headers.get("location"), path).toBe(`http://store.test${path.replace(/\/(?=\?|$)/u, "")}`);
      }
      expect(astroFetch).not.toHaveBeenCalled();
    });

    it("never hands the site an address or method the boundary refuses", async () => {
      // Refused without its slash too, so the site is not asked; the client is sent on to the refusal as before.
      for (const path of ["/product/x/?dev-bypass=1", "/products/test%00/", "/products/a%2Fb/"]) {
        expect((await ask(path)).status, path).toBe(301);
      }
      for (const [path, status] of [["/product/caf%C3%A9/", 404], ["/_emdash/admin/", 403], ["/api/unknown/", 404]] as const) {
        expect((await ask(path)).status, path).toBe(status);
      }
      expect((await ask("/product/x/", { method: "POST" })).status).toBe(405);
      expect(astroFetch).not.toHaveBeenCalled();
    });
  });
});
