/**
 * Persistent CAS claim lifecycle across independent Workers.
 *
 * Each "Worker" is a fresh copy of the payments-port module (its own
 * AsyncLocalStorage and attempt-flight map, as in a separate isolate) driving
 * its own real `playgroundCheckoutBindingStore` adapter (EmDash
 * PluginStorageRepository getVersioned/compareAndSet/compareAndDelete) over one
 * shared migrated database. No get/put fallback store is involved: visitor
 * isolation must come from the revision-fenced SQL CAS alone.
 */
import { COMMERCE_PLUGIN_ID } from "@dinkuskit/commerce";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { Kysely } from "kysely";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { playgroundAttemptBelongsToVisitor } from "../../apps/playground/src/features/playground-checkout/binding-auth.js";
import {
  PLAYGROUND_BINDINGS_COLLECTION,
  playgroundCheckoutBindingStore,
} from "../../apps/playground/src/features/playground-checkout/binding-store.js";
import type { PlaygroundCheckoutBindingStore } from "../../apps/playground/src/features/playground-checkout/payments-port.js";

type PaymentsPort = typeof import("../../apps/playground/src/features/playground-checkout/payments-port.js");

const env = {
  DINKUS_CHECKOUT_ENABLED: "1",
  PAYMENTS_URL: "https://payments.dinkuskit.com",
  PAYMENTS_STORE_KEY: `dk_store_${"k".repeat(43)}`,
  PAYMENTS_STRIPE_ACCOUNT_ID: "acct_TEST1",
  EMDASH_SITE_URL: "https://playground.dinkuskit.com",
};

/** Two module copies = two isolates: no shared flight map can mask a CAS race. */
let workerA: PaymentsPort;
let workerB: PaymentsPort;
beforeAll(async () => {
  vi.resetModules();
  workerA = await import("../../apps/playground/src/features/playground-checkout/payments-port.js");
  vi.resetModules();
  workerB = await import("../../apps/playground/src/features/playground-checkout/payments-port.js");
  expect(workerA.playgroundPaymentsFetch).not.toBe(workerB.playgroundPaymentsFetch);
});

let db: Kysely<never>;
let storeA: PlaygroundCheckoutBindingStore;
let storeB: PlaygroundCheckoutBindingStore;
let nowMs: number;
beforeEach(async () => {
  db = new Kysely<never>({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db as never);
  storeA = playgroundCheckoutBindingStore(db as never);
  storeB = playgroundCheckoutBindingStore(db as never);
  nowMs = 1_800_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => nowMs);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db.destroy();
});

const attemptOf = (init: RequestInit) => (JSON.parse(init.body as string) as { attemptId: string }).attemptId;
const okSession = (attemptId: string, expiresAtMs: number) => Response.json({
  outcome: "open",
  attemptId,
  session: { sessionId: `cs_${attemptId}`, expiresAt: Math.floor(expiresAtMs / 1000) },
});
type Worker = { port: PaymentsPort; store: PlaygroundCheckoutBindingStore; fetchImpl: ReturnType<typeof vi.fn> };
const makeWorker = (port: PaymentsPort, store: PlaygroundCheckoutBindingStore, upstream: Worker["fetchImpl"]): Worker => ({
  port,
  store,
  fetchImpl: upstream,
});
const call = (worker: Worker, visitor: string, path: "/v1/checkout/session" | "/v1/checkout/lookup", attemptId: string) => {
  const scoped = worker.port.playgroundPaymentsFetch(env, { fetchImpl: worker.fetchImpl as never });
  return worker.port.withCheckoutVisitor("203.0.113.7", visitor, () => scoped(`https://payments.dinkuskit.com${path}`, {
    method: "POST",
    body: JSON.stringify({ attemptId }),
  }), worker.store);
};

