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
import {
   ensurePlaygroundDemoCatalog,
} from "./features/playground/demo-commerce-seed.js";
import { ensureDemoCatalogThroughCommerce, type CommerceSeedRuntime } from "./features/playground/demo-registry-seed.js";
import {
  filterPublicSearchApiResponse,
  filterPublicSitemapResponse,
  isProductSitemapPath,
} from "./features/store-shell/index.js";
import { storefrontUpgrader } from "./features/store-shell/storefront-upgrades.js";
import { isDemoCatalogProfile } from "./features/playground/demo-products.js";
import { madeBeforeRegistryCommerce, restartPlaygroundStore } from "./features/playground/store-generation.js";
import { playgroundSession } from "./features/playground/contract.js";
import { provideDemoCatalog } from "./features/playground/store-services.js";
import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  parseGuestCheckoutWireResult,
} from "./features/guest-cart/checkout-protocol.js";
import { cartKeyId } from "./features/guest-cart/server-cart.js";
import {
  playgroundCheckoutConfigured,
  withCheckoutVisitor,
} from "./features/playground-checkout/payments-port.js";
import {
  bindPlaygroundAttemptIfAbsent,
  isFreshCheckoutStartState,
  isZeroDollarCompletedCheckout,
  playgroundAttemptBelongsToVisitor,
  playgroundCartStartLockKey,
  playgroundNow,
  type PlaygroundCheckoutAttemptLease,
} from "./features/playground-checkout/binding-auth.js";
import { playgroundCheckoutBindingsFor } from "./features/playground-checkout/binding-store.js";
import { storedUser, withProductOnSale, type OnSaleRuntime } from "./features/product-on-sale/index.js";
import { clearPagesWhenCatalogChanged, labelPageCaching } from "./features/page-caching/index.js";
import { isStorefrontPath, siteIsStaging, withStagingRobots } from "./features/site-visibility/index.js";
import { storeServices } from "./features/store-host/services.js";
import {
  checkoutJsonError,
  checkoutLimited,
  checkoutRouteKind,
  isCheckoutEnabled,
  MAX_CHECKOUT_BODY_BYTES,
  readTrustedReturnOrigin,
  SANDBOX_CLIENT_IP_MESSAGE,
  SANDBOX_RATE_LIMITED_MESSAGE,
  visitorIp,
  validateCheckoutBody,
} from "./features/playground-checkout/index.js";

