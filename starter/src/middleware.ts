import { defineMiddleware } from "astro:middleware";
import {
  PUBLIC_STOREFRONT_SEARCH_COLLECTIONS,
  applySecurityHeaders,
  decodedForms,
  evaluatePublicBoundary,
  isCommercePublicStart,
  isExactGuestCheckoutPath,
  slashlessRedirectPath,
  validatePublicSearchQuery,
} from "./features/security/public-boundary.js";
import { acquireGuestCheckoutAdmission, canDispatchInstalledGuestCheckout } from "./features/guest-cart/checkout-admission.js";
import { isDemoCatalogProfile } from "./features/demo-catalog/demo-products.js";
import { ensureDemoCatalogThroughCommerce } from "./features/demo-catalog/demo-registry-seed.js";
import { provideDemoCatalog } from "./features/demo-catalog/store-services.js";
import {
  INTERIM_SEARCH_LIMIT,
  INTERIM_SUGGEST_LIMIT,
  clampPublicSearchLimit,
  filterPublicSearchApiResponse,
  filterPublicSitemapResponse,
  isProductSitemapPath,
} from "./features/store-shell/index.js";
import { storefrontUpgrader } from "./features/store-shell/storefront-upgrades.js";
import { COMMERCE_REGISTRY_RUNTIME_ID } from "./features/guest-cart/checkout-protocol.js";
import { storedUser, withProductOnSale, type OnSaleRuntime } from "./features/product-on-sale/index.js";
import { clearPagesWhenCatalogChanged, labelPageCaching } from "./features/page-caching/index.js";
import { isStorefrontPath, siteIsStaging, withStagingRobots } from "./features/site-visibility/index.js";
import { storeServices } from "./features/store-host/services.js";

// Puts pages EmDash published on a schedule on sale, at most once a minute per isolate.
// Runs the template's storefront upgrades a store set up from an older seed hasn't run, once per isolate.
const upgradeStorefrontSchema = storefrontUpgrader();
let demoProfileSeeded = false;

const NATIVE_GUEST_CHECKOUT_POST_PATH =
  /^\/_emdash\/api\/plugins\/dinkus-commerce\/checkout\/guest\/(prepare|cart|start)$/;

// While the site is in staging, every storefront response asks search engines to stay away.
// Every storefront response also says whether it may be cached (src/features/page-caching).
export const onRequest = defineMiddleware(async (context, next) => {
  const storefront = isStorefrontPath(context.url.pathname);
  const staging = storefront && await siteIsStaging();
  // storeRequest answers every request with a Response; anything else passes through as it came.
  const response = await storeRequest(context, next);
  if (response instanceof Response) {
    if (storefront) labelPageCaching(context, response, staging);
    else clearPagesWhenCatalogChanged(context, response);
    if (staging) return withStagingRobots(response);
  }
  return response as Response;
});

