import { COMMERCE_PLUGIN_ID } from "@dinkuskit/commerce";
import { PluginStorageRepository } from "emdash";

import {
  playgroundCheckoutBindingsFromLocals,
  playgroundNow,
  publishPlaygroundCheckoutBindings,
  type PlaygroundCheckoutAttemptLease,
  type PlaygroundCheckoutBindingRecord,
  type PlaygroundCheckoutBindingRevision,
  type PlaygroundCheckoutBindingStore,
} from "./binding-auth.js";
export type {
  PlaygroundCheckoutAttemptLease,
  PlaygroundCheckoutBindingRecord,
  PlaygroundCheckoutBindingRevision,
  PlaygroundCheckoutBindingStore,
  PlaygroundCheckoutBindingWrite,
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

function toBindingRecord(attemptId: string, row: Record<string, unknown>): PlaygroundCheckoutBindingRecord | null {
  if (typeof row.session_id !== "string" || typeof row.expires_at !== "number") return null;
  return {
    recordKind: "playground-checkout-binding",
    attemptId,
    sessionId: row.session_id,
    expiresAt: row.expires_at,
    ...(Number(row.provisional) === 1 ? { provisional: true as const } : {}),
  };
}

/**
 * Tracks Durable Object namespaces (and direct SQL stubs) whose shared checkout schema
 * setup has already succeeded in this isolate so subsequent requests skip redundant DDL.
 * Only completed initializations are stored here — never in-flight promises (avoiding
 * cross-request DO I/O sharing in Cloudflare Workers) and never rejections.
 */
const initializedCheckoutSchemas = new WeakSet<object>();

/**
 * Host-scoped durable checkout binding + reservation store backed by a single shared Durable Object
 * (`EmDashPreviewDB`) across all visitors and all Worker isolates on the playground deployment.
 * Reconciles unexpired pre-upgrade finalized bindings from the visitor's legacy DB before returning
 * competing unfinalized/provisional shared claims (migrating them into the shared store on read),
 * while all reservations and CAS writes serialize strictly on the DO.
 */
export function sharedPlaygroundCheckoutBindingStore(
  stub: SharedCheckoutSqlStub,
  getLegacyDb?: () => unknown,
): PlaygroundCheckoutBindingStore {
  return createSharedPlaygroundCheckoutBindingStore(stub, getLegacyDb, stub);
}

function createSharedPlaygroundCheckoutBindingStore(
  stub: SharedCheckoutSqlStub,
  getLegacyDb: (() => unknown) | undefined,
  schemaCacheKey: object,
): PlaygroundCheckoutBindingStore {
  let schemaReady: Promise<void> | null = null;
  const ensureSchema = (): Promise<void> => {
    if (initializedCheckoutSchemas.has(schemaCacheKey)) {
      return Promise.resolve();
    }
    if (!schemaReady) {
      schemaReady = (async () => {
        await stub.query(
          "CREATE TABLE IF NOT EXISTS playground_checkout_bindings (attempt_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, expires_at INTEGER NOT NULL, provisional INTEGER NOT NULL DEFAULT 0, revision TEXT NOT NULL DEFAULT '')",
        );
        await stub.query(
          "CREATE TABLE IF NOT EXISTS playground_checkout_reservations (attempt_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, lease_id TEXT NOT NULL, revision TEXT NOT NULL, expires_at INTEGER NOT NULL, committed INTEGER NOT NULL DEFAULT 0)",
        );
        const cols = await stub.query("PRAGMA table_info(playground_checkout_bindings)");
        if (cols.rows.length > 0) {
          const names = new Set(cols.rows.map((r) => String(r.name ?? "")));
          if (!names.has("provisional")) {
            await stub.query("ALTER TABLE playground_checkout_bindings ADD COLUMN provisional INTEGER NOT NULL DEFAULT 0");
          }
          if (!names.has("revision")) {
            await stub.query("ALTER TABLE playground_checkout_bindings ADD COLUMN revision TEXT NOT NULL DEFAULT ''");
          }
        }
        await stub.query("UPDATE playground_checkout_bindings SET revision = 'legacy-v0' WHERE revision = ''");
        initializedCheckoutSchemas.add(schemaCacheKey);
      })().catch((error: unknown) => {
        schemaReady = null;
        throw error;
      });
    }
    return schemaReady;
  };
  const readBindingRow = async (attemptId: string): Promise<Record<string, unknown> | undefined> => {
    const result = await stub.query(
      "SELECT attempt_id, session_id, expires_at, provisional, revision FROM playground_checkout_bindings WHERE attempt_id = ?",
      [attemptId],
    );
    return result.rows[0];
  };
  const readReservationRow = async (attemptId: string): Promise<Record<string, unknown> | undefined> => {
    const result = await stub.query(
      "SELECT session_id, lease_id, revision, expires_at, committed FROM playground_checkout_reservations WHERE attempt_id = ?",
      [attemptId],
    );
    return result.rows[0];
  };
  const readLegacyBinding = async (attemptId: string): Promise<PlaygroundCheckoutBindingRecord | null> => {
    const legacyDb = getLegacyDb?.();
    if (!legacyDb) return null;
    try {
      const legacyRepo = new PluginStorageRepository<PlaygroundCheckoutBindingRecord>(
        legacyDb as ConstructorParameters<typeof PluginStorageRepository>[0],
        COMMERCE_PLUGIN_ID,
        PLAYGROUND_BINDINGS_COLLECTION,
        [],
      );
      const record = await legacyRepo.get(attemptId);
      if (record?.recordKind !== "playground-checkout-binding" || record.provisional) return null;
      return record;
    } catch {
      return null;
    }
  };
  const reconcileLegacyBinding = async (
    attemptId: string,
    legacyRecord: PlaygroundCheckoutBindingRecord,
  ): Promise<PlaygroundCheckoutBindingRevision> => {
    const revision = crypto.randomUUID();
    await Promise.resolve(
      stub.query(
        "INSERT INTO playground_checkout_bindings (attempt_id, session_id, expires_at, provisional, revision) VALUES (?, ?, ?, 0, ?) ON CONFLICT(attempt_id) DO UPDATE SET session_id = excluded.session_id, expires_at = excluded.expires_at, provisional = 0, revision = excluded.revision WHERE playground_checkout_bindings.provisional = 1",
        [attemptId, legacyRecord.sessionId, legacyRecord.expiresAt, revision],
      ),
    ).catch(() => {});
    await Promise.resolve(
      stub.query(
        "DELETE FROM playground_checkout_reservations WHERE attempt_id = ? AND session_id != ?",
        [attemptId, legacyRecord.sessionId],
      ),
    ).catch(() => {});
    const after = await readBindingRow(attemptId).catch(() => undefined);
    const parsed = after ? toBindingRecord(attemptId, after) : null;
    if (parsed && typeof after?.revision === "string" && after.revision.length > 0) {
      return { value: parsed, revision: after.revision };
    }
    return { value: legacyRecord, revision };
  };
  const readEffectiveBinding = async (
    attemptId: string,
    nowMs: number = playgroundNow(),
  ): Promise<{ value: PlaygroundCheckoutBindingRecord; revision: string; fromReservation?: boolean } | null> => {
    await ensureSchema();
    const row = await readBindingRow(attemptId);
    const parsedRow = row ? toBindingRecord(attemptId, row) : null;
    // A finalized (non-provisional) binding in the shared DO is already authoritative.
    if (parsedRow && !parsedRow.provisional) {
      return { value: parsedRow, revision: String(row?.revision ?? "legacy-v0") };
    }
    const resRow = await readReservationRow(attemptId);
    const hasCommittedReservation = Boolean(
      resRow &&
      Number(resRow.committed) === 1 &&
      typeof resRow.session_id === "string" &&
      typeof resRow.expires_at === "number",
    );
    const hasCompetingClaim = Boolean(parsedRow || hasCommittedReservation);
    // Reconcile authoritative pre-upgrade legacy bindings before returning a competing provisional
    // claim or committed reservation so a foreign visitor's pre-dispatch claim cannot shadow
    // an unexpired pre-upgrade binding in the owning visitor's legacy database.
    const legacyRecord = await readLegacyBinding(attemptId);
    if (legacyRecord && (!hasCompetingClaim || legacyRecord.expiresAt > nowMs)) {
      return reconcileLegacyBinding(attemptId, legacyRecord);
    }
    if (parsedRow) {
      return { value: parsedRow, revision: String(row?.revision ?? "legacy-v0") };
    }
    if (hasCommittedReservation && resRow) {
      return {
        value: {
          recordKind: "playground-checkout-binding",
          attemptId,
          sessionId: resRow.session_id as string,
          expiresAt: resRow.expires_at as number,
        },
        revision: `res:${String(resRow.revision ?? "")}`,
        fromReservation: true,
      };
    }
    return null;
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
      const effective = await readEffectiveBinding(attemptId);
      return effective ? effective.value : null;
    },
    async getVersioned(attemptId) {
      const effective = await readEffectiveBinding(attemptId);
      if (!effective || effective.fromReservation) return null;
      return { value: effective.value, revision: effective.revision };
    },
    async compareAndSet(attemptId, expectedRevision, value) {
      await ensureSchema();
      const nextRevision = crypto.randomUUID();
      const provisional = value.provisional ? 1 : 0;
      if (expectedRevision === null) {
        const inserted = await stub.query(
          "INSERT INTO playground_checkout_bindings (attempt_id, session_id, expires_at, provisional, revision) VALUES (?, ?, ?, ?, ?) ON CONFLICT(attempt_id) DO NOTHING",
          [attemptId, value.sessionId, value.expiresAt, provisional, nextRevision],
        );
        if (typeof inserted.changes === "number") {
          return inserted.changes > 0 ? { applied: true, revision: nextRevision } : { applied: false };
        }
        const after = await readBindingRow(attemptId);
        return after?.revision === nextRevision ? { applied: true, revision: nextRevision } : { applied: false };
      }
      const updated = await stub.query(
        "UPDATE playground_checkout_bindings SET session_id = ?, expires_at = ?, provisional = ?, revision = ? WHERE attempt_id = ? AND revision = ?",
        [value.sessionId, value.expiresAt, provisional, nextRevision, attemptId, expectedRevision],
      );
      if (typeof updated.changes === "number") {
        return updated.changes > 0 ? { applied: true, revision: nextRevision } : { applied: false };
      }
      const after = await readBindingRow(attemptId);
      return after?.revision === nextRevision ? { applied: true, revision: nextRevision } : { applied: false };
    },
    async compareAndDelete(attemptId, expectedRevision) {
      await ensureSchema();
      const before = await readBindingRow(attemptId);
      if (!before || String(before.revision) !== expectedRevision) return false;
      const deleted = await stub.query(
        "DELETE FROM playground_checkout_bindings WHERE attempt_id = ? AND revision = ?",
        [attemptId, expectedRevision],
      );
      if (typeof deleted.changes === "number") return deleted.changes > 0;
      const after = await readBindingRow(attemptId);
      return !after || String(after.revision) !== expectedRevision;
    },
    async put(attemptId, value) {
      await ensureSchema();
      const nextRevision = crypto.randomUUID();
      const provisional = value.provisional ? 1 : 0;
      const written = await stub.query(
        "INSERT INTO playground_checkout_bindings (attempt_id, session_id, expires_at, provisional, revision) VALUES (?, ?, ?, ?, ?) ON CONFLICT(attempt_id) DO UPDATE SET expires_at = excluded.expires_at, provisional = excluded.provisional, revision = excluded.revision WHERE playground_checkout_bindings.session_id = excluded.session_id",
        [attemptId, value.sessionId, value.expiresAt, provisional, nextRevision],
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
      // Reconcile an unexpired pre-upgrade legacy binding for this visitor before evaluating
      // reservations so a competing visitor's earlier failed attempt cannot lock out the owner.
      const effective = await readEffectiveBinding(attemptId, nowMs);
      if (effective && effective.value.sessionId !== sessionId) {
        return null;
      }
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
  const readable = (value: PlaygroundCheckoutBindingRecord | null | undefined) =>
    value?.recordKind === "playground-checkout-binding" ? value : null;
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
      const value = readable(await repository.get(attemptId));
      if (value) return value;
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

export function resolveSharedPlaygroundCheckoutStore(
  env: Record<string, unknown> | undefined,
  getLegacyDb?: () => unknown,
): PlaygroundCheckoutBindingStore | undefined {
  const ns = env?.PLAYGROUND_DB as Partial<SharedCheckoutDoNamespace> | undefined;
  if (!ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") return undefined;
  const stub = ns.get(ns.idFromName(SHARED_CHECKOUT_DO_NAME));
  if (typeof stub?.query !== "function") return undefined;
  return createSharedPlaygroundCheckoutBindingStore(stub as SharedCheckoutSqlStub, getLegacyDb, ns);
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