/** Playground sessions whose Commerce demo catalog was ensured in this isolate. */
const seededPlaygroundSessions = new Set<string>();
const seedingPlaygroundSessions = new Map<string, Promise<void>>();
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
  // Only src/playground-middleware.ts makes a request a playground visitor's; nothing the request says can.
  const { isDemoStore: isPlayground, env: playgroundEnv, database } = storeServices.resolve(context.locals);
  if (!isPlayground && isDemoCatalogProfile()) provideDemoCatalog(context.locals);
  (globalThis as { __dinkusPlaygroundEnv?: Record<string, unknown> }).__dinkusPlaygroundEnv = playgroundEnv;
  // Resolve (and publish on locals) the persistent binding store once, so a cart read authorizes against
  // the same store start wrote.
  const playgroundBindings = isPlayground ? playgroundCheckoutBindingsFor(context.locals) : undefined;

  // Publishing a product page puts its Commerce product on sale. Every store, the playground included, runs
  // Commerce's Registry build (template-one-build-registry-20261031).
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

  // Sandbox checkout guard (playground/demo): flag, limiter and body
  // validation run before the per-visitor DO/database is touched below.
  const checkoutKind = checkoutRouteKind(context.url.pathname);
  if (checkoutKind && (isPlayground || isDemoCatalogProfile())) {
    const guarded = await guardSandboxCheckout(context.request, checkoutKind,
      (context.locals as { __playgroundCheckoutLimiter?: unknown }).__playgroundCheckoutLimiter, isPlayground);
    if (guarded) {
      applySecurityHeaders(guarded.headers);
      return guarded;
    }
  }

  const isPublicSearchApi =
    context.url.pathname === "/_emdash/api/search" ||
    context.url.pathname === "/_emdash/api/search/suggest";

  // EmDash's own search and sitemap know what is published, not what the shop shows.
  const onlyVisibleProducts = async (response: Response): Promise<Response> => {
    const catalog = { runtime: context.locals.emdash, request: context.request };
    if (isPublicSearchApi) return filterPublicSearchApiResponse(response, catalog);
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
    if (isPublicSearchApi && !context.url.searchParams.has("collections")) {
      context.url.searchParams.set(
        "collections",
        PUBLIC_STOREFRONT_SEARCH_COLLECTIONS.join(","),
      );
    }
  }

  if (isPlayground) {
    // EmDash seeds CMS content into each per-visitor DB; the visitor's Commerce (its Registry build, installed
    // in the store) is set up through its own routes once per session: catalog, connection, sample orders.
    // A visitor's requests are an Administrator's, so they carry EmDash's full runtime.
    const session = playgroundSession(context);
    const runtime = context.locals.emdash as unknown as CommerceSeedRuntime | undefined;
    if (session && !seededPlaygroundSessions.has(session) && typeof runtime?.handlePluginApiRoute === "function") {
      const db = await database() as Parameters<typeof ensurePlaygroundDemoCatalog>[0];
      let pending = seedingPlaygroundSessions.get(session);
      if (!pending) {
        // A store the playground made before it ran Commerce's Registry build starts over (Ronald, 1 Nov 2026).
        if (await madeBeforeRegistryCommerce(db).catch(() => false)) {
          const restarted = restartPlaygroundStore(context.request);
          applySecurityHeaders(restarted.headers);
          return restarted;
        }
        pending = seedingPlaygroundSessions.get(session);
      }
      if (!pending && !seededPlaygroundSessions.has(session)) {
        pending = (async () => {
          try {
            await ensurePlaygroundDemoCatalog(db, { runtime, origin: context.url.origin });
            seededPlaygroundSessions.add(session);
          } catch (error: unknown) {
            // A fresh store builds Commerce's indexes on its first requests; the next request tries again.
            console.error("[playground-seed] failed", error);
          } finally {
            seedingPlaygroundSessions.delete(session);
          }
        })();
        seedingPlaygroundSessions.set(session, pending);
      }
      if (pending) await pending;
    }
  } else if (context.locals.emdash) {
    // An older store takes the template's newer schema on its own database, D1 or
    // SQLite, as EmDash takes its migrations (template-store-self-upgrade-20261028).
    // Each playground visitor's database is seeded fresh, so it needs none.
    await upgradeStorefrontSchema(database, {
      mode: process.env.EMDASH_MIGRATIONS_MODE ?? import.meta.env.EMDASH_MIGRATIONS_MODE,
    });
  }
  const demoSeedRuntime = context.locals.emdash as unknown as Parameters<typeof ensureDemoCatalogThroughCommerce>[0] | undefined;
  if (!isPlayground && isDemoCatalogProfile() && !demoProfileSeeded && typeof demoSeedRuntime?.handlePluginApiRoute === "function") {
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

  // Sandbox checkout opens ONLY for a playground session with the flag on and
  // every Payments value present; the request has already passed body
  // validation, the visitor-IP check and the limiter above. The cart's call
  // reaches the visitor's own Commerce (its Registry build), whose Payments
  // calls pass the playground's checkout guard with this visitor's IP and session.
  if (checkoutKind && isPlayground && playgroundCheckoutConfigured(playgroundEnv)) {
    const clientIp = visitorIp(context.request);
    if (!clientIp && checkoutKind === "start") {
      const refused = checkoutJsonError(400, SANDBOX_CLIENT_IP_MESSAGE);
      applySecurityHeaders(refused.headers);
      return refused;
    }
    const sessionId = playgroundSession(context) ?? "";
    const response = await withCheckoutVisitor(clientIp ?? "", sessionId, async () => {
      // A cart read is also the status check; start can also finish a $0 order directly without Payments.
      if (checkoutKind === "cart") {
        return authorizePlaygroundCheckoutResponse(
          await next(),
          sessionId,
          playgroundBindings,
          playgroundEnv,
          "cart",
        );
      }
      if (checkoutKind === "start") {
        return handlePlaygroundCheckoutStart(
          context.request,
          context.url,
          context.locals.emdash,
          next,
          sessionId,
          playgroundBindings,
          playgroundEnv,
        );
      }
      return next();
    }, playgroundBindings);
    applySecurityHeaders(response.headers);
    return response;
  }
  // Without the full checkout configuration the playground's checkout routes never reach Commerce.
  if (checkoutKind && isPlayground) {
    const refused = checkoutJsonError(503, "Playground checkout is unavailable.");
    applySecurityHeaders(refused.headers);
    return refused;
  }

  if (isCloudflare && !isProofMode && !isPlayground) {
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

async function guardSandboxCheckout(
  request: Request,
  kind: NonNullable<ReturnType<typeof checkoutRouteKind>>,
  limiter: unknown,
  isPlayground: boolean,
): Promise<Response | null> {
  // Flag off: fall through to today's closed gates unchanged.
  if (!isCheckoutEnabled()) return null;
  if (request.method !== "POST") return checkoutJsonError(405, "Method not allowed.");
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > MAX_CHECKOUT_BODY_BYTES)) {
    return checkoutJsonError(413, "Checkout request is too large.");
  }
  const raw = await boundedCheckoutBody(request);
  if (raw === TOO_LARGE) return checkoutJsonError(413, "Checkout request is too large.");
  if (raw === null || !validateCheckoutBody(kind, raw).ok) {
    return checkoutJsonError(400, "Checkout request is invalid.");
  }
  // Payments needs the visitor IP for its per-visitor limit; refuse locally without one.
  if (kind === "start" && isPlayground && !visitorIp(request)) {
    return checkoutJsonError(400, SANDBOX_CLIENT_IP_MESSAGE);
  }
  // The playground limiter applies per visitor; the demo profile has no binding.
  if (kind === "start" && isPlayground && await checkoutLimited(request, limiter)) {
    const limited = checkoutJsonError(429, SANDBOX_RATE_LIMITED_MESSAGE);
    limited.headers.set("Retry-After", "600");
    return limited;
  }
  return null;
}

