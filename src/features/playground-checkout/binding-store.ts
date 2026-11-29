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

export function playgroundCheckoutBindingStore(
  db: ConstructorParameters<typeof PluginStorageRepository>[0],
): PlaygroundCheckoutBindingStore {
  const repository = new PluginStorageRepository<PlaygroundCheckoutBindingRecord>(
    db,
    COMMERCE_PLUGIN_ID,
    PLAYGROUND_BINDINGS_COLLECTION,
    [],
  );
  const readable = (value: PlaygroundCheckoutBindingRecord | null | undefined) =>
    value?.recordKind === "playground-checkout-binding" ? value : null;
  return {
    async get(attemptId) {
      return readable(await repository.get(attemptId));
    },
    async put(attemptId, value) {
      await repository.put(attemptId, value);
    },
    async getVersioned(attemptId) {
      const versioned = await repository.getVersioned(attemptId);
      const value = readable(versioned?.value);
      return value && versioned ? { value, revision: versioned.revision } : null;
    },
    async compareAndSet(attemptId, expectedRevision, value) {
      const result = await repository.compareAndSet(attemptId, expectedRevision, value);
      return result.applied ? { applied: true, revision: result.revision } : { applied: false };
    },
    async compareAndDelete(attemptId, expectedRevision) {
      const result = await repository.compareAndDelete(attemptId, expectedRevision);
      return result.applied;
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
