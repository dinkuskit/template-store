import { defineMiddleware } from "astro:middleware";
import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  parseGuestCheckoutWireResult,
} from "../../../starter/src/features/guest-cart/checkout-protocol.js";
import { cartKeyId } from "../../../starter/src/features/guest-cart/server-cart.js";
import type { CommerceSeedRuntime } from "../../../starter/src/features/demo-catalog/demo-registry-seed.js";
import { applySecurityHeaders } from "../../../starter/src/features/security/public-boundary.js";
import { storeServices } from "../../../starter/src/features/store-host/services.js";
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
import {
  checkoutJsonError,
  checkoutLimited,
  checkoutRouteKind,
  isCheckoutEnabled,
  MAX_CHECKOUT_BODY_BYTES,
  playgroundCheckoutConfigured,
  readTrustedReturnOrigin,
  SANDBOX_CLIENT_IP_MESSAGE,
  SANDBOX_RATE_LIMITED_MESSAGE,
  visitorIp,
  validateCheckoutBody,
} from "./features/playground-checkout/index.js";
import { withCheckoutVisitor } from "./features/playground-checkout/payments-port.js";
import { playgroundSession } from "./features/playground/contract.js";
import { ensurePlaygroundDemoCatalog } from "./features/playground/demo-commerce-seed.js";
import { madeBeforeRegistryCommerce, restartPlaygroundStore } from "./features/playground/store-generation.js";

/** Playground sessions whose Commerce demo catalog was ensured in this isolate. */
const seededPlaygroundSessions = new Set<string>();
const seedingPlaygroundSessions = new Map<string, Promise<void>>();

const secured = (response: Response): Response => {
  applySecurityHeaders(response.headers);
  return response;
};

/**
 * What a visitor's store does before the merchant's own middleware (starter/src/middleware.ts) takes the request. It
 * runs right after EmDash has opened the visitor's database, and only for a request playground-middleware.ts made a
 * playground visitor's: nothing the request says can.
 */
export const onRequest = defineMiddleware(async (context, next) => {
  const { isDemoStore, env, database } = storeServices.resolve(context.locals);
  if (!isDemoStore) return next();
  (globalThis as { __dinkusPlaygroundEnv?: Record<string, unknown> }).__dinkusPlaygroundEnv = env;
  // Resolve (and publish on locals) the persistent binding store once, so a cart read authorizes against
  // the same store start wrote.
  const bindings = playgroundCheckoutBindingsFor(context.locals);

  // Sandbox checkout guard: flag, limiter and body validation run before the per-visitor DO/database is touched below.
  const checkoutKind = checkoutRouteKind(context.url.pathname);
  if (checkoutKind) {
    const guarded = await guardSandboxCheckout(context.request, checkoutKind,
      (context.locals as { __playgroundCheckoutLimiter?: unknown }).__playgroundCheckoutLimiter);
    if (guarded) return secured(guarded);
  }

  const session = playgroundSession(context);
  const restarted = await seedVisitorStore(context, session, database);
  if (restarted) return secured(restarted);

  if (!checkoutKind) return next();
  // Sandbox checkout opens ONLY with the flag on and every Payments value present; the request has already passed body
  // validation, the visitor-IP check and the limiter above. The cart's call reaches the visitor's own Commerce (its
  // Registry build), whose Payments calls pass the playground's checkout guard with this visitor's IP and session.
  // Without the full checkout configuration the playground's checkout routes never reach Commerce.
  if (!playgroundCheckoutConfigured(env)) return secured(checkoutJsonError(503, "Playground checkout is unavailable."));
  const clientIp = visitorIp(context.request);
  if (!clientIp && checkoutKind === "start") return secured(checkoutJsonError(400, SANDBOX_CLIENT_IP_MESSAGE));
  storeServices.provide(context.locals, { ...storeServices.resolve(context.locals), checkoutAdmitted: true });
  const sessionId = session ?? "";
  return secured(await withCheckoutVisitor(clientIp ?? "", sessionId, async () => {
    // A cart read is also the status check; start can also finish a $0 order directly without Payments.
    if (checkoutKind === "cart") {
      return authorizePlaygroundCheckoutResponse(await next(), sessionId, bindings, env, "cart");
    }
    if (checkoutKind === "start") {
      return handlePlaygroundCheckoutStart(context.request, context.url, context.locals.emdash, next, sessionId, bindings, env);
    }
    return next();
  }, bindings));
});

/**
 * EmDash seeds CMS content into each per-visitor DB; the visitor's Commerce (its Registry build, installed in the
 * store) is set up through its own routes once per session: catalog, connection, sample orders. A visitor's requests
 * are an Administrator's, so they carry EmDash's full runtime. Answers only when the store has to start over.
 */
async function seedVisitorStore(
  context: { url: URL; request: Request; locals: App.Locals },
  session: string | undefined,
  database: () => Promise<unknown>,
): Promise<Response | null> {
  const runtime = context.locals.emdash as unknown as CommerceSeedRuntime | undefined;
  if (!session || seededPlaygroundSessions.has(session) || typeof runtime?.handlePluginApiRoute !== "function") return null;
  const db = await database() as Parameters<typeof ensurePlaygroundDemoCatalog>[0];
  let pending = seedingPlaygroundSessions.get(session);
  if (!pending) {
    // A store the playground made before it ran Commerce's Registry build starts over (Ronald, 1 Nov 2026).
    if (await madeBeforeRegistryCommerce(db).catch(() => false)) return restartPlaygroundStore(context.request);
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
  return null;
}

async function guardSandboxCheckout(
  request: Request,
  kind: NonNullable<ReturnType<typeof checkoutRouteKind>>,
  limiter: unknown,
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
  if (kind === "start" && !visitorIp(request)) {
    return checkoutJsonError(400, SANDBOX_CLIENT_IP_MESSAGE);
  }
  // The playground limiter applies per visitor.
  if (kind === "start" && await checkoutLimited(request, limiter)) {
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
