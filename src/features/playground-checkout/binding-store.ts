import { COMMERCE_PLUGIN_ID } from "@dinkuskit/commerce";
import { PluginStorageRepository } from "emdash";

import {
  playgroundCheckoutBindingsFromLocals,
  publishPlaygroundCheckoutBindings,
  type PlaygroundCheckoutBindingRecord,
  type PlaygroundCheckoutBindingStore,
} from "./binding-auth.js";
export type { PlaygroundCheckoutBindingRecord, PlaygroundCheckoutBindingStore } from "./binding-auth.js";

/** The playground keeps its own checkout bindings under Commerce's package id; store-generation.ts skips them. */
export const PLAYGROUND_BINDINGS_COLLECTION = "playground_checkout_bindings";
const PLAYGROUND_RESERVATIONS_COLLECTION = "playground_checkout_reservations";
const RESERVATION_TTL_MS = 60_000;

type AttemptReservationRecord = {
  sessionId: string;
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
  return {
    async get(attemptId) {
      const value = await repository.get(attemptId);
      return value?.recordKind === "playground-checkout-binding" ? value : null;
    },
    async put(attemptId, value) {
      await repository.put(attemptId, value);
    },
    async reserve(attemptId, sessionId, nowMs) {
      const next: AttemptReservationRecord = { sessionId, expiresAt: nowMs + RESERVATION_TTL_MS };
      const inserted = await reservations.compareAndSet(attemptId, null, next);
      if (inserted.applied) {
        return async () => {
          await reservations.compareAndDelete(attemptId, inserted.revision).catch(() => {});
        };
      }
      const existing = await reservations.getVersioned(attemptId);
      if (!existing || existing.value.expiresAt > nowMs) return null;
      const reclaimed = await reservations.compareAndSet(attemptId, existing.revision, next);
      if (!reclaimed.applied) return null;
      return async () => {
        await reservations.compareAndDelete(attemptId, reclaimed.revision).catch(() => {});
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
