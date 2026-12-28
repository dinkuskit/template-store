import { COMMERCE_RUNTIME_ID } from "../commerce-profile/selected.js";
import { settleEdgeCaching } from "../page-caching/labels.js";
import { providerOfWebhook } from "../store-host/webhook-paths.js";

export interface SecurityPolicyCheck {
  allowed: boolean;
  status: number;
  reason?: string;
}

const EXACT_ALLOWED_PATHS = new Set([
  "/",
  "/home",
  "/cart",
  "/checkout",
  "/account",
  "/track-order",
  "/review",
  "/checkout/success",
  "/checkout/pay",
  "/favicon.ico",
  "/robots.txt",
  "/sitemap.xml",
  "/llms.txt",
  "/llms-full.txt",
  "/agents.md",
  "/api/guest-cart/snapshot",
  "/cart.js",
  "/shipping",
  "/returns",
  "/search",
  "/_emdash/api/search",
  "/_emdash/api/search/suggest",
  "/feeds/google-merchant.xml",
  "/feeds/meta-catalog.csv",
  "/feeds/agent-catalog.json",
]);

const ALLOWED_PATH_PATTERNS = [
  /^\/sitemap-[a-z0-9-]+\.xml$/,
  /^\/_astro\/[^\s]+$/,
  /^\/merch\/[^\s]+$/,
  /^\/images\/products\/[^\s]+$/,
  /^\/_emdash\/api\/media\/file\/[^\s]+$/,
  /^\/categories\/[a-zA-Z0-9_-]+$/,
  /^\/products\/[a-zA-Z0-9_-]+$/,
];

// Plain storefront addresses (CMS pages, EmDash redirects such as /product/x)
// reach the site, which answers "not found" for anything it does not have
// (template-cms-pages-and-redirects-20261027). EmDash's /_emdash namespace,
// the store's /api routes, and underscore or dot prefixes stay on the lists above.
const STOREFRONT_PAGE_PATH = /^\/(?!api(?:\/|$))[A-Za-z0-9][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~-]*)*$/;

export function isStorefrontPagePath(pathname: string): boolean {
  return STOREFRONT_PAGE_PATH.test(pathname);
}

const GUEST_CHECKOUT_POST_PATH =
  new RegExp(`^/_emdash/api/plugins/${COMMERCE_RUNTIME_ID}/checkout/guest/(prepare|cart)$`);
// Only the store's own code starts a checkout (@dinkuskit/host): Commerce's public start can't tell whether the store
// can take payments, and would hold the cart without opening a payment page.
const COMMERCE_PUBLIC_START_PATH =
  new RegExp(`^/+_emdash/api/plugins/${COMMERCE_RUNTIME_ID}/checkout/guest/start/*$`, "i");
// The store site's own cart and checkout forms (template-cart-real-form-20261113), Shopify's paths, and the
// abandoned cart email's stop confirmation (commerce-abandoned-cart-email-20261122). /cart/update is the cart
// page's own form, Update and Check out (template-cart-checkout-saves-quantities-20261123).
const STORE_CART_POST_PATH = /^\/cart\/(?:(?:add|change|update)(?:\.js)?|stop)$/;
const STORE_CHECKOUT_FORM_PATH = /^\/checkout(?:\/pay)?$/;
// The order lookup form posts to its own page, which asks Commerce inside the server (commerce-order-lookup-20261122).
const STORE_ORDER_LOOKUP_FORM_PATH = /^\/track-order$/;
// The buyer's review form posts to its own page, which hands the review to Reviews inside the server
// (dinkuskit/reviews, reviews-review-page-on-store-20261122).
const STORE_REVIEW_FORM_PATH = /^\/review$/;
const COMMERCE_IMAGE_HREF_PATH = /^\/_emdash\/api\/media\/file\/([A-Za-z0-9._-]+)$/;

export const PUBLIC_STOREFRONT_SEARCH_COLLECTIONS = ["products", "categories", "pages"] as const;
const ALLOWED_SEARCH_COLLECTION_SET = new Set<string>(PUBLIC_STOREFRONT_SEARCH_COLLECTIONS);

