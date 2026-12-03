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
