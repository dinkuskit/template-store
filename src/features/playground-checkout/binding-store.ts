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
const COMMITTED_RESERVATION_TTL_MS = 24 * 60 * 60_000;
export const SHARED_CHECKOUT_DO_NAME = "__dinkus_playground_checkout_tenant_v1__;internal";

type AttemptReservationRecord = {
  sessionId: string;
  leaseId: string;
  expiresAt: number;
  committed?: boolean;
};

export type SharedCheckoutSqlStub = {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; changes?: number }> | { rows: Record<string, unknown>[]; changes?: number };
};

export type SharedCheckoutDoNamespace = {
  idFromName(name: string): unknown;
  get(id: unknown): Partial<SharedCheckoutSqlStub>;
};

/**
 * Host-scoped durable checkout binding + reservation store backed by a single shared Durable Object
 * (`EmDashPreviewDB`) across all visitors and all Worker isolates on the playground deployment.
 */
export function sharedPlaygroundCheckoutBindingStore(
  stub: SharedCheckoutSqlStub,
): PlaygroundCheckoutBindingStore {
  let schemaReady: Promise<void> | null = null;
  const ensureSchema = (): Promise<void> => {
    if (!schemaReady) {
      schemaReady = (async () => {
        await stub.query(
          "CREATE TABLE IF NOT EXISTS playground_checkout_bindings (attempt_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, expires_at INTEGER NOT NULL)",
        );
        await stub.query(
          "CREATE TABLE IF NOT EXISTS playground_checkout_reservations (attempt_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, lease_id TEXT NOT NULL, revision TEXT NOT NULL, expires_at INTEGER NOT NULL, committed INTEGER NOT NULL DEFAULT 0)",
        );
      })().catch((error: unknown) => {
        schemaReady = null;
        throw error;
      });
    }
    return schemaReady;
  };
  const makeSharedLease = (
    attemptId: string,
    sessionId: string,
    leaseId: string,
    initialRevision: string,
    initiallyCommitted: boolean,
  ): PlaygroundCheckoutAttemptLease => {
    let revision = initialRevision;
    let isCommitted = initiallyCommitted;
    return {
      async release() {
        // Never delete a committed ownership lock (preserving durable attempt ownership after dispatch/put failure).
        if (isCommitted) return;
        await ensureSchema();
        try {
          await stub.query(
            "DELETE FROM playground_checkout_reservations WHERE attempt_id = ? AND revision = ? AND committed = 0",
            [attemptId, revision],
          );
        } catch {
          try {
            await stub.query(
              "DELETE FROM playground_checkout_reservations WHERE attempt_id = ? AND revision = ? AND committed = 0",
              [attemptId, revision],
            );
          } catch {
            // Best-effort retry failed; reservation expires naturally.
          }
        }
      },
      async verify(nowFn: () => number = Date.now) {
        await ensureSchema();
        const result = await stub.query(
          "SELECT session_id, lease_id, revision, expires_at, committed FROM playground_checkout_reservations WHERE attempt_id = ?",
          [attemptId],
        );
        const nowAfterRead = nowFn();
        const row = result.rows[0];
        if (!row) return false;
        const rowCommitted = Number(row.committed) === 1;
        if (rowCommitted) {
          return row.session_id === sessionId;
        }
        return (
          row.revision === revision &&
          row.session_id === sessionId &&
          row.lease_id === leaseId &&
          typeof row.expires_at === "number" &&
          row.expires_at > nowAfterRead
        );
      },
      async commitOwnership(expiresAt?: number) {
        isCommitted = true;
        await ensureSchema();
        const nextRevision = crypto.randomUUID();
        const floorExpiry = expiresAt ?? (Date.now() + COMMITTED_RESERVATION_TTL_MS);
        const updated = await stub.query(
          "UPDATE playground_checkout_reservations SET committed = 1, revision = ?, expires_at = CASE WHEN expires_at > ? THEN expires_at ELSE ? END WHERE attempt_id = ? AND revision = ?",
          [nextRevision, floorExpiry, floorExpiry, attemptId, revision],
        );
        if ((updated.changes ?? 0) > 0) {
          revision = nextRevision;
        }
      },
    };
  };
  return {
    async get(attemptId) {
      await ensureSchema();
      const result = await stub.query(
        "SELECT attempt_id, session_id, expires_at FROM playground_checkout_bindings WHERE attempt_id = ?",
        [attemptId],
      );
      const row = result.rows[0];
      if (!row || typeof row.session_id !== "string" || typeof row.expires_at !== "number") return null;
      return {
        recordKind: "playground-checkout-binding",
        attemptId,
        sessionId: row.session_id,
        expiresAt: row.expires_at,
      };
    },
    async put(attemptId, value) {
      await ensureSchema();
      await stub.query(
        "INSERT INTO playground_checkout_bindings (attempt_id, session_id, expires_at) VALUES (?, ?, ?) ON CONFLICT(attempt_id) DO UPDATE SET session_id = excluded.session_id, expires_at = excluded.expires_at",
        [attemptId, value.sessionId, value.expiresAt],
      );
    },
    async reserve(attemptId, sessionId, nowMs): Promise<PlaygroundCheckoutAttemptLease | null> {
      await ensureSchema();
      const leaseId = crypto.randomUUID();
      const revision = crypto.randomUUID();
      const expiresAt = nowMs + RESERVATION_TTL_MS;
      const inserted = await stub.query(
        "INSERT INTO playground_checkout_reservations (attempt_id, session_id, lease_id, revision, expires_at, committed) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(attempt_id) DO NOTHING",
        [attemptId, sessionId, leaseId, revision, expiresAt],
      );
      if ((inserted.changes ?? 0) > 0) {
        return makeSharedLease(attemptId, sessionId, leaseId, revision, false);
      }
      const existingResult = await stub.query(
        "SELECT session_id, lease_id, revision, expires_at, committed FROM playground_checkout_reservations WHERE attempt_id = ?",
        [attemptId],
      );
      const existing = existingResult.rows[0];
      if (!existing || existing.session_id !== sessionId) return null;
      // Never overwrite or allow deleting a committed ownership record; same-visitor retry gets a
      // non-deleting lease that preserves durable ownership even if the retry later fails.
      if (Number(existing.committed) === 1) {
        return makeSharedLease(
          attemptId,
          sessionId,
          String(existing.lease_id),
          String(existing.revision),
          true,
        );
      }
      if (typeof existing.expires_at !== "number" || existing.expires_at > nowMs) return null;
      const reclaimed = await stub.query(
        "UPDATE playground_checkout_reservations SET lease_id = ?, revision = ?, expires_at = ? WHERE attempt_id = ? AND revision = ? AND session_id = ? AND committed = 0 AND expires_at <= ?",
        [leaseId, revision, expiresAt, attemptId, existing.revision, sessionId, nowMs],
      );
      if ((reclaimed.changes ?? 0) === 0) return null;
      return makeSharedLease(attemptId, sessionId, leaseId, revision, false);
    },
  };
}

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
  const makeLease = (
    attemptId: string,
    sessionId: string,
    leaseId: string,
    initialRevision: string,
    initiallyCommitted: boolean,
  ): PlaygroundCheckoutAttemptLease => {
    let revision = initialRevision;
    let isCommitted = initiallyCommitted;
    return {
      async release() {
        // Never delete a committed ownership lock so a retry failure cannot wipe the sole durable owner record.
        if (isCommitted) return;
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
        if (!current) return false;
        if (current.value.committed === true) {
          return current.value.sessionId === sessionId;
        }
        return Boolean(
          current.revision === revision &&
          current.value.sessionId === sessionId &&
          current.value.leaseId === leaseId &&
          current.value.expiresAt > nowAfterRead,
        );
      },
      async commitOwnership(expiresAt?: number) {
        isCommitted = true;
        const current = await reservations.getVersioned(attemptId);
        if (!current || current.revision !== revision || current.value.sessionId !== sessionId) return;
        const next: AttemptReservationRecord = {
          sessionId,
          leaseId,
          expiresAt: Math.max(current.value.expiresAt, expiresAt ?? (Date.now() + COMMITTED_RESERVATION_TTL_MS)),
          committed: true,
        };
        const updated = await reservations.compareAndSet(attemptId, revision, next);
        if (updated.applied) revision = updated.revision;
      },
    };
  };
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
        return makeLease(attemptId, sessionId, leaseId, inserted.revision, false);
      }
      const existing = await reservations.getVersioned(attemptId);
      // Never allow a competing visitor to reclaim another visitor's attempt reservation.
      if (!existing || existing.value.sessionId !== sessionId) {
        return null;
      }
      // Never replace or allow deleting a committed ownership record; return a non-deleting lease for the same visitor.
      if (existing.value.committed === true) {
        return makeLease(attemptId, sessionId, existing.value.leaseId, existing.revision, true);
      }
      // Allow ONLY the same visitor to reclaim an uncommitted stale reservation past RESERVATION_TTL_MS.
      if (existing.value.expiresAt > nowMs) {
        return null;
      }
      const reclaimed = await reservations.compareAndSet(attemptId, existing.revision, next);
      if (!reclaimed.applied) return null;
      return makeLease(attemptId, sessionId, leaseId, reclaimed.revision, false);
    },
  };
}