const TOO_LARGE = Symbol("checkout-body-too-large");

async function boundedCheckoutBody(request: Request): Promise<string | null | typeof TOO_LARGE> {
  if (!request.body) return "";
  const reader = request.clone().body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_CHECKOUT_BODY_BYTES) {
        // This reader is one branch of request.clone()'s tee. Cancelling a tee
        // branch settles only once the other branch is consumed or cancelled,
        // and the original body stays unread here, so never await it: reply
        // 413 now and let the runtime discard the original request body.
        reader.cancel().catch(() => {});
        return TOO_LARGE;
      }
      chunks.push(next.value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

type PublicPluginResult = {
  success: boolean;
  data?: unknown;
  status?: number;
  error?: { code?: string; message?: string; details?: unknown };
};
type PublicPluginDispatcher = (pluginId: string, method: string, path: string, request: Request) => Promise<PublicPluginResult>;

/**
 * Serializes playground `start` per cart capability and verifies the cart had no active or
 * completed attempt before `start` ran, so a replayed completed-but-unbound `$0` attempt can
 * never grant another visitor receipt authority.
 */
async function handlePlaygroundCheckoutStart(
  request: Request,
  url: URL,
  emdash: unknown,
  next: () => Promise<Response>,
  sessionId: string,
  bindings: Parameters<typeof playgroundAttemptBelongsToVisitor>[2],
  env: Record<string, unknown>,
): Promise<Response> {
  const capability = request.headers.get(GUEST_CHECKOUT_CAPABILITY_HEADER);
  const cartId = cartKeyId(capability);
  const runtime = emdash as { handlePublicPluginApiRoute?: PublicPluginDispatcher } | undefined;
  let startLease: PlaygroundCheckoutAttemptLease | null = null;
  let canBindZeroDollar = false;
  let priorAttemptId: string | null = null;
  try {
    if (capability !== null) {
      if (!sessionId || !cartId) {
        return checkoutJsonError(403, "Checkout visitor session is not authorized.");
      }
      if (!bindings || typeof runtime?.handlePublicPluginApiRoute !== "function") {
        return checkoutJsonError(503, "Checkout status unavailable.");
      }
      try {
        startLease = await bindings.reserve(playgroundCartStartLockKey(cartId), sessionId, playgroundNow(env));
      } catch {
        return checkoutJsonError(503, "Checkout status unavailable.");
      }
      // Fail closed before calling Commerce when another start holds this cart's lease.
      if (!startLease) {
        return checkoutJsonError(403, "Checkout visitor session is not authorized.");
      }
      const origin = readTrustedReturnOrigin(env) ?? url.origin;
      let preRaw: unknown;
      try {
        preRaw = await runtime.handlePublicPluginApiRoute(
          COMMERCE_REGISTRY_RUNTIME_ID,
          "POST",
          "checkout/guest/cart",
          new Request(new URL(`/_emdash/api/plugins/${COMMERCE_REGISTRY_RUNTIME_ID}/checkout/guest/cart`, origin), {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              origin,
              "sec-fetch-site": "same-origin",
              [GUEST_CHECKOUT_CAPABILITY_HEADER]: capability,
            },
            body: "{}",
          }),
        );
      } catch {
        return checkoutJsonError(503, "Checkout status unavailable.");
      }
      const preParsed = parseGuestCheckoutWireResult(preRaw);
      if (!preParsed) {
        return checkoutJsonError(503, "Checkout status unavailable.");
      }
      if (!preParsed.ok) {
        return checkoutJsonError(
          preParsed.error.code === "CAPABILITY_DENIED" ? 403 : 503,
          preParsed.error.code === "CAPABILITY_DENIED"
            ? "Checkout visitor session is not authorized."
            : "Checkout status unavailable.",
        );
      }
      const preTerminal = preParsed.checkout.state === "paid" || preParsed.checkout.order !== null;
      if (preTerminal) {
        if (
          !preParsed.checkout.attemptId ||
          !(await playgroundAttemptBelongsToVisitor(preParsed.checkout.attemptId, sessionId, bindings, env))
        ) {
          return checkoutJsonError(403, "Checkout visitor session is not authorized.");
        }
      } else if (isFreshCheckoutStartState(preParsed.checkout)) {
        canBindZeroDollar = true;
        priorAttemptId = preParsed.checkout.attemptId;
      }
    }
    const commerceResponse = await next();
    return await authorizePlaygroundCheckoutResponse(
      commerceResponse,
      sessionId,
      bindings,
      env,
      "start",
      canBindZeroDollar && startLease
        ? { lease: startLease, priorAttemptId }
        : undefined,
    );
  } finally {
    if (startLease) await startLease.release().catch(() => {});
  }
}

