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

type AttemptReservationRecord = {
  sessionId: string;
  leaseId: string;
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
  return {
    async get(attemptId) {
      const value = await repository.get(attemptId);
      return value?.recordKind === "playground-checkout-binding" ? value : null;
    },
    async put(attemptId, value) {
      await repository.put(attemptId, value);
    },
    async reserve(attemptId, sessionId): Promise<PlaygroundCheckoutAttemptLease | null> {
      const leaseId = crypto.randomUUID();
      const next: AttemptReservationRecord = { sessionId, leaseId };
      // Exclusive unreleased reservation: never reclaimed by a competing handle while this
      // attempt is in flight (released strictly by the owning caller in finally).
      const inserted = await reservations.compareAndSet(attemptId, null, next);
      if (!inserted.applied) return null;
      return {
        async release() {
          await reservations.compareAndDelete(attemptId, inserted.revision).catch(() => {});
        },
        async verify() {
          const current = await reservations.getVersioned(attemptId);
          return Boolean(
            current &&
            current.revision === inserted.revision &&
            current.value.sessionId === sessionId &&
            current.value.leaseId === leaseId,
          );
        },
      };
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
  const scoped = locals as { __playgroundDb?: unknown };
  if (!scoped.__playgroundDb) return undefined;
  const store = playgroundCheckoutBindingStore(scoped.__playgroundDb as ConstructorParameters<typeof PluginStorageRepository>[0]);
  publishPlaygroundCheckoutBindings(locals, store);
  return store;
}