export function resolveSharedPlaygroundCheckoutStore(env: Record<string, unknown> | undefined): PlaygroundCheckoutBindingStore | undefined {
  const ns = env?.PLAYGROUND_DB as Partial<SharedCheckoutDoNamespace> | undefined;
  if (typeof ns?.idFromName !== "function" || typeof ns.get !== "function") return undefined;
  const stub = ns.get(ns.idFromName(SHARED_CHECKOUT_DO_NAME));
  if (typeof stub?.query !== "function") return undefined;
  return sharedPlaygroundCheckoutBindingStore(stub as SharedCheckoutSqlStub);
}

/**
 * The one persistent binding store for this request. Requires a host-scoped shared checkout store
 * (already published on `locals`, resolved from the shared `PLAYGROUND_DB` Durable Object, or via
 * `locals.__playgroundCheckoutDb`) so all visitors and Worker isolates serialize on one durable store.
 * Never falls back to per-visitor `locals.__playgroundDb`; non-playground or unconfigured requests
 * get `undefined`, which authorizes nothing.
 */
export function playgroundCheckoutBindingsFor(locals: unknown): PlaygroundCheckoutBindingStore | undefined {
  const existing = playgroundCheckoutBindingsFromLocals(locals);
  if (existing) return existing;
  if (!locals || typeof locals !== "object") return undefined;
  const scoped = locals as {
    __playgroundCheckoutDb?: unknown;
    __playgroundEnv?: Record<string, unknown>;
  };
  const sharedFromDo = resolveSharedPlaygroundCheckoutStore(scoped.__playgroundEnv);
  if (sharedFromDo) {
    publishPlaygroundCheckoutBindings(locals, sharedFromDo);
    return sharedFromDo;
  }
  if (scoped.__playgroundCheckoutDb) {
    const store = playgroundCheckoutBindingStore(scoped.__playgroundCheckoutDb as ConstructorParameters<typeof PluginStorageRepository>[0]);
    publishPlaygroundCheckoutBindings(locals, store);
    return store;
  }
  return undefined;
}