/**
 * A terminal checkout status is shown only to the visitor whose session owns the attempt.
 * On a fresh `start`, a newly completed $0 order (which bypasses Payments) binds the starting
 * visitor atomically if absent while its cart-start lease is still verified before enforcing ownership.
 */
async function authorizePlaygroundCheckoutResponse(
  response: Response,
  sessionId: string,
  bindings: Parameters<typeof playgroundAttemptBelongsToVisitor>[2],
  env: Record<string, unknown>,
  mode: "cart" | "start",
  freshStart?: { lease: PlaygroundCheckoutAttemptLease; priorAttemptId: string | null },
): Promise<Response> {
  if (mode === "start" && !response.ok) return response;
  try {
    const body = await response.clone().json() as {
      data?: { checkout?: { state?: unknown; attemptId?: unknown; order?: unknown } };
      checkout?: { state?: unknown; attemptId?: unknown; order?: unknown };
    };
    const checkout = body.data?.checkout ?? body.checkout;
    const terminal = checkout?.state === "paid" || checkout?.order !== null && checkout?.order !== undefined;
    if (!terminal) return response;
    if (typeof checkout?.attemptId !== "string") {
      return checkoutJsonError(403, "Checkout visitor session is not authorized.");
    }
    if (
      mode === "start" &&
      freshStart &&
      checkout.attemptId !== freshStart.priorAttemptId &&
      isZeroDollarCompletedCheckout(checkout) &&
      (await freshStart.lease.verify(() => playgroundNow(env)))
    ) {
      await bindPlaygroundAttemptIfAbsent(checkout.attemptId, sessionId, bindings, env);
    }
    if (!(await playgroundAttemptBelongsToVisitor(checkout.attemptId, sessionId, bindings, env))) {
      return checkoutJsonError(403, "Checkout visitor session is not authorized.");
    }
    return response;
  } catch {
    return checkoutJsonError(503, "Checkout status unavailable.");
  }
}