export function validatePublicSearchQuery(search: string): SecurityPolicyCheck {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  for (const statusValue of params.getAll("status")) {
    if (statusValue !== "published") {
      return {
        allowed: false,
        status: 403,
        reason: "Public search only serves published storefront content.",
      };
    }
  }
  for (const rawCollections of params.getAll("collections")) {
    const requested = rawCollections
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (
      requested.length === 0 ||
      requested.some((slug) => !ALLOWED_SEARCH_COLLECTION_SET.has(slug))
    ) {
      return {
        allowed: false,
        status: 403,
        reason: "Public search only serves storefront collections (products, categories, pages).",
      };
    }
  }
  return { allowed: true, status: 200 };
}
function slashlessCollectionPath(pathname: string): string | undefined {
  if (!pathname.endsWith("/") || pathname === "/") return undefined;
  if (
    pathname === "/checkout/" ||
    pathname === "/checkout/success/" ||
    pathname === "/checkout/pay/"
  ) {
    return pathname.slice(0, -1);
  }
  if (/^\/(?:products|categories)\/[^/]+\/$/.test(pathname)) {
    return pathname.slice(0, -1);
  }
  if (
    pathname === "/account/" ||
    pathname === "/track-order/" ||
    pathname === "/review/" ||
    pathname === "/shipping/" ||
    pathname === "/returns/" ||
    pathname === "/search/" ||
    pathname === "/feeds/google-merchant.xml/" ||
    pathname === "/feeds/meta-catalog.csv/" ||
    pathname === "/feeds/agent-catalog.json/"
  ) {
    return pathname.slice(0, -1);
  }
  // Old WooCommerce and WordPress addresses end in a slash.
  if (isStorefrontPagePath(pathname.slice(0, -1))) {
    return pathname.slice(0, -1);
  }
  return undefined;
}

export function decodedForms(value: string): string[] {
  const forms = [value];
  let current = value;
  for (let pass = 0; pass < 2; pass += 1) {
    const next = decodeURIComponent(current);
    if (next === current) break;
    forms.push(next);
    current = next;
  }
  return forms;
}

export function isExactGuestCheckoutPath(pathname: string): boolean {
  try {
    return decodedForms(pathname).some((path) => GUEST_CHECKOUT_POST_PATH.test(path));
  } catch {
    return false;
  }
}

/** Whether a path, in one of its decoded forms, is Commerce's public checkout start, which only a demo store serves. */
export function isCommercePublicStart(pathForms: readonly string[]): boolean {
  return pathForms.some((path) => COMMERCE_PUBLIC_START_PATH.test(path));
}

export function slashlessRedirectPath(pathname: string): string | undefined {
  return slashlessCollectionPath(pathname);
}

function isEmdashAdminPath(pathname: string): boolean {
  return (
    pathname === "/_emdash/admin" ||
    pathname.startsWith("/_emdash/admin/") ||
    pathname === "/_emdash/api" ||
    pathname.startsWith("/_emdash/api/")
  );
}

export function emdashAdminEnabled(
  env: Record<string, unknown> = process.env,
): boolean {
  return env.DINKUS_EMDASH_ADMIN_ENABLED === "1";
}

function isDisallowedTraversalOrTarget(
  pathname: string,
  search: string,
  allowEmdashAdmin: boolean,
): boolean {
  // Check raw percent-encoded dots or null bytes
  if (/%2e/i.test(pathname) || /%2e/i.test(search) || /%00/i.test(pathname) || /%00/i.test(search)) {
    return true;
  }

  // Check path traversal sequences
  if (pathname.includes("/..") || pathname.includes("/./") || pathname.includes("//")) {
    return true;
  }

  // Check for administrative, bypass, or sensitive targets. Only EmDash's real
  // admin and setup paths count, so a "Setup guide" page or a "Badminton set"
  // product is an ordinary address.
  const lowerPath = pathname.toLowerCase();
  const lowerSearch = search.toLowerCase();
  const isSensitiveTarget =
    lowerPath === "/_emdash/admin" ||
    lowerPath.startsWith("/_emdash/admin/") ||
    lowerPath.startsWith("/_emdash/api/setup") ||
    lowerPath.startsWith("/_emdash/api/auth") ||
    lowerPath.startsWith("/api/auth") ||
    lowerPath.startsWith("/_emdash/api/schema") ||
    lowerPath.startsWith("/api/schema");

  if (
    lowerPath.includes("dev-bypass") ||
    lowerSearch.includes("dev-bypass") ||
    lowerPath.includes("%64ev-bypass") ||
    lowerPath.startsWith("/api/proof") ||
    ((!allowEmdashAdmin || !isEmdashAdminPath(lowerPath)) && isSensitiveTarget)
  ) {
    return true;
  }

  return false;
}