describe("persistent CAS bindings across independent Workers", () => {
  it("refuses a competing Worker before Payments I/O while the owner is still in flight", async () => {
    const attemptId = "att_cross_worker";
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = 0;
    const upstream = vi.fn(async (_url: string, init: RequestInit) => {
      started += 1;
      if (started === 1) await gate;
      return okSession(attemptOf(init), nowMs + 1_800_000);
    });
    const a = makeWorker(workerA, storeA, upstream);
    const b = makeWorker(workerB, storeB, upstream);

    const owner = call(a, "visitor-a", "/v1/checkout/session", attemptId);
    // The claim is stored before Payments I/O, so by the time the owner's
    // upstream call starts the other Worker must already see the owner.
    await vi.waitFor(() => expect(started).toBe(1));
    expect(await storeB.get(attemptId)).toMatchObject({ sessionId: "visitor-a" });
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-a", storeB)).toBe(true);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-b", storeB)).toBe(false);
    // A raw CAS insert from the competing adapter also loses.
    const steal = await storeB.compareAndSet!(attemptId, null, {
      recordKind: "playground-checkout-binding", attemptId, sessionId: "visitor-b", expiresAt: nowMs + 1_800_000,
    });
    expect(steal.applied).toBe(false);

    await expect(call(b, "visitor-b", "/v1/checkout/session", attemptId)).rejects.toThrow(/visitor mismatch/);
    await expect(call(b, "visitor-b", "/v1/checkout/lookup", attemptId)).rejects.toThrow(/visitor mismatch/);
    expect(upstream).toHaveBeenCalledTimes(1);

    release();
    expect((await owner).status).toBe(200);
    expect(await storeB.get(attemptId)).toEqual({
      recordKind: "playground-checkout-binding", attemptId, sessionId: "visitor-a", expiresAt: nowMs + 1_800_000,
    });

    // The owner stays authorized from the other Worker; the competitor does not.
    await expect(call(b, "visitor-b", "/v1/checkout/session", attemptId)).rejects.toThrow(/visitor mismatch/);
    await expect(call(b, "visitor-b", "/v1/checkout/lookup", attemptId)).rejects.toThrow(/visitor mismatch/);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect((await call(b, "visitor-a", "/v1/checkout/lookup", attemptId)).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("keeps ownership after an ambiguous upstream failure so only the owner can reconcile", async () => {
    for (const mode of ["timeout", "server-error"] as const) {
      const attemptId = `att_ambiguous_${mode}`;
      let failing = true;
      const upstream = vi.fn(async (_url: string, init: RequestInit) => {
        if (failing) {
          if (mode === "timeout") throw new Error("Payments request timed out");
          return new Response("upstream unavailable", { status: 503 });
        }
        return okSession(attemptOf(init), nowMs + 1_800_000);
      });
      const a = makeWorker(workerA, storeA, upstream);
      const b = makeWorker(workerB, storeB, upstream);

      if (mode === "timeout") {
        await expect(call(a, "visitor-a", "/v1/checkout/session", attemptId)).rejects.toThrow(/timed out/);
      } else {
        expect((await call(a, "visitor-a", "/v1/checkout/session", attemptId)).status).toBe(503);
      }
      expect(upstream).toHaveBeenCalledTimes(1);

      // The outcome is ambiguous (Payments may hold a session for this
      // attempt), so the claim must survive: the competitor gets no I/O.
      expect(await storeB.get(attemptId)).toMatchObject({ sessionId: "visitor-a" });
      expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-a", storeB)).toBe(true);
      expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-b", storeB)).toBe(false);
      await expect(call(b, "visitor-b", "/v1/checkout/session", attemptId)).rejects.toThrow(/visitor mismatch/);
      await expect(call(b, "visitor-b", "/v1/checkout/lookup", attemptId)).rejects.toThrow(/visitor mismatch/);
      expect(upstream).toHaveBeenCalledTimes(1);

      // The owner reconciles from the other Worker; the binding upgrades in
      // place to the Payments-named deadline and isolation still holds.
      failing = false;
      expect((await call(b, "visitor-a", "/v1/checkout/session", attemptId)).status).toBe(200);
      expect(upstream).toHaveBeenCalledTimes(2);
      expect(await storeA.get(attemptId)).toEqual({
        recordKind: "playground-checkout-binding", attemptId, sessionId: "visitor-a", expiresAt: nowMs + 1_800_000,
      });
      await expect(call(a, "visitor-b", "/v1/checkout/lookup", attemptId)).rejects.toThrow(/visitor mismatch/);
      expect(upstream).toHaveBeenCalledTimes(2);
    }
  });

  it("rejects stale authority after expiry and reassignment, and cannot delete or overwrite the successor", async () => {
    const attemptId = "att_reassigned";
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = 0;
    const upstream = vi.fn(async (_url: string, init: RequestInit) => {
      started += 1;
      if (started === 1) await gate;
      return okSession(attemptOf(init), nowMs + 1_800_000);
    });
    const a = makeWorker(workerA, storeA, upstream);
    const b = makeWorker(workerB, storeB, upstream);

    const stale = call(a, "visitor-a", "/v1/checkout/session", attemptId);
    await vi.waitFor(() => expect(started).toBe(1));
    const claim = await storeB.getVersioned!(attemptId);
    expect(claim?.value.sessionId).toBe("visitor-a");

    // The claim lease lapses and ownership is reassigned to visitor-b through
    // the persistent CAS store (revision-fenced, as an expiry sweep would).
    nowMs += 1_860_001;
    const successor = {
      recordKind: "playground-checkout-binding" as const,
      attemptId,
      sessionId: "visitor-b",
      expiresAt: nowMs + 1_800_000,
    };
    const reassigned = await storeB.compareAndSet!(attemptId, claim!.revision, successor);
    expect(reassigned.applied).toBe(true);
    if (!reassigned.applied) throw new Error("reassignment was not applied");
    const successorRevision = reassigned.revision;

    // visitor-a's stale revision fences out every direct write and delete.
    expect((await storeA.compareAndSet!(attemptId, claim!.revision, {
      recordKind: "playground-checkout-binding", attemptId, sessionId: "visitor-a", expiresAt: nowMs + 1_800_000,
    })).applied).toBe(false);
    expect(await storeA.compareAndDelete!(attemptId, claim!.revision)).toBe(false);
    expect(await storeA.getVersioned!(attemptId)).toEqual({ value: successor, revision: successorRevision });

    // The stale in-flight completion must fail without touching the successor.
    release();
    await expect(stale).rejects.toThrow(/visitor mismatch|expired/);
    expect(await storeA.getVersioned!(attemptId)).toEqual({ value: successor, revision: successorRevision });

    // Subsequent stale session and lookup calls are refused before Payments I/O.
    await expect(call(a, "visitor-a", "/v1/checkout/session", attemptId)).rejects.toThrow(/visitor mismatch|expired/);
    await expect(call(a, "visitor-a", "/v1/checkout/lookup", attemptId)).rejects.toThrow(/visitor mismatch|expired/);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-a", storeA)).toBe(false);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-b", storeA)).toBe(true);
    expect((await call(b, "visitor-b", "/v1/checkout/lookup", attemptId)).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("refuses every visitor once a binding has expired, before Payments I/O", async () => {
    const attemptId = "att_expired";
    const upstream = vi.fn(async (_url: string, init: RequestInit) => okSession(attemptOf(init), nowMs + 60_000));
    const a = makeWorker(workerA, storeA, upstream);
    const b = makeWorker(workerB, storeB, upstream);
    expect((await call(a, "visitor-a", "/v1/checkout/session", attemptId)).status).toBe(200);

    nowMs += 60_001;
    await expect(call(b, "visitor-a", "/v1/checkout/session", attemptId)).rejects.toThrow(/expired/);
    await expect(call(b, "visitor-a", "/v1/checkout/lookup", attemptId)).rejects.toThrow(/expired/);
    await expect(call(a, "visitor-b", "/v1/checkout/lookup", attemptId)).rejects.toThrow(/expired|visitor mismatch/);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-a", storeB)).toBe(false);
  });

  it("loads, enforces, and cleanly upgrades a pre-upgrade stored binding record", async () => {
    const attemptId = "att_pre_upgrade";
    // Written exactly as the pre-CAS get/put code stored it: plain JSON data
    // with no claim/version fields, inserted as a raw plugin-storage row.
    const legacy = {
      recordKind: "playground-checkout-binding",
      attemptId,
      sessionId: "visitor-a",
      expiresAt: nowMs + 600_000,
    };
    const stamp = new Date().toISOString();
    await (db as unknown as Kysely<Record<string, Record<string, unknown>>>).insertInto("_plugin_storage")
      .values({
        plugin_id: COMMERCE_PLUGIN_ID,
        collection: PLAYGROUND_BINDINGS_COLLECTION,
        id: attemptId,
        data: JSON.stringify(legacy),
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();

    const before = await storeA.getVersioned!(attemptId);
    expect(before?.value).toEqual(legacy);
    expect(typeof before?.revision).toBe("string");
    expect(await storeB.get(attemptId)).toEqual(legacy);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-a", storeB)).toBe(true);
    expect(await playgroundAttemptBelongsToVisitor(attemptId, "visitor-b", storeB)).toBe(false);

    const upstream = vi.fn(async (_url: string, init: RequestInit) => okSession(attemptOf(init), nowMs + 1_800_000));
    const a = makeWorker(workerA, storeA, upstream);
    const b = makeWorker(workerB, storeB, upstream);
    await expect(call(b, "visitor-b", "/v1/checkout/session", attemptId)).rejects.toThrow(/visitor mismatch/);
    await expect(call(b, "visitor-b", "/v1/checkout/lookup", attemptId)).rejects.toThrow(/visitor mismatch/);
    expect(upstream).not.toHaveBeenCalled();
    expect((await call(b, "visitor-a", "/v1/checkout/lookup", attemptId)).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);

    // The owner's next session call upgrades the legacy row in place through
    // CAS: same record shape, Payments-named deadline, fresh revision.
    expect((await call(a, "visitor-a", "/v1/checkout/session", attemptId)).status).toBe(200);
    const after = await storeB.getVersioned!(attemptId);
    expect(after?.value).toEqual({ ...legacy, expiresAt: nowMs + 1_800_000 });
    expect(after?.revision).not.toBe(before?.revision);
    await expect(call(a, "visitor-b", "/v1/checkout/lookup", attemptId)).rejects.toThrow(/visitor mismatch/);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("preserves monotonic expiresAt across out-of-order concurrent Workers", async () => {
    const attemptId = "att_concurrent_monotonic";
    let releaseSlow: () => void = () => {};
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let startedSlow = false;
    const slowExpiry = nowMs + 1_200_000;
    const fastExpiry = nowMs + 2_400_000;
    const slowUpstream = vi.fn(async (_url: string, init: RequestInit) => {
      startedSlow = true;
      await slowGate;
      return okSession(attemptOf(init), slowExpiry);
    });
    const fastUpstream = vi.fn(async (_url: string, init: RequestInit) => okSession(attemptOf(init), fastExpiry));
    const a = makeWorker(workerA, storeA, slowUpstream);
    const b = makeWorker(workerB, storeB, fastUpstream);

    const slow = call(a, "visitor-a", "/v1/checkout/session", attemptId);
    await vi.waitFor(() => expect(startedSlow).toBe(true));

    // Worker B finalizes the same visitor's attempt with a later deadline first.
    expect((await call(b, "visitor-a", "/v1/checkout/session", attemptId)).status).toBe(200);
    const finalized = await storeB.getVersioned(attemptId);
    expect(finalized?.value).toEqual({
      recordKind: "playground-checkout-binding", attemptId, sessionId: "visitor-a", expiresAt: fastExpiry,
    });

    // Worker A finishes out of order with an earlier deadline; it must not downgrade expiresAt.
    releaseSlow();
    expect((await slow).status).toBe(200);
    expect(await storeA.getVersioned(attemptId)).toEqual(finalized);
  });

  it("preserves a shared provisional claim on 4xx so a sibling Worker finishes without foreign hijack", async () => {
    const attemptId = "att_4xx_shared_claim";
    let releaseCreator: () => void = () => {};
    const creatorGate = new Promise<void>((resolve) => { releaseCreator = resolve; });
    let creatorStarted = false;
    const creatorUpstream = vi.fn(async () => {
      creatorStarted = true;
      await creatorGate;
      return new Response("invalid request", { status: 422 });
    });

    let releaseSibling: () => void = () => {};
    const siblingGate = new Promise<void>((resolve) => { releaseSibling = resolve; });
    let siblingStarted = false;
    const siblingUpstream = vi.fn(async (_url: string, init: RequestInit) => {
      siblingStarted = true;
      await siblingGate;
      return okSession(attemptOf(init), nowMs + 1_800_000);
    });

    const creator = makeWorker(workerA, storeA, creatorUpstream);
    const sibling = makeWorker(workerB, storeB, siblingUpstream);

    // Worker A creates the provisional claim, and Worker B for the same visitor shares it mid-flight.
    const creatorReq = call(creator, "visitor-a", "/v1/checkout/session", attemptId);
    await vi.waitFor(() => expect(creatorStarted).toBe(true));
    const siblingReq = call(sibling, "visitor-a", "/v1/checkout/session", attemptId);
    await vi.waitFor(() => expect(siblingStarted).toBe(true));

    // Worker A receives 422 while Worker B is still mid-flight to Payments; the provisional claim must survive.
    releaseCreator();
    expect((await creatorReq).status).toBe(422);
    expect(await storeB.get(attemptId)).toMatchObject({ sessionId: "visitor-a", provisional: true });

    // A foreign visitor cannot hijack the attempt while Worker B is in flight.
    await expect(call(creator, "visitor-b", "/v1/checkout/session", attemptId)).rejects.toThrow(/visitor mismatch/);
    expect(creatorUpstream).toHaveBeenCalledTimes(1);

    // Worker B finishes and finalizes the binding for visitor-a.
    releaseSibling();
    expect((await siblingReq).status).toBe(200);
    expect(await storeA.get(attemptId)).toEqual({
      recordKind: "playground-checkout-binding", attemptId, sessionId: "visitor-a", expiresAt: nowMs + 1_800_000,
    });
    await expect(call(creator, "visitor-b", "/v1/checkout/lookup", attemptId)).rejects.toThrow(/visitor mismatch/);
  });
});
