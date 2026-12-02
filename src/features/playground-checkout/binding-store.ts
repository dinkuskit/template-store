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
 * Optionally reads unexpired pre-upgrade bindings from the visitor's legacy DB on miss (migrating
 * them into the shared store on read), while all reservations and writes serialize strictly on the DO.
 */
export function sharedPlaygroundCheckoutBindingStore(
  stub: SharedCheckoutSqlStub,
  getLegacyDb?: () => unknown,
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
  const readReservationRow = async (attemptId: string): Promise<Record<string, unknown> | undefined> => {
    const result = await stub.query(
      "SELECT session_id, lease_id, revision, expires_at, committed FROM playground_checkout_reservations WHERE attempt_id = ?",
      [attemptId],
    );
    return result.rows[0];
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
        const row = await readReservationRow(attemptId);
        const nowAfterRead = nowFn();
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
        await ensureSchema();
        const nextRevision = crypto.randomUUID();
        const floorExpiry = expiresAt ?? (Date.now() + COMMITTED_RESERVATION_TTL_MS);
        const updated = await stub.query(
          "UPDATE playground_checkout_reservations SET committed = 1, revision = ?, expires_at = CASE WHEN expires_at > ? THEN expires_at ELSE ? END WHERE attempt_id = ? AND session_id = ? AND (revision = ? OR committed = 1)",
          [nextRevision, floorExpiry, floorExpiry, attemptId, sessionId, revision],
        );
        let applied = typeof updated.changes === "number" ? updated.changes > 0 : false;
        if (updated.changes === undefined) {
          const after = await readReservationRow(attemptId);
          applied = Boolean(after && Number(after.committed) === 1 && after.session_id === sessionId);
          if (applied && typeof after?.revision === "string") {
            revision = after.revision;
          }
        } else if (applied) {
          revision = nextRevision;
        }
        if (!applied) {
          throw new Error("Checkout attempt reservation lost");
        }
        isCommitted = true;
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
      if (row && typeof row.session_id === "string" && typeof row.expires_at === "number") {
        return {
          recordKind: "playground-checkout-binding",
          attemptId,
          sessionId: row.session_id,
          expiresAt: row.expires_at,
        };
      }
      // Reconcile committed reservations (e.g. after an ambiguous dispatch or failed binding put)
      // so the owning visitor can look up their attempt while other visitors stay rejected.
      const resRow = await readReservationRow(attemptId);
      if (
        resRow &&
        Number(resRow.committed) === 1 &&
        typeof resRow.session_id === "string" &&
        typeof resRow.expires_at === "number"
      ) {
        return {
          recordKind: "playground-checkout-binding",
          attemptId,
          sessionId: resRow.session_id,
          expiresAt: resRow.expires_at,
        };
      }
      // Read fallback for unexpired pre-upgrade bindings stored in the visitor's legacy DB;
      // opportunistically migrate into the shared DO without overwriting existing DO rows.
      const legacyDb = getLegacyDb?.();
      if (legacyDb) {
        const legacyRecord = await playgroundCheckoutBindingStore(
          legacyDb as ConstructorParameters<typeof PluginStorageRepository>[0],
        ).get(attemptId).catch(() => null);
        if (legacyRecord) {
          await Promise.resolve(
            stub.query(
              "INSERT INTO playground_checkout_bindings (attempt_id, session_id, expires_at) VALUES (?, ?, ?) ON CONFLICT(attempt_id) DO NOTHING",
              [attemptId, legacyRecord.sessionId, legacyRecord.expiresAt],
            ),
          ).catch(() => {});
          return legacyRecord;
        }
      }
      return null;
    },
    async put(attemptId, value) {
      await ensureSchema();
      const written = await stub.query(
        "INSERT INTO playground_checkout_bindings (attempt_id, session_id, expires_at) VALUES (?, ?, ?) ON CONFLICT(attempt_id) DO UPDATE SET expires_at = excluded.expires_at WHERE playground_checkout_bindings.session_id = excluded.session_id",
        [attemptId, value.sessionId, value.expiresAt],
      );
      if (written.changes === 0 || written.changes === undefined) {
        const check = await stub.query(
          "SELECT session_id FROM playground_checkout_bindings WHERE attempt_id = ?",
          [attemptId],
        );
        const owner = check.rows[0]?.session_id;
        if (owner !== value.sessionId) {
          throw new Error("Checkout binding owned by another visitor");
        }
      }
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
      if (typeof inserted.changes === "number" && inserted.changes > 0) {
        return makeSharedLease(attemptId, sessionId, leaseId, revision, false);
      }
      const existing = await readReservationRow(attemptId);
      if (!existing) return null;
      // When the SQL stub omits `changes`, confirm our own fresh insert by matching our unique leaseId + revision.
      if (existing.session_id === sessionId && existing.lease_id === leaseId && existing.revision === revision) {
        return makeSharedLease(attemptId, sessionId, leaseId, revision, false);
      }
      if (existing.session_id !== sessionId) return null;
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
      if (typeof reclaimed.changes === "number") {
        if (reclaimed.changes === 0) return null;
        return makeSharedLease(attemptId, sessionId, leaseId, revision, false);
      }
      const afterReclaim = await readReservationRow(attemptId);
      if (
        afterReclaim &&
        afterReclaim.session_id === sessionId &&
        afterReclaim.lease_id === leaseId &&
        afterReclaim.revision === revision
      ) {
        return makeSharedLease(attemptId, sessionId, leaseId, revision, false);
      }
      return null;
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
        const current = await reservations.getVersioned(attemptId);
        if (!current || current.value.sessionId !== sessionId) {
          throw new Error("Checkout attempt reservation lost");
        }
        if (current.value.committed !== true && current.revision !== revision) {
          throw new Error("Checkout attempt reservation lost");
        }
        const next: AttemptReservationRecord = {
          sessionId,
          leaseId: current.value.leaseId,
          expiresAt: Math.max(current.value.expiresAt, expiresAt ?? (Date.now() + COMMITTED_RESERVATION_TTL_MS)),
          committed: true,
        };
        const updated = await reservations.compareAndSet(attemptId, current.revision, next);
        if (!updated.applied) {
          const after = await reservations.getVersioned(attemptId);
          if (!after || after.value.committed !== true || after.value.sessionId !== sessionId) {
            throw new Error("Checkout attempt reservation lost");
          }
          revision = after.revision;
        } else {
          revision = updated.revision;
        }
        isCommitted = true;
      },
    };
  };
  return {
    async get(attemptId) {
      const value = await repository.get(attemptId);
      if (value?.recordKind === "playground-checkout-binding") return value;
      const res = await reservations.get(attemptId);
      if (res?.committed === true) {
        return {
          recordKind: "playground-checkout-binding",
          attemptId,
          sessionId: res.sessionId,
          expiresAt: res.expiresAt,
        };
      }
      return null;
    },
    async put(attemptId, value) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const existing = await repository.getVersioned(attemptId);
        if (existing && existing.value.recordKind === "playground-checkout-binding" && existing.value.sessionId !== value.sessionId) {
          throw new Error("Checkout binding owned by another visitor");
        }
        const written = await repository.compareAndSet(attemptId, existing ? existing.revision : null, value);
        if (written.applied) return;
      }
      throw new Error("Checkout binding write conflict");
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

export function resolveSharedPlaygroundCheckoutStore(
  env: Record<string, unknown> | undefined,
  getLegacyDb?: () => unknown,
): PlaygroundCheckoutBindingStore | undefined {
  const ns = env?.PLAYGROUND_DB as Partial<SharedCheckoutDoNamespace> | undefined;
  if (typeof ns?.idFromName !== "function" || typeof ns.get !== "function") return undefined;
  const stub = ns.get(ns.idFromName(SHARED_CHECKOUT_DO_NAME));
  if (typeof stub?.query !== "function") return undefined;
  return sharedPlaygroundCheckoutBindingStore(stub as SharedCheckoutSqlStub, getLegacyDb);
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
    __playgroundDb?: unknown;
    __playgroundCheckoutDb?: unknown;
    __playgroundEnv?: Record<string, unknown>;
  };
  const sharedFromDo = resolveSharedPlaygroundCheckoutStore(
    scoped.__playgroundEnv,
    () => scoped.__playgroundDb,
  );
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
