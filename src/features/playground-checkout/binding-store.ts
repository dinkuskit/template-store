import { COMMERCE_PLUGIN_ID } from "@dinkuskit/commerce";
import { PluginStorageRepository } from "emdash";

import {
  playgroundCheckoutBindingsFromLocals,
  publishPlaygroundCheckoutBindings,
  type PlaygroundCheckoutAttemptLease,
  type PlaygroundCheckoutBindingRecord,
  type PlaygroundCheckoutBindingStore,
} from "./binding-auth.js";
export type {
  PlaygroundCheckoutAttemptLease,
  PlaygroundCheckoutBindingRecord,
  PlaygroundCheckoutBindingStore,
} from "./binding-auth.js";

/** The playground keeps its own checkout bindings under Commerce's package id; store-generation.ts skips them. */
export const PLAYGROUND_BINDINGS_COLLECTION = "playground_checkout_bindings";
const PLAYGROUND_RESERVATIONS_COLLECTION = "playground_checkout_reservations";
const RESERVATION_TTL_MS = 60_000;

type AttemptReservationRecord = {
  sessionId: string;
  leaseId: string;
  expiresAt: number;
};

export function playgroundCheckoutBindingStore(
  db: ConstructorParameters<typeof PluginStorageRepository>[0],
): PlaygroundCheckoutBindingStore {
  const repository = new PluginStorageRepository<PlaygroundCheckoutBindingRecord>(
    db,
    COMMERCE_PLUGIN_ID,
    PLAYGROUND_BINDINGS_COLLECTION,
    [],
  );
  const reservations = new PluginStorageRepository<AttemptReservationRecord>(
    db,
    COMMERCE_PLUGIN_ID,
    PLAYGROUND_RESERVATIONS_COLLECTION,
    [],
  );
  const makeLease = (attemptId: string, sessionId: string, leaseId: string, revision: string): PlaygroundCheckoutAttemptLease => ({
    async release() {
      // Retry once on transient storage error so a single delete hiccup does not strand the reservation.
      try {
        await reservations.compareAndDelete(attemptId, revision);
      } catch {
        await reservations.compareAndDelete(attemptId, revision).catch(() => {});
      }
    },
    async verify(nowFn: () => number = Date.now) {
      const current = await reservations.getVersioned(attemptId);
      // Sample clock AFTER storage I/O so a lease that expires during readback never verifies true.
      const nowAfterRead = nowFn();
      return Boolean(
        current &&
        current.revision === revision &&
        current.value.sessionId === sessionId &&
        current.value.leaseId === leaseId &&
        current.value.expiresAt > nowAfterRead,
      );
    },
  });
  return {
    async get(attemptId) {
      const value = await repository.get(attemptId);
      return value?.recordKind === "playground-checkout-binding" ? value : null;
    },
    async put(attemptId, value) {
      await repository.put(attemptId, value);
    },
    async reserve(attemptId, sessionId, nowMs): Promise<PlaygroundCheckoutAttemptLease | null> {
      const leaseId = crypto.randomUUID();
      const next: AttemptReservationRecord = { sessionId, leaseId, expiresAt: nowMs + RESERVATION_TTL_MS };
      const inserted = await reservations.compareAndSet(attemptId, null, next);
      if (inserted.applied) {
        return makeLease(attemptId, sessionId, leaseId, inserted.revision);
      }
      const existing = await reservations.getVersioned(attemptId);
      // Never allow a competing visitor to reclaim another visitor's attempt reservation.
      // Allow ONLY the same visitor to reclaim a stale reservation past RESERVATION_TTL_MS
      // so a dead worker or failed delete cannot permanently deadlock retries.
      if (!existing || existing.value.sessionId !== sessionId || existing.value.expiresAt > nowMs) {
        return null;
      }
      const reclaimed = await reservations.compareAndSet(attemptId, existing.revision, next);
      if (!reclaimed.applied) return null;
      return makeLease(attemptId, sessionId, leaseId, reclaimed.revision);
    },
  };
}

/**
 * The one persistent binding store for this request. The middleware calls this
 * before dispatching a checkout route, which publishes the store on `locals`;
 * the store's own cart and checkout pages read that same store back with
 * `playgroundCheckoutBindingsFromLocals`, so start (which writes the binding)
 * and every cart read (which authorizes against it) share one store.
 * Non-playground requests get `undefined`, which authorizes nothing.
 */
export function playgroundCheckoutBindingsFor(locals: unknown): PlaygroundCheckoutBindingStore | undefined {
  const existing = playgroundCheckoutBindingsFromLocals(locals);
  if (existing) return existing;
  if (!locals || typeof locals !== "object") return undefined;
  const scoped = locals as { __playgroundDb?: unknown; __playgroundCheckoutDb?: unknown };
  const targetDb = scoped.__playgroundCheckoutDb ?? scoped.__playgroundDb;
  if (!targetDb) return undefined;
  const store = playgroundCheckoutBindingStore(targetDb as ConstructorParameters<typeof PluginStorageRepository>[0]);
  publishPlaygroundCheckoutBindings(locals, store);
  return store;
}
