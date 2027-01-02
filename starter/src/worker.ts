import astroHandler from "@astrojs/cloudflare/entrypoints/server";
import { createStoreHost } from "@dinkuskit/host";
import { InventoryPool } from "@dinkuskit/inventory/store-worker";
import {
  createScheduledHandler as createEmDashScheduledHandler,
  PluginBridge,
} from "@emdash-cms/cloudflare/worker";
import { settleEdgeCaching } from "./features/page-caching/labels.js";
import { bootstrapGate } from "./features/security/bootstrap-gate.js";
import {
  applySecurityHeaders,
  applyWorkerAnswerHeaders,
  evaluatePublicBoundary,
  slashlessRedirectPath,
} from "./features/security/public-boundary.js";
import {
  resolveStoreInventoryEngine,
  runWithWorkerEnv,
  warmStoreInventoryAuthority,
} from "./features/store-host/inventory.js";
import { providerOfWebhook } from "./features/store-host/webhook-paths.js";

export { InventoryPool, PluginBridge };

export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface WorkerEnv {
  RATE_LIMITER?: RateLimiterBinding;
  DB?: unknown;
  MEDIA?: unknown;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  INVENTORY_POOL?: unknown;
  INVENTORY_STORE?: unknown;
  INVENTORY_AUTHORITY?: unknown;
  DINKUS_INVENTORY_ENGINE_REQUIRED?: unknown;
  [key: string]: unknown;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

/**
 * Each minute runs EmDash's own work beside, then late payments, Ship's labels and the courier, one after the other.
 * Payment providers' notices are answered here too, before Astro.
 */
const emdashScheduled = createEmDashScheduledHandler();
const host = createStoreHost({
  emdashScheduled: () => {},
  resolveInventoryEngine: resolveStoreInventoryEngine,
  requireInventoryEngine: false,
});

function createErrorResponse(
  status: number,
  message: string,
  extraHeaders: Record<string, string> = {},
  env: WorkerEnv = {},
): Response {
  const headers = new Headers({
    "Content-Type": "application/json",
    ...(status === 405 ? { "Cache-Control": "no-store" } : {}),
    ...extraHeaders,
  });
  applyWorkerAnswerHeaders(headers, env);
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers,
  });
}

function fetchAstro(request: Request, env: WorkerEnv, ctx: WorkerExecutionContext): Promise<Response> {
  return (astroHandler as { fetch(req: Request, env: unknown, ctx: unknown): Promise<Response> }).fetch(request, env, ctx);
}

/** The statuses an EmDash redirect rule can send a visitor on with. */
const MOVED_STATUSES = new Set([301, 302, 307, 308]);
// Opening these does something (picks up a cart, reads back a payment), so the Worker never opens one twice.
const CART_OR_CHECKOUT_PATH = /^\/(?:cart|checkout)(?:\/|$)/;

/**
 * The site's own redirect for an address asked for with a trailing slash, so an old link such as WooCommerce's
 * /product/x/ reaches its page in one redirect instead of two. Null when the site has none, or the address without
 * its slash may not reach the site; the caller then only drops the slash.
 */
