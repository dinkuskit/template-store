import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

import {
  resolveSharedPlaygroundCheckoutStore,
  SHARED_CHECKOUT_DO_NAME,
  sharedPlaygroundCheckoutBindingStore,
  type SharedCheckoutDoNamespace,
  type SharedCheckoutSqlStub,
} from "../../apps/playground/src/features/playground-checkout/binding-store.js";

const SCHEMA_QUERY_PATTERN =
  /^\s*(?:CREATE TABLE|PRAGMA table_info|ALTER TABLE|UPDATE playground_checkout_bindings SET revision = 'legacy-v0')/iu;

function createTrackedSqliteStub(options?: {
  failWhen?: (sql: string) => Error | null;
}) {
  const db = new DatabaseSync(":memory:");
  const queries: string[] = [];

  const makeStub = (): SharedCheckoutSqlStub => ({
    query(sql, params = []) {
      queries.push(sql);
      const failure = options?.failWhen?.(sql);
      if (failure) throw failure;
      const stmt = db.prepare(sql);
      const isRead = /^\s*(SELECT|PRAGMA|EXPLAIN|WITH)\b/iu.test(sql);
      if (isRead) {
        return { rows: stmt.all(...(params as (string | number | null)[])) as Record<string, unknown>[] };
      }
      const res = stmt.run(...(params as (string | number | null)[]));
      return { rows: [], changes: Number(res.changes) };
    },
  });

  const schemaQueries = () => queries.filter((sql) => SCHEMA_QUERY_PATTERN.test(sql));

  return {
    schemaQueries,
    makeStub,
    close: () => db.close(),
  };
}