const storeRequest = defineMiddleware(async (context, next) => {
  let pathForms: string[];
  try {
    pathForms = decodedForms(context.url.pathname);
  } catch {
    const response = Response.json({ error: "Invalid path." }, { status: 403 });
    applySecurityHeaders(response.headers);
    return response;
  }
  if (context.url.pathname === "/cart/") {
    const response = new Response(null, {
      status: 302,
      headers: { Location: new URL("/cart", context.url).href },
    });
    applySecurityHeaders(response.headers);
    return response;
  }
  const slashlessPath = slashlessRedirectPath(context.url.pathname);
  if (
    slashlessPath &&
    (slashlessPath === "/checkout" ||
      slashlessPath === "/checkout/success" ||
      slashlessPath === "/checkout/pay" ||
      slashlessPath === "/account" ||
      slashlessPath === "/track-order" ||
      slashlessPath === "/review" ||
      slashlessPath === "/shipping" ||
      slashlessPath === "/returns" ||
      slashlessPath === "/search" ||
      slashlessPath.startsWith("/feeds/")) &&
    (context.request.method === "GET" || context.request.method === "HEAD")
  ) {
    const response = new Response(null, {
      status: 301,
      headers: {
        Location: new URL(slashlessPath + context.url.search, context.url).href,
        "Cache-Control": "no-store",
      },
    });
    applySecurityHeaders(response.headers);
    return response;
  }
  const isCloudflare =
    process.env.DINKUS_HOSTING_PROFILE === "cloudflare" ||
    process.env.ASTRO_ADAPTER === "cloudflare" ||
    Boolean((context.locals as { runtime?: unknown }).runtime);

  const isProofMode =
    process.env.DINKUS_STOREFRONT_PROFILE === "proof" ||
    process.env.DINKUS_PROOF_MODE === "1";
  // Nothing the request says makes it a demo's: only a middleware that runs before this one can (store-host/services.ts).
  const { isDemoStore, checkoutAdmitted, database } = storeServices.resolve(context.locals);
  if (!isDemoStore && isDemoCatalogProfile()) provideDemoCatalog(context.locals);

  // Publishing a product page puts its Commerce product on sale. Every store runs Commerce's Registry build
  // (template-one-build-registry-20261031).
  const productOnSale = () => {
    const runtime = context.locals.emdash as unknown as OnSaleRuntime | undefined;
    const user = (context.locals as { user?: unknown }).user;
    return {
      request: context.request,
      url: context.url,
      runtime,
      user,
      commercePluginId: COMMERCE_REGISTRY_RUNTIME_ID,
      currentUser: () => (runtime ? storedUser(runtime, user) : Promise.resolve(user)),
    };
  };

  async function checkoutRouteAdmitted(): Promise<boolean> {
    const installed = { runtime: context.locals.emdash, request: context.request };
    // Readiness is advisory for new checkout entry. An existing capability must
    // still reach Commerce's current cart and start checks when the advisory is stale.
    return pathForms.some((path) => path.endsWith("/prepare"))
      ? Boolean(await acquireGuestCheckoutAdmission(installed))
      : canDispatchInstalledGuestCheckout(installed);
  }

  // A demo's middleware has checked this checkout request and answers for what comes back.
  if (checkoutAdmitted) {
    const response = await next();
    applySecurityHeaders(response.headers);
    return response;
  }

  const isSuggestSearchApi = context.url.pathname === "/_emdash/api/search/suggest";
  const isPublicSearchApi =
    context.url.pathname === "/_emdash/api/search" || isSuggestSearchApi;

  // EmDash's own search and sitemap know what is published, not what the shop shows.
  const onlyVisibleProducts = async (response: Response): Promise<Response> => {
    const catalog = { runtime: context.locals.emdash, request: context.request };
    if (isPublicSearchApi) {
      return filterPublicSearchApiResponse(response, catalog, {
        maxProductCandidates: isSuggestSearchApi ? INTERIM_SUGGEST_LIMIT : INTERIM_SEARCH_LIMIT,
      });
    }
    return isProductSitemapPath(context.url.pathname) ? filterPublicSitemapResponse(response, catalog) : response;
  };

  if (context.url.pathname === "/search" || isPublicSearchApi) {
    const searchCheck = validatePublicSearchQuery(context.url.search);
    if (!searchCheck.allowed) {
      const refused = Response.json(
        { error: searchCheck.reason ?? "Forbidden" },
        { status: searchCheck.status },
      );
      applySecurityHeaders(refused.headers);
      return refused;
    }
    if (isPublicSearchApi) {
      if (!context.url.searchParams.has("collections")) {
        context.url.searchParams.set(
          "collections",
          PUBLIC_STOREFRONT_SEARCH_COLLECTIONS.join(","),
        );
      }
      clampPublicSearchLimit(
        context.url.searchParams,
        isSuggestSearchApi ? INTERIM_SUGGEST_LIMIT : INTERIM_SEARCH_LIMIT,
      );
    }
  }

  if (!isDemoStore && context.locals.emdash) {
    // An older store takes the template's newer schema on its own database, D1 or
    // SQLite, as EmDash takes its migrations (template-store-self-upgrade-20261028).
    // A demo visitor's database is seeded fresh, so it needs none.
    await upgradeStorefrontSchema(database, {
      mode: process.env.EMDASH_MIGRATIONS_MODE ?? import.meta.env.EMDASH_MIGRATIONS_MODE,
    });
  }
  const demoSeedRuntime = context.locals.emdash as unknown as Parameters<typeof ensureDemoCatalogThroughCommerce>[0] | undefined;
  if (!isDemoStore && isDemoCatalogProfile() && !demoProfileSeeded && typeof demoSeedRuntime?.handlePluginApiRoute === "function") {
    // The demo store (proof storefront profile) gets the same create-only-if-missing demo catalog, written
    // through the installed Commerce Registry build's own private routes. Those need EmDash's full runtime,
    // which it attaches to a signed-in person's requests (an anonymous visitor's requests carry only the
    // public dispatcher), so the seed runs on the first signed-in request: the setup and sign-in calls every
    // proof run makes first, or the owner opening the admin of a fresh demo. Shipping stores never seed. A
    // fresh install builds Commerce's unique indexes on its first requests, so a refused seed is tried again.
    demoProfileSeeded = true;
    await ensureDemoCatalogThroughCommerce(demoSeedRuntime, COMMERCE_REGISTRY_RUNTIME_ID, context.url.origin)
      .catch((error: unknown) => { demoProfileSeeded = false; console.error("[demo-seed] failed", error); });
  }

  if (isCloudflare && !isProofMode && !isDemoStore) {
    const { request, url } = context;
    const check = evaluatePublicBoundary(
      request.method,
      url.pathname,
      url.search,
      url.href,
    );
    if (!check.allowed) {
      const response = new Response(
        JSON.stringify({ error: check.reason ?? "Forbidden" }),
        {
          status: check.status,
          headers: { "Content-Type": "application/json" },
        },
      );
      applySecurityHeaders(response.headers);
      return response;
    }

    if (isExactGuestCheckoutPath(url.pathname)) {
      const admission = await checkoutRouteAdmitted();
      if (!admission) {
        const response = new Response(
          JSON.stringify({ error: "Checkout is not available yet." }),
          {
            status: 503,
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          },
        );
        applySecurityHeaders(response.headers);
        return response;
      }
    }

    const rawResponse = await withProductOnSale(productOnSale(), () => next());
    const response = await onlyVisibleProducts(rawResponse);
    applySecurityHeaders(response.headers);
    return response;
  }

  if (isExactGuestCheckoutPath(context.url.pathname)) {
    const admission = await checkoutRouteAdmitted();
    if (!admission) {
      const response = new Response(
        JSON.stringify({ error: "Checkout is not available yet." }),
        {
          status: 503,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        },
      );
      applySecurityHeaders(response.headers);
      return response;
    }
  }

  const nativeCheckout = pathForms.some((path) => NATIVE_GUEST_CHECKOUT_POST_PATH.test(path));
  if (nativeCheckout || isCommercePublicStart(pathForms)) {
    const response = new Response(
      JSON.stringify({ error: nativeCheckout
        ? "Native or source-alias checkout is not a supported install."
        : "Checkout starts on the store's own checkout page." }),
      {
        status: 405,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      },
    );
    applySecurityHeaders(response.headers);
    return response;
  }

  const rawResponse = await withProductOnSale(productOnSale(), () => next());
  const response = await onlyVisibleProducts(rawResponse);
  applySecurityHeaders(response.headers);
  return response;
});
