export type PlaygroundCheckoutBindingRecord = {
  recordKind: "playground-checkout-binding";
  attemptId: string;
  sessionId: string;
  expiresAt: number;
  /** True while held by a pre-Payments claim lease before Payments confirms a deadline. */
  provisional?: true;
};

export type PlaygroundCheckoutAttemptLease = {
  release(): Promise<void>;
  verify(nowFn?: () => number): Promise<boolean>;
  commitOwnership?(expiresAt?: number): Promise<void>;
};

export type PlaygroundCheckoutBindingRevision = {
  value: PlaygroundCheckoutBindingRecord;
  revision: string;
};

export type PlaygroundCheckoutBindingWrite =
  | { applied: true; revision: string }
  | { applied: false };

export type PlaygroundCheckoutBindingStore = {
  get(attemptId: string): Promise<PlaygroundCheckoutBindingRecord | null>;
  put(attemptId: string, value: PlaygroundCheckoutBindingRecord): Promise<void>;
  reserve(attemptId: string, sessionId: string, nowMs: number): Promise<PlaygroundCheckoutAttemptLease | null>;
  /** Required for atomic claim and monotonic update across Workers. */
  getVersioned(attemptId: string): Promise<PlaygroundCheckoutBindingRevision | null>;
  compareAndSet(
    attemptId: string,
    expectedRevision: string | null,
    value: PlaygroundCheckoutBindingRecord,
  ): Promise<PlaygroundCheckoutBindingWrite>;
  compareAndDelete(attemptId: string, expectedRevision: string): Promise<boolean>;
};

const BINDINGS_LOCAL = "__playgroundCheckoutBindings";

/** The request's published binding store, only on a playground request. Portable: no storage imports. */
export function playgroundCheckoutBindingsFromLocals(locals: unknown): PlaygroundCheckoutBindingStore | undefined {
  if (!locals || typeof locals !== "object") return undefined;
  const scoped = locals as Record<string, unknown>;
  if (!scoped.__playgroundDb) return undefined;
  const store = scoped[BINDINGS_LOCAL] as Partial<PlaygroundCheckoutBindingStore> | undefined;
  return store
    && typeof store.get === "function"
    && typeof store.put === "function"
    && typeof store.reserve === "function"
    && typeof store.getVersioned === "function"
    && typeof store.compareAndSet === "function"
    && typeof store.compareAndDelete === "function"
    ? store as PlaygroundCheckoutBindingStore
    : undefined;
}

export function publishPlaygroundCheckoutBindings(locals: unknown, store: PlaygroundCheckoutBindingStore): void {
  (locals as Record<string, unknown>)[BINDINGS_LOCAL] = store;
}

export function playgroundNow(env: Record<string, unknown> = (globalThis as {
  __dinkusPlaygroundEnv?: Record<string, unknown>;
}).__dinkusPlaygroundEnv ?? process.env): number {
  const fallback = process.env;
  const override = env.DINKUS_LOCAL_PROOF === "1" &&
      typeof (env.DINKUS_LOCAL_PROOF_NOW ?? fallback.DINKUS_LOCAL_PROOF_NOW) === "string"
    ? Number(env.DINKUS_LOCAL_PROOF_NOW ?? fallback.DINKUS_LOCAL_PROOF_NOW)
    : NaN;
  return Number.isFinite(override) ? override : Date.now();
}

export const ZERO_DOLLAR_BINDING_TTL_MS = 24 * 60 * 60_000;

/** Reservation key serializing checkout `start` transitions per cart capability id in the shared binding store. */
export function playgroundCartStartLockKey(cartId: string): string {
  return `cart-start:${cartId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * True only when a cart has no active or completed attempt before `start` runs
 * (either fresh with `attemptId === null`, or `released-retry` awaiting a successor attempt).
 */
export function isFreshCheckoutStartState(checkout: unknown): boolean {
  if (!isRecord(checkout)) return false;
  if (checkout.state === "paid" || (checkout.order !== null && checkout.order !== undefined)) {
    return false;
  }
  if (checkout.attemptId === null) {
    return checkout.state === "pending";
  }
  return typeof checkout.attemptId === "string"
    && checkout.attemptId.length > 0
    && checkout.state === "released-retry"
    && checkout.retryAfter === checkout.attemptId;
}

function isZeroMoney(value: unknown): boolean {
  return isRecord(value)
    && typeof value.currency === "string"
    && value.currency.length > 0
    && value.currency.length <= 16
    && typeof value.minor === "string"
    && value.minor === "0";
}

/**
 * True only when a checkout projection is a completed ($0) order with no payment redirect.
 * Every present total field must agree on zero minor units, and at least one total must be present.
 */
export function isZeroDollarCompletedCheckout(checkout: unknown): boolean {
  if (!isRecord(checkout)) return false;
  if (checkout.state !== "paid") return false;
  if (typeof checkout.attemptId !== "string" || checkout.attemptId.length === 0) return false;
  if (checkout.redirectUrl !== null && checkout.redirectUrl !== undefined) return false;
  if (!isRecord(checkout.order)) return false;
  const order = checkout.order;
  const totals: unknown[] = [];
  if (order.total !== undefined && order.total !== null) totals.push(order.total);
  if (checkout.total !== undefined && checkout.total !== null) totals.push(checkout.total);
  if (isRecord(checkout.pricing) && checkout.pricing.finalTotal !== undefined && checkout.pricing.finalTotal !== null) {
    totals.push(checkout.pricing.finalTotal);
  }
  if (isRecord(order.pricing) && order.pricing.finalTotal !== undefined && order.pricing.finalTotal !== null) {
    totals.push(order.pricing.finalTotal);
  }
  return totals.length > 0 && totals.every(isZeroMoney);
}

/**
 * Atomically binds an unbound attempt to the starting visitor session (insert-if-absent).
 * Never overwrites another visitor's binding or resurrects an expired binding.
 */
export async function bindPlaygroundAttemptIfAbsent(
  attemptId: string,
  sessionId: string,
  bindings?: PlaygroundCheckoutBindingStore,
  env?: Record<string, unknown>,
  ttlMs: number = ZERO_DOLLAR_BINDING_TTL_MS,
): Promise<boolean> {
  if (!bindings || !attemptId || !sessionId || !Number.isFinite(ttlMs) || ttlMs <= 0) return false;
  const existing = await bindings.get(attemptId);
  const now = playgroundNow(env);
  if (existing) {
    return existing.sessionId === sessionId && existing.expiresAt > now;
  }
  const record: PlaygroundCheckoutBindingRecord = {
    recordKind: "playground-checkout-binding",
    attemptId,
    sessionId,
    expiresAt: now + ttlMs,
  };
  const written = await bindings.compareAndSet(attemptId, null, record);
  if (written.applied) return true;
  const current = await bindings.get(attemptId);
  const nowAfter = playgroundNow(env);
  return Boolean(current && current.sessionId === sessionId && current.expiresAt > nowAfter);
}

export async function playgroundAttemptBelongsToVisitor(
  attemptId: string,
  sessionId: string,
  bindings?: PlaygroundCheckoutBindingStore,
  env?: Record<string, unknown>,
): Promise<boolean> {
  if (!bindings || !sessionId) return false;
  const binding = await bindings.get(attemptId);
  return Boolean(binding && binding.expiresAt > playgroundNow(env) && binding.sessionId === sessionId);
}