/** Same-host EmDash media file transformed by `/_image`. Not an open proxy. */
export function isSafeCommerceImageRequest(search: string, requestHref?: string): boolean {
  if (!requestHref) return false;
  let requestUrl: URL;
  let params: URLSearchParams;
  try {
    requestUrl = new URL(requestHref);
    params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  } catch {
    return false;
  }
  const names = [...params.keys()];
  if (names.length !== 3 || names.some((name) => name !== "href" && name !== "w" && name !== "f")) return false;
  if (params.getAll("href").length !== 1 || params.getAll("w").length !== 1 || params.getAll("f").length !== 1) return false;
  if (params.get("f") !== "webp") return false;
  const width = params.get("w") ?? "";
  if (!/^[1-9]\d{0,3}$/.test(width) || Number(width) > 2048) return false;
  let href: URL;
  try {
    href = new URL(params.get("href") ?? "");
  } catch {
    return false;
  }
  if (href.username || href.password || href.search || href.hash) return false;
  if (href.protocol !== requestUrl.protocol || href.host !== requestUrl.host) return false;
  return COMMERCE_IMAGE_HREF_PATH.test(href.pathname);
}

export function evaluatePublicBoundary(
  method: string,
  pathname: string,
  search: string = "",
  requestHref?: string,
  env: Record<string, unknown> = process.env,
): SecurityPolicyCheck {
  const normalizedMethod = method.toUpperCase();

  let pathForms: string[];
  let searchForms: string[];
  try {
    pathForms = decodedForms(pathname);
    searchForms = decodedForms(search);
  } catch {
    return {
      allowed: false,
      status: 403,
      reason: "Invalid URI encoding.",
    };
  }

  // Cloudflare Access guards the literal /_emdash admin and API prefixes, so
  // only a raw path already in that namespace may pass, and every decoded form
  // must stay inside it. Encoded aliases such as /%5femdash/admin stay blocked.
  const allowEmdashAdmin =
    emdashAdminEnabled(env) &&
    isEmdashAdminPath(pathname) &&
    pathForms.every(isEmdashAdminPath);

  // 1. Fail-closed against path traversal, dev-bypass, or administrative endpoints,
  // including percent-encoded and double-encoded forms.
  for (const pathForm of pathForms) {
    for (const searchForm of searchForms) {
      if (isDisallowedTraversalOrTarget(
        pathForm,
        searchForm,
        allowEmdashAdmin,
      )) {
        return {
          allowed: false,
          status: 403,
          reason: "Access to administrative, internal, or traversal paths is forbidden.",
        };
      }
    }
  }

  if (isCommercePublicStart(pathForms)) {
    return { allowed: false, status: 405, reason: "Checkout starts on the store's own checkout page." };
  }

  // A payment provider's notice: its exact address and POST only. The signature is Payments' to check.
  if (providerOfWebhook(pathname)) {
    return normalizedMethod === "POST"
      ? { allowed: true, status: 200 }
      : { allowed: false, status: 405, reason: "Method not allowed." };
  }

  const isGuestCheckoutPost = pathForms.some((path) => GUEST_CHECKOUT_POST_PATH.test(path));
  const isStoreFormPost = normalizedMethod === "POST" &&
    pathForms.some((path) => STORE_CART_POST_PATH.test(path) || STORE_CHECKOUT_FORM_PATH.test(path) || STORE_ORDER_LOOKUP_FORM_PATH.test(path) || STORE_REVIEW_FORM_PATH.test(path));
  const isAllowedEmdashAdminRequest = allowEmdashAdmin;

  // 2. Reject mutations and non-read HTTP methods, except the exact
  // Commerce guest POSTs and the store's own form posts admitted below.
  if (
    !isAllowedEmdashAdminRequest &&
    ((normalizedMethod === "POST" && !isGuestCheckoutPost && !isStoreFormPost) ||
      normalizedMethod === "PUT" ||
      normalizedMethod === "PATCH" ||
      normalizedMethod === "DELETE")
  ) {
    return {
      allowed: false,
      status: 405,
      reason: "Mutations are not permitted on the public storefront.",
    };
  }

  if (
    !isAllowedEmdashAdminRequest &&
    normalizedMethod !== "GET" &&
    normalizedMethod !== "HEAD" &&
    !isGuestCheckoutPost &&
    !isStoreFormPost
  ) {
    return {
      allowed: false,
      status: 405,
      reason: "Method not allowed.",
    };
  }

  const decodedPath = pathForms[pathForms.length - 1] ?? pathname;

  if (isAllowedEmdashAdminRequest) {
    return { allowed: true, status: 200 };
  }

  if (GUEST_CHECKOUT_POST_PATH.test(decodedPath)) {
    if (normalizedMethod !== "POST") {
      return { allowed: false, status: 405, reason: "Method not allowed." };
    }
    return { allowed: true, status: 200 };
  }
  if ((STORE_CHECKOUT_FORM_PATH.test(decodedPath) || STORE_ORDER_LOOKUP_FORM_PATH.test(decodedPath) || STORE_REVIEW_FORM_PATH.test(decodedPath)) && normalizedMethod === "POST") {
    return { allowed: true, status: 200 };
  }
  if (STORE_CART_POST_PATH.test(decodedPath)) {
    if (normalizedMethod === "POST") return { allowed: true, status: 200 };
    // A shopper who opens /cart/add is sent to the cart, not a bare 404.
    if (decodedPath === "/cart/add" && (normalizedMethod === "GET" || normalizedMethod === "HEAD")) {
      return { allowed: true, status: 200 };
    }
    return { allowed: false, status: 405, reason: "Method not allowed." };
  }

  // 3. Validate the canonical decoded path against the strict route allowlist
  if (
    decodedPath === "/search" ||
    decodedPath === "/_emdash/api/search" ||
    decodedPath === "/_emdash/api/search/suggest"
  ) {
    for (const searchForm of searchForms) {
      const searchCheck = validatePublicSearchQuery(searchForm);
      if (!searchCheck.allowed) {
        return searchCheck;
      }
    }
  }

  if (EXACT_ALLOWED_PATHS.has(decodedPath)) {
    return { allowed: true, status: 200 };
  }

  for (const pattern of ALLOWED_PATH_PATTERNS) {
    if (pattern.test(decodedPath)) {
      return { allowed: true, status: 200 };
    }
  }

  if (pathForms.every(isStorefrontPagePath)) {
    return { allowed: true, status: 200 };
  }

  if (decodedPath === "/_image" && searchForms.some((form) => isSafeCommerceImageRequest(form, requestHref))) {
    return { allowed: true, status: 200 };
  }

  // 4. Any route not explicitly in the allowlist is rejected
  return {
    allowed: false,
    status: 404,
    reason: "Route not found.",
  };
}

