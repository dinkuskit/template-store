/**
 * The playground's own checkout, as the server cart asks for it (DemoCheckout in ../guest-cart/server-cart.ts). A
 * visitor's cart calls their own Commerce like every store's; around those calls this keeps each payment with the
 * visitor session that started it. Payments' side of the same rule is payments-port.ts.
 */
import {
  cartKeyId,
  type CommerceAnswer,
  type DemoCheckout,
  type ServerCartContext,
} from "../../../../../starter/src/features/guest-cart/server-cart.js";
import type { GuestCheckoutProjection } from "../../../../../starter/src/features/guest-cart/checkout-protocol.js";
import { playgroundSession } from "../playground/contract.js";
import { PLAYGROUND_FLAT_RATE_SHIPPING } from "../playground/flat-rate-shipping.js";
import {
  bindPlaygroundAttemptIfAbsent,
  isFreshCheckoutStartState,
  isZeroDollarCompletedCheckout,
  playgroundAttemptBelongsToVisitor,
  playgroundCartStartLockKey,
  playgroundCheckoutBindingsFromLocals,
  playgroundNow,
  type PlaygroundCheckoutAttemptLease,
} from "./binding-auth.js";
import { checkoutLimited, playgroundCheckoutAdmission, playgroundCheckoutConfigured, playgroundEnvOf, visitorIp } from "./index.js";
import { withCheckoutVisitor } from "./payments-port.js";

const UNAVAILABLE = { ok: false, code: "UNAVAILABLE" } as const satisfies CommerceAnswer;

const envOf = (locals: unknown): Record<string, unknown> => playgroundEnvOf(locals) ?? process.env;

/** The playground's Payments calls carry the visitor's IP and session, as its plugin-route guard gives them. */
function visitorScope<T>(ctx: ServerCartContext, run: () => Promise<T>): Promise<T> {
  if (!playgroundCheckoutConfigured(envOf(ctx.locals))) return run();
  return withCheckoutVisitor(visitorIp(ctx.request) ?? "", playgroundSession(ctx) ?? "", run,
    playgroundCheckoutBindingsFromLocals(ctx.locals));
}

/** A finished playground payment is shown only to the visitor session that started it. */
async function playgroundSeesCheckout(ctx: ServerCartContext, checkout: GuestCheckoutProjection): Promise<boolean> {
  const terminal = checkout.state === "paid" || checkout.order !== null;
  if (!terminal) return true;
  return Boolean(checkout.attemptId) && await playgroundAttemptBelongsToVisitor(
    checkout.attemptId!,
    playgroundSession(ctx) ?? "",
    playgroundCheckoutBindingsFromLocals(ctx.locals),
    envOf(ctx.locals),
  );
}

export const PLAYGROUND_CHECKOUT: DemoCheckout = {
  shipping: PLAYGROUND_FLAT_RATE_SHIPPING,
  admission: (locals) => playgroundCheckoutAdmission(true, playgroundCheckoutConfigured(envOf(locals))),
  visitor: (ctx) => playgroundSession(ctx) ?? "",

  async refuseStart(ctx) {
    if (!playgroundCheckoutConfigured(envOf(ctx.locals))) return null;
    if (!visitorIp(ctx.request)) return "UNAVAILABLE";
    const limiter = (ctx.locals as { __playgroundCheckoutLimiter?: unknown }).__playgroundCheckoutLimiter;
    return await checkoutLimited(ctx.request, limiter) ? "RATE_LIMITED" : null;
  },

  async guard(ctx, { route, key, send, readCheckout }) {
    const isStart = route === "start" || route === "addons";
    const sessionId = playgroundSession(ctx) ?? "";
    const bindings = playgroundCheckoutBindingsFromLocals(ctx.locals);
    const env = envOf(ctx.locals);
    const cartId = isStart ? cartKeyId(key) : null;
    let startLease: PlaygroundCheckoutAttemptLease | null = null;
    let canBindZeroDollar = false;
    let priorAttemptId: string | null = null;
    try {
      if (isStart) {
        if (!bindings || !sessionId || !cartId || !key) return UNAVAILABLE;
        try {
          startLease = await bindings.reserve(playgroundCartStartLockKey(cartId), sessionId, playgroundNow(env));
        } catch {
          return UNAVAILABLE;
        }
        // Fail closed before touching Commerce when another start holds this cart's lease.
        if (!startLease) return UNAVAILABLE;
        const before = await visitorScope(ctx, readCheckout);
        if (!before.ok) return before;
        // Refuse unauthorized terminal replays before invoking Commerce start.
        if (!(await playgroundSeesCheckout(ctx, before.checkout))) return UNAVAILABLE;
        if (isFreshCheckoutStartState(before.checkout)) {
          canBindZeroDollar = true;
          priorAttemptId = before.checkout.attemptId;
        }
      }
      const answer = await visitorScope(ctx, send);
      if (!answer.ok) return answer;
      const { checkout } = answer;
      if (
        canBindZeroDollar &&
        startLease &&
        isZeroDollarCompletedCheckout(checkout) &&
        checkout.attemptId &&
        checkout.attemptId !== priorAttemptId
      ) {
        try {
          if (await startLease.verify(() => playgroundNow(env))) {
            await bindPlaygroundAttemptIfAbsent(checkout.attemptId, sessionId, bindings, env);
          }
        } catch {
          return UNAVAILABLE;
        }
      }
      return await playgroundSeesCheckout(ctx, checkout) ? answer : { ...UNAVAILABLE, otherVisitor: true };
    } finally {
      if (startLease) await startLease.release().catch(() => {});
    }
  },
};