describe("sharedPlaygroundCheckoutBindingStore schema setup caching", () => {
  it("runs schema setup once per PLAYGROUND_DB DO namespace across per-request wrappers and fresh stubs", async () => {
    const tracked = createTrackedSqliteStub();
    try {
      const idFromName = vi.fn((name: string) => ({ name }));
      const get = vi.fn(() => tracked.makeStub());
      const ns: SharedCheckoutDoNamespace = { idFromName, get };
      const getLegacyDb1 = vi.fn(() => undefined);
      const getLegacyDb2 = vi.fn(() => undefined);

      // Request 1: initializes schema once (4 setup queries: 2x CREATE TABLE, PRAGMA, legacy revision UPDATE).
      const req1Store = resolveSharedPlaygroundCheckoutStore({ PLAYGROUND_DB: ns }, getLegacyDb1);
      expect(req1Store).toBeDefined();
      expect(await req1Store!.get("att_req_1")).toBeNull();
      expect(tracked.schemaQueries()).toHaveLength(4);
      expect(getLegacyDb1).toHaveBeenCalledTimes(1);

      // Request 2: fresh env object + fresh stub from the same DO namespace + its own getLegacyDb closure.
      const beforeReq2SchemaCount = tracked.schemaQueries().length;
      const req2Store = resolveSharedPlaygroundCheckoutStore({ PLAYGROUND_DB: ns }, getLegacyDb2);
      expect(req2Store).toBeDefined();
      await req2Store!.put("att_req_2", {
        recordKind: "playground-checkout-binding",
        attemptId: "att_req_2",
        sessionId: "visitor-a",
        expiresAt: Date.now() + 60_000,
      });
      expect(await req2Store!.get("att_req_2")).toMatchObject({
        attemptId: "att_req_2",
        sessionId: "visitor-a",
      });
      expect(tracked.schemaQueries().length - beforeReq2SchemaCount).toBe(0);

      // Request 3: another fresh wrapper reading an unknown attempt exercises its own getLegacyDb with 0 DDL.
      const getLegacyDb3 = vi.fn(() => undefined);
      const req3Store = resolveSharedPlaygroundCheckoutStore({ PLAYGROUND_DB: ns }, getLegacyDb3);
      expect(req3Store).toBeDefined();
      expect(await req3Store!.get("att_missing")).toBeNull();
      expect(tracked.schemaQueries().length - beforeReq2SchemaCount).toBe(0);
      expect(getLegacyDb3).toHaveBeenCalledTimes(1);
      expect(getLegacyDb1).toHaveBeenCalledTimes(1);

      // Per-request DO stub resolution is preserved for every request.
      expect(idFromName).toHaveBeenCalledTimes(3);
      expect(idFromName).toHaveBeenCalledWith(SHARED_CHECKOUT_DO_NAME);
      expect(get).toHaveBeenCalledTimes(3);
    } finally {
      tracked.close();
    }
  });

  it("caches schema setup by stub object for direct callers of sharedPlaygroundCheckoutBindingStore", async () => {
    const tracked = createTrackedSqliteStub();
    try {
      const stub = tracked.makeStub();

      const store1 = sharedPlaygroundCheckoutBindingStore(stub);
      expect(await store1.get("att_stub_1")).toBeNull();
      expect(tracked.schemaQueries()).toHaveLength(4);

      const store2 = sharedPlaygroundCheckoutBindingStore(stub);
      await store2.put("att_stub_2", {
        recordKind: "playground-checkout-binding",
        attemptId: "att_stub_2",
        sessionId: "visitor-b",
        expiresAt: Date.now() + 60_000,
      });
      expect(await store2.get("att_stub_2")).toMatchObject({
        attemptId: "att_stub_2",
        sessionId: "visitor-b",
      });
      expect(tracked.schemaQueries()).toHaveLength(4);
    } finally {
      tracked.close();
    }
  });

  it("initializes schema independently for a different DO namespace or fresh stub", async () => {
    const trackedA = createTrackedSqliteStub();
    const trackedB = createTrackedSqliteStub();
    const trackedStubA = createTrackedSqliteStub();
    const trackedStubB = createTrackedSqliteStub();
    try {
      const nsA: SharedCheckoutDoNamespace = {
        idFromName: (name) => ({ name }),
        get: () => trackedA.makeStub(),
      };
      const nsB: SharedCheckoutDoNamespace = {
        idFromName: (name) => ({ name }),
        get: () => trackedB.makeStub(),
      };

      await resolveSharedPlaygroundCheckoutStore({ PLAYGROUND_DB: nsA })!.get("att_ns_a");
      expect(trackedA.schemaQueries()).toHaveLength(4);
      expect(trackedB.schemaQueries()).toHaveLength(0);

      await resolveSharedPlaygroundCheckoutStore({ PLAYGROUND_DB: nsB })!.get("att_ns_b");
      expect(trackedB.schemaQueries()).toHaveLength(4);

      await sharedPlaygroundCheckoutBindingStore(trackedStubA.makeStub()).get("att_direct_a");
      expect(trackedStubA.schemaQueries()).toHaveLength(4);
      expect(trackedStubB.schemaQueries()).toHaveLength(0);

      await sharedPlaygroundCheckoutBindingStore(trackedStubB.makeStub()).get("att_direct_b");
      expect(trackedStubB.schemaQueries()).toHaveLength(4);
    } finally {
      trackedA.close();
      trackedB.close();
      trackedStubA.close();
      trackedStubB.close();
    }
  });

  it("does not cache a failed schema setup so the next request retries and succeeds", async () => {
    let shouldFail = true;
    const tracked = createTrackedSqliteStub({
      failWhen(sql) {
        if (shouldFail && sql.includes("PRAGMA table_info")) {
          return new Error("transient DO SQL error");
        }
        return null;
      },
    });
    try {
      const ns: SharedCheckoutDoNamespace = {
        idFromName: (name) => ({ name }),
        get: () => tracked.makeStub(),
      };

      // First request fails midway through schema initialization.
      const failingStore = resolveSharedPlaygroundCheckoutStore({ PLAYGROUND_DB: ns })!;
      await expect(failingStore.get("att_retry")).rejects.toThrow("transient DO SQL error");

      // Next request retries schema setup cleanly and succeeds.
      shouldFail = false;
      const schemaCountAfterFailure = tracked.schemaQueries().length;
      const retryStore = resolveSharedPlaygroundCheckoutStore({ PLAYGROUND_DB: ns })!;
      expect(await retryStore.get("att_retry")).toBeNull();
      expect(tracked.schemaQueries().length - schemaCountAfterFailure).toBe(4);

      // Once succeeded, subsequent requests run 0 schema queries.
      const schemaCountAfterSuccess = tracked.schemaQueries().length;
      const cachedStore = resolveSharedPlaygroundCheckoutStore({ PLAYGROUND_DB: ns })!;
      expect(await cachedStore.get("att_retry")).toBeNull();
      expect(tracked.schemaQueries().length - schemaCountAfterSuccess).toBe(0);
    } finally {
      tracked.close();
    }
  });

  it("retries after a transient failure on the same direct stub and caches once it succeeds", async () => {
    let shouldFail = true;
    const tracked = createTrackedSqliteStub({
      failWhen(sql) {
        if (shouldFail && sql.includes("playground_checkout_reservations")) {
          return new Error("transient reservation table error");
        }
        return null;
      },
    });
    try {
      const stub = tracked.makeStub();
      const store = sharedPlaygroundCheckoutBindingStore(stub);
      await expect(store.get("att_stub_retry")).rejects.toThrow("transient reservation table error");

      shouldFail = false;
      const beforeRetry = tracked.schemaQueries().length;
      expect(await store.get("att_stub_retry")).toBeNull();
      expect(tracked.schemaQueries().length - beforeRetry).toBe(4);

      const afterSuccess = tracked.schemaQueries().length;
      expect(await sharedPlaygroundCheckoutBindingStore(stub).get("att_stub_retry")).toBeNull();
      expect(tracked.schemaQueries().length - afterSuccess).toBe(0);
    } finally {
      tracked.close();
    }
  });
});