async function movedAnswer(
  request: Request,
  slashless: URL,
  env: WorkerEnv,
  ctx: WorkerExecutionContext,
): Promise<Response | null> {
  if (CART_OR_CHECKOUT_PATH.test(slashless.pathname)) return null;
  if (!evaluatePublicBoundary(request.method, slashless.pathname, slashless.search, slashless.href, env).allowed) return null;
  let answer: Response;
  try {
    answer = await fetchAstro(new Request(slashless, request), env, ctx);
  } catch {
    return null;
  }
  if (MOVED_STATUSES.has(answer.status) && answer.headers.has("Location")) return new Response(answer.body, answer);
  // Let the unused page finish: EmDash warns that a render cut off can hang later ones waiting on what it started.
  if (answer.body) ctx.waitUntil(answer.body.pipeTo(new WritableStream()).catch(() => undefined));
  return null;
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: WorkerExecutionContext,
  ): Promise<Response> {
    // 1. Enforce fail-closed rate limiter binding presence
    if (!env?.RATE_LIMITER || typeof env.RATE_LIMITER.limit !== "function") {
      return createErrorResponse(503, "Rate limiter service unavailable.", {}, env);
    }

    // 2. Enforce trusted Cloudflare connecting IP only (untrusted X-Forwarded-For is rejected)
    const clientIp = request.headers.get("cf-connecting-ip");
    if (!clientIp || clientIp.trim() === "") {
      return createErrorResponse(503, "Client IP identification unavailable.", {}, env);
    }

    // 3. Enforce rate limiting with dedicated scoped key. Payment notices are counted apart, so neither shoppers nor
    // providers use up the other's requests.
    const url = new URL(request.url);
    const webhookProvider = providerOfWebhook(url.pathname);
    const rateLimitKey = `${webhookProvider ? `webhook:${webhookProvider}` : "demo:public"}:${clientIp.trim()}`;
    try {
      const rateLimitResult = await env.RATE_LIMITER.limit({ key: rateLimitKey });
      if (!rateLimitResult || typeof rateLimitResult.success !== "boolean") {
        return createErrorResponse(503, "Rate limiter malformed response.", {}, env);
      }
      if (!rateLimitResult.success) {
        return createErrorResponse(
          429,
          "Too many requests. Please try again later.",
          { "Retry-After": "60" },
          env,
        );
      }
    } catch {
      return createErrorResponse(503, "Rate limiter failure.", {}, env);
    }

    // 4. Strict route and method boundary evaluation
    if (url.pathname === "/cart/" && (request.method === "GET" || request.method === "HEAD")) {
      const redirectUrl = new URL(request.url);
      redirectUrl.pathname = "/cart";
      const response = new Response(null, {
        status: 302,
        headers: {
          Location: redirectUrl.href,
          "Cache-Control": "no-store",
        },
      });
      applyWorkerAnswerHeaders(response.headers, env);
      return response;
    }
    const slashlessPath = slashlessRedirectPath(url.pathname);
    if (slashlessPath && (request.method === "GET" || request.method === "HEAD")) {
      const redirectUrl = new URL(request.url);
      redirectUrl.pathname = slashlessPath;
      const moved = await movedAnswer(request, redirectUrl, env, ctx);
      if (moved) {
        moved.headers.set("Cache-Control", "no-store");
        applyWorkerAnswerHeaders(moved.headers, env);
        return moved;
      }
      const response = new Response(null, {
        status: 301,
        headers: {
          Location: redirectUrl.href,
          "Cache-Control": "no-store",
        },
      });
      applyWorkerAnswerHeaders(response.headers, env);
      return response;
    }
    const check = evaluatePublicBoundary(
      request.method,
      url.pathname,
      url.search,
      request.url,
      env,
    );
    if (!check.allowed) {
      return createErrorResponse(check.status, check.reason ?? "Forbidden", {}, env);
    }

    // 5. Until the owner has an admin account, only their setup link opens the admin and setup
    const locked = await bootstrapGate(request, env);
    if (locked) {
      applyWorkerAnswerHeaders(locked.headers, env);
      return locked;
    }

    // 6. Warm Store Worker inventory authority cache, then route payment webhooks and Astro inside worker env scope
    await warmStoreInventoryAuthority(env).catch(() => null);
    return runWithWorkerEnv(env, async () => {
      const notice = await host.webhook(request, env, ctx);
      if (notice) {
        applyWorkerAnswerHeaders(notice.headers, env);
        return notice;
      }

      // 7. Delegate to Astro Cloudflare server handler
      const response = await fetchAstro(request, env, ctx);

      // 8. Enforce security response headers, and keep a private answer out of the edge cache
      const mutableResponse = new Response(response.body, response);
      applySecurityHeaders(mutableResponse.headers, env);
      settleEdgeCaching(mutableResponse.headers);
      return mutableResponse;
    });
  },
  scheduled(controller: unknown, env: WorkerEnv, ctx: WorkerExecutionContext) {
    // Run EmDash's scheduled handler synchronously on the tick, then warm D1 inventory authority inside
    // the worker env scope before host payment, ship, and courier reconciliation runs on a cold isolate.
    try {
      void Promise.resolve(emdashScheduled(controller as never, env as never, ctx as never)).catch(() =>
        console.error("[dinkus-host] EmDash's own schedule failed"),
      );
    } catch {
      console.error("[dinkus-host] EmDash's own schedule failed");
    }
    const innerWaits: Promise<unknown>[] = [];
    const proxyCtx: WorkerExecutionContext = {
      waitUntil(promise: Promise<unknown>) {
        innerWaits.push(promise);
      },
      passThroughOnException() {
        ctx.passThroughOnException();
      },
    };
    const run = runWithWorkerEnv(env, async () => {
      await warmStoreInventoryAuthority(env).catch(() => null);
      const result = host.scheduled(controller as never, env as never, proxyCtx as never);
      await Promise.allSettled([Promise.resolve(result), ...innerWaits]);
    });
    ctx.waitUntil(run);
    return run;
  },
};