export function demoNoIndexEnabled(
  env: Record<string, unknown> = process.env,
): boolean {
  // Search visibility is not access protection. A store's own switch is EmDash's
  // Go live (src/features/site-visibility, template-site-visibility-20261122);
  // only the proof storefront is always private to crawlers. A demo
  // host sends its own noindex.
  const profile = typeof env.DINKUS_STOREFRONT_PROFILE === "string" ? env.DINKUS_STOREFRONT_PROFILE.trim().toLowerCase() : "";
  return profile === "proof" || profile === "development" || env.DINKUS_PROOF_MODE === "1";
}

export function applySecurityHeaders(
  headers: Headers,
  env: Record<string, unknown> = process.env,
): void {
  const securityHeaders: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  };
  if (demoNoIndexEnabled(env)) {
    securityHeaders["X-Robots-Tag"] = "noindex, nofollow";
  }
  // A page whose address holds a secret (the buyer's review link) already said to pass on nothing; keep that.
  if (headers.get("Referrer-Policy") === "no-referrer") delete securityHeaders["Referrer-Policy"];
  for (const [key, value] of Object.entries(securityHeaders)) {
    headers.set(key, value);
  }
}

/**
 * Headers for an answer the Worker makes itself: a slash redirect or a refusal.
 * Those never reach Astro, so the storefront's staging check
 * (src/features/site-visibility) can't see them. None of them is a page a search
 * engine should keep, so each one asks search engines to stay away whether the
 * store is in staging or Live; the page a redirect points to answers for itself.
 * They are not kept at the edge either.
 */
export function applyWorkerAnswerHeaders(
  headers: Headers,
  env: Record<string, unknown> = process.env,
): void {
  applySecurityHeaders(headers, env);
  headers.set("X-Robots-Tag", "noindex, nofollow");
  settleEdgeCaching(headers);
}
