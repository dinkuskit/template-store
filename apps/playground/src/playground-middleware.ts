// @ts-expect-error Cloudflare supplies this module in the Worker build.
import { env } from "cloudflare:workers";
import { defineMiddleware } from "astro:middleware";
import { onRequest as emdashPlayground } from "@emdash-cms/cloudflare/db/playground-middleware";
import {
  checkPlaygroundCreationLimit,
  HOST_PLAYGROUND_COOKIE,
  isUsablePlaygroundSession,
  playgroundSession,
  PLAYGROUND_CREATION_LIMITER_BINDING,
  PLAYGROUND_GLOBAL_LIMITER_BINDING,
} from "./features/playground/contract.js";
import { providePlaygroundStore } from "./features/playground/store-services.js";
import { PLAYGROUND_CHECKOUT_LIMITER_BINDING } from "./features/playground-checkout/index.js";
import { publishPlaygroundCheckoutBindings } from "./features/playground-checkout/binding-auth.js";
import { resolveSharedPlaygroundCheckoutStore } from "./features/playground-checkout/binding-store.js";

const PLAYGROUND_USER_CREATED_AT = "2026-10-22T00:00:00.000Z";

/**
 * Thin project-owned hook around EmDash's playground middleware.
 *
 * Infra-keeper should bind a Cloudflare Rate Limit binding named
 * PLAYGROUND_CREATION_LIMITER in the playground Worker. Local Wrangler runs
 * without the binding; when present, it limits only database initialization.
 */
export const onRequest = defineMiddleware(async (context, next) => {
  // A local proof also reads the process environment, but never the Site URL the Worker derives from the
  // request for EmDash: checkout trusts only a provisioned EMDASH_SITE_URL.
  const { EMDASH_SITE_URL: _derivedSiteUrl, ...proofProcessEnv } = process.env;
  const runtimeEnv: Record<string, unknown> = {
    ...(process.env.DINKUS_LOCAL_PROOF === "1" ? proofProcessEnv : {}),
    ...(env as Record<string, unknown>),
    ...(process.env.DINKUS_LOCAL_PROOF === "1" && process.env.DINKUS_LOCAL_PROOF_NOW
      ? { DINKUS_LOCAL_PROOF_NOW: process.env.DINKUS_LOCAL_PROOF_NOW }
      : {}),
  };
  (context.locals as { __playgroundEnv?: unknown }).__playgroundEnv = runtimeEnv;
  (globalThis as { __dinkusPlaygroundEnv?: Record<string, unknown> }).__dinkusPlaygroundEnv = runtimeEnv;
  // Hand the sandbox checkout limiter binding to the store middleware, which
  // applies it to checkout starts before the per-visitor database is touched.
  (context.locals as { __playgroundCheckoutLimiter?: unknown }).__playgroundCheckoutLimiter =
    runtimeEnv[PLAYGROUND_CHECKOUT_LIMITER_BINDING];
  // EmDash next resolves `PLAYGROUND_DB.idFromName(cookie)` from these same cookies, so only a fresh session it made
  // passes: no expired or made-up name, and none reserved for the playground's own internal stores.
  const sessionCookie = playgroundSession(context);
  if (sessionCookie && !isUsablePlaygroundSession(sessionCookie)) {
    context.cookies.delete(HOST_PLAYGROUND_COOKIE, { path: "/", secure: true });
    context.cookies.delete("emdash_playground", { path: "/" });
    return Response.json(
      { error: { code: "INVALID_SESSION", message: "Invalid playground session" } },
      { status: 400 },
    );
  }
  // Publish the single host-scoped Durable Object checkout binding/reservation store so
  // all visitors and Worker isolates serialize checkout attempts on one durable store.
  const sharedCheckoutStore = resolveSharedPlaygroundCheckoutStore(
    runtimeEnv,
    () => (context.locals as { __playgroundDb?: unknown }).__playgroundDb,
  );
  if (sharedCheckoutStore) {
    publishPlaygroundCheckoutBindings(context.locals, sharedCheckoutStore);
  }
  if (
    context.url.pathname === "/_playground/init" &&
    context.request.method === "POST"
  ) {
    const limiter = (env as Record<string, unknown>)[
      PLAYGROUND_CREATION_LIMITER_BINDING
    ] as Parameters<typeof checkPlaygroundCreationLimit>[1]["perIp"];
    const globalLimiter = (env as Record<string, unknown>)[
      PLAYGROUND_GLOBAL_LIMITER_BINDING
    ] as Parameters<typeof checkPlaygroundCreationLimit>[1]["global"];
    const limited = await checkPlaygroundCreationLimit(context.request, {
      perIp: limiter,
      global: globalLimiter,
    });
    if (limited) {
      return limited;
    }
  }

  // EmDash 1.8.0's playground user still has no createdAt, which every plugin route
  // reads for ctx.user; without it Payments' and Ship's pages fail with a 500.
  const response = await emdashPlayground(context, ((...args: Parameters<typeof next>) => {
    const locals = context.locals as { user?: { createdAt?: unknown } };
    if (locals.user && locals.user.createdAt === undefined) {
      locals.user = { ...locals.user, createdAt: PLAYGROUND_USER_CREATED_AT };
    }
    // EmDash has just opened this visitor's database. From here on the shop's pages run on their store.
    providePlaygroundStore(context.locals);
    return next(...args);
  }) as typeof next);
  return response ?? new Response(null, { status: 204 });
});
