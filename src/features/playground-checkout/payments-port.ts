/**
 * The playground's checkout guard for the visitor's Commerce.
 *
 * Every visitor's store runs Commerce's Registry build (template-one-build-registry-20261031); its calls to the
 * real Payments service carry the pass the playground's own checkout key gets (see the pretend DinkusKit,
 * dinkuskit-stand-in.ts) and pass through `playgroundPaymentsFetch` here: the playground tenant serves session
 * and lookup only, Commerce's binding check is answered with the fixed playground binding, the visitor's IP is
 * forwarded, and each attempt is bound to the visitor session that started it. Everything resolves at request
 * time from Worker env, so a missing flag or value leaves checkout unavailable.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  playgroundNow,
  type PlaygroundCheckoutAttemptLease,
  type PlaygroundCheckoutBindingRecord,
  type PlaygroundCheckoutBindingStore,
} from "./binding-auth.js";
export { playgroundAttemptBelongsToVisitor } from "./binding-auth.js";
export { playgroundCheckoutBindingStore } from "./binding-store.js";
export type { PlaygroundCheckoutAttemptLease, PlaygroundCheckoutBindingStore } from "./binding-auth.js";
import {
  isCheckoutEnabled,
  readStripeAccount,
  PAYMENTS_CLIENT_IP_HEADER,
  readPaymentsConfig,
} from "./index.js";
import { playgroundSessionExpiresAt } from "../playground/contract.js";

export const PAYMENTS_PLAYGROUND_BINDING_REF = "playground";
export { PAYMENTS_STRIPE_ACCOUNT_ENV, playgroundCheckoutConfigured, playgroundEnvOf } from "./index.js";
const MAX_PAYMENTS_RESPONSE_BYTES = 128 * 1024;
const BINDING_WRITE_ATTEMPTS = 3;
/** Long enough for one upstream session call, short of a permanent owner until Payments names a deadline. */
const CLAIM_LEASE_MS = 1_860_000;

type EnvLike = Record<string, unknown>;
/** Per-request visitor context, set by the store middleware around checkout routes. */
type VisitorContext = { clientIp: string; sessionId: string; bindings?: PlaygroundCheckoutBindingStore };
const visitor = new AsyncLocalStorage<VisitorContext>();
export function withCheckoutVisitor<T>(
  clientIp: string,
  sessionId: string,
  run: () => T,
  bindings?: PlaygroundCheckoutBindingStore,
): T {
  return visitor.run({ clientIp, sessionId, bindings }, run);
}

/** True when a checkout visitor session and atomic binding store (plus client IP and reservation support for session creation) are active. */
export function checkoutVisitorReady(pathname: string): boolean {
  const currentVisitor = visitor.getStore();
  if (!currentVisitor?.sessionId || !currentVisitor.bindings) return false;
  if (!hasAtomicCas(currentVisitor.bindings)) return false;
  if (pathname === "/v1/checkout/session") {
    if (!currentVisitor.clientIp || typeof currentVisitor.bindings.reserve !== "function") return false;
  }
  return true;
}

const MAX_TENANT_BOUND_ATTEMPTS = 4096;
type TenantBoundEntry = { sessionId: string; expiresAt: number; provisional?: boolean };
const tenantInFlightAttempts = new Map<string, Map<string, { sessionId: string; leaseId: string }>>();
const tenantBoundAttempts = new Map<string, Map<string, TenantBoundEntry>>();

function checkoutTenantKey(env: EnvLike): string {
  const config = readPaymentsConfig(env);
  return config ? `${config.baseUrl}::${config.storeKey}` : "default";
}

function inFlightMapForTenant(tenantKey: string): Map<string, { sessionId: string; leaseId: string }> {
  let active = tenantInFlightAttempts.get(tenantKey);
  if (!active) {
    active = new Map<string, { sessionId: string; leaseId: string }>();
    tenantInFlightAttempts.set(tenantKey, active);
  }
  return active;
}

function boundMapForTenant(tenantKey: string): Map<string, TenantBoundEntry> {
  let bound = tenantBoundAttempts.get(tenantKey);
  if (!bound) {
    bound = new Map<string, TenantBoundEntry>();
    tenantBoundAttempts.set(tenantKey, bound);
  }
  return bound;
}

function pruneExpiredTenantBoundAttempts(bound: Map<string, TenantBoundEntry>, nowMs: number): void {
  for (const [id, entry] of bound) {
    if (entry.expiresAt <= nowMs) bound.delete(id);
  }
}

const COMMITTED_FALLBACK_TTL_MS = 24 * 60 * 60_000;

function countDistinctTenantAttempts(
  bound: Map<string, TenantBoundEntry>,
  inFlight: Map<string, { sessionId: string; leaseId: string }>,
): number {
  let total = bound.size;
  for (const id of inFlight.keys()) {
    if (!bound.has(id)) total += 1;
  }
  return total;
}

function hasTenantBoundCapacity(tenantKey: string, attemptId: string, nowMs: number): boolean {
  const bound = boundMapForTenant(tenantKey);
  if (bound.has(attemptId)) return true;
  const inFlight = inFlightMapForTenant(tenantKey);
  if (countDistinctTenantAttempts(bound, inFlight) < MAX_TENANT_BOUND_ATTEMPTS) return true;
  pruneExpiredTenantBoundAttempts(bound, nowMs);
  // Count distinct bound ∪ in-flight entries atomically and fail closed rather than evicting live owners.
  return countDistinctTenantAttempts(bound, inFlight) < MAX_TENANT_BOUND_ATTEMPTS;
}

function recordTenantBoundAttempt(
  tenantKey: string,
  attemptId: string,
  sessionId: string,
  expiresAt: number,
  nowMs: number,
  provisional = false,
): void {
  const bound = boundMapForTenant(tenantKey);
  const existing = bound.get(attemptId);
  if (existing && !existing.provisional && provisional && existing.expiresAt > nowMs) {
    return;
  }
  if (!existing && bound.size >= MAX_TENANT_BOUND_ATTEMPTS) {
    pruneExpiredTenantBoundAttempts(bound, nowMs);
  }
  const nextExpiry = existing && !existing.provisional && existing.sessionId === sessionId
    ? Math.max(existing.expiresAt, expiresAt)
    : expiresAt;
  bound.set(attemptId, { sessionId, expiresAt: nextExpiry, ...(provisional ? { provisional: true } : {}) });
}

export type ReservedCheckoutAttempt = PlaygroundCheckoutAttemptLease & {
  readonly attemptId: string;
  readonly sessionId: string;
  readonly tenantKey: string;
  readonly pathname: string;
  preserveDurableOnRelease(): void;
  commitDurableOwnership(expiresAt?: number): Promise<void>;
};

/**
 * Validates checkout body `attemptId`, visitor attempt binding, and atomically reserves new session
 * creation attempts across BOTH the shared Payments tenant (blocking independent visitor DBs from
 * concurrently racing on the same `attemptId`) and the visitor's durable binding store BEFORE
 * exchanging a real Payments pass or dispatching to Payments.
 * Returns an attempt lease when admitted, or `null` when refused.
 */
export async function reserveCheckoutAttempt(
  env: EnvLike,
  pathname: string,
  body: string,
): Promise<ReservedCheckoutAttempt | null> {
  if (pathname !== "/v1/checkout/session" && pathname !== "/v1/checkout/lookup") return null;
  const currentVisitor = visitor.getStore();
  if (!currentVisitor?.sessionId || !currentVisitor.bindings) return null;
  if (!hasAtomicCas(currentVisitor.bindings)) return null;
  if (pathname === "/v1/checkout/session" && !currentVisitor.clientIp) return null;
  const attemptId = readAttemptId(body);
  if (!attemptId) return null;
  const bindingStore = currentVisitor.bindings;
  const isSessionCreate = pathname === "/v1/checkout/session";
  if (isSessionCreate && typeof bindingStore.reserve !== "function") return null;
  const tenantKey = checkoutTenantKey(env);
  const initialNow = playgroundNow(env);
  const tenantBound = boundMapForTenant(tenantKey).get(attemptId);
  // Only finalized in-memory tenant bindings refuse before consulting durable storage; provisional
  // in-memory entries defer to authoritative durable/reconciled legacy ownership below.
  if (tenantBound && !tenantBound.provisional && tenantBound.expiresAt > initialNow && tenantBound.sessionId !== currentVisitor.sessionId) {
    return null;
  }
  if (isSessionCreate && !hasTenantBoundCapacity(tenantKey, attemptId, initialNow)) {
    return null;
  }
  const tenantInFlight = isSessionCreate ? inFlightMapForTenant(tenantKey) : null;
  const tenantLeaseId = isSessionCreate ? crypto.randomUUID() : "";
  if (tenantInFlight) {
    if (tenantInFlight.has(attemptId)) return null;
    tenantInFlight.set(attemptId, { sessionId: currentVisitor.sessionId, leaseId: tenantLeaseId });
  }
  let durableLease: PlaygroundCheckoutAttemptLease | null = null;
  let keepDurableLease = false;
  const releaseAll = async (): Promise<void> => {
    if (tenantInFlight && tenantInFlight.get(attemptId)?.leaseId === tenantLeaseId) {
      tenantInFlight.delete(attemptId);
    }
    if (durableLease) {
      const lease = durableLease;
      durableLease = null;
      if (!keepDurableLease) {
        await lease.release().catch(() => {});
      }
    }
  };
  try {
    if (isSessionCreate) {
      durableLease = await bindingStore.reserve(attemptId, currentVisitor.sessionId, playgroundNow(env));
      if (!durableLease) {
        await releaseAll();
        return null;
      }
    }
    const binding = await bindingStore.get(attemptId);
    // Sample clock AFTER storage I/O so a binding that expires during `get` never invokes the broker.
    const nowAfterGet = playgroundNow(env);
    if (binding && !binding.provisional && binding.expiresAt > nowAfterGet && binding.sessionId === currentVisitor.sessionId) {
      recordTenantBoundAttempt(tenantKey, attemptId, binding.sessionId, binding.expiresAt, nowAfterGet, false);
    }
    const tenantBoundAfterGet = boundMapForTenant(tenantKey).get(attemptId);
    if (tenantBoundAfterGet && tenantBoundAfterGet.expiresAt > nowAfterGet && tenantBoundAfterGet.sessionId !== currentVisitor.sessionId) {
      await releaseAll();
      return null;
    }
    if (binding && binding.expiresAt <= nowAfterGet) {
      await releaseAll();
      return null;
    }
    if (binding && binding.sessionId !== currentVisitor.sessionId) {
      await releaseAll();
      return null;
    }
    if (pathname === "/v1/checkout/lookup" && !binding) {
      await releaseAll();
      return null;
    }
    return {
      attemptId,
      sessionId: currentVisitor.sessionId,
      tenantKey,
      pathname,
      release: releaseAll,
      preserveDurableOnRelease() {
        keepDurableLease = true;
      },
      async commitDurableOwnership(expiresAt?: number) {
        if (durableLease?.commitOwnership) {
          await durableLease.commitOwnership(expiresAt);
        }
        keepDurableLease = true;
      },
      async verify(nowFn: () => number = () => playgroundNow(env)) {
        if (durableLease && !(await durableLease.verify(nowFn))) {
          return false;
        }
        // Sample clock AFTER durable storage readback.
        const nowAfterVerify = nowFn();
        if (tenantInFlight && tenantInFlight.get(attemptId)?.leaseId !== tenantLeaseId) {
          return false;
        }
        const boundNow = boundMapForTenant(tenantKey).get(attemptId);
        if (boundNow && boundNow.expiresAt > nowAfterVerify && boundNow.sessionId !== currentVisitor.sessionId) {
          return false;
        }
        return true;
      },
    };
  } catch (error) {
    await releaseAll();
    throw error;
  }
}

const stripeAccount = readStripeAccount;

/**
 * Payments (#41) serves the playground tenant on session, lookup and receipt
 * only; its binding is fixed (binding ref "playground", Stripe test mode). So
 * Commerce's binding pre-check is answered here with that fixed binding
 * instead of calling a route the playground pass cannot reach.
 */
export function playgroundPaymentsFetch(
  env: EnvLike,
  deps: {
    fetchImpl?: typeof fetch;
    passFetchImpl?: typeof fetch;
    attemptLease?: ReservedCheckoutAttempt;
    assertReadyBeforeFetch?: () => void;
  } = {},
) {
  return async (url: string, init: RequestInit): Promise<Response> => {
    const config = readPaymentsConfig(env);
    const account = stripeAccount(env);
    if (!isCheckoutEnabled(env) || !config || !account) throw new Error("Playground checkout unavailable");
    const target = new URL(url);
    if (target.origin !== config.baseUrl) throw new Error("Unexpected Payments origin");
    if (target.pathname === "/v1/checkout-binding" || target.pathname === "/v1/existing-binding") {
      if (target.searchParams.get("bindingRef") !== PAYMENTS_PLAYGROUND_BINDING_REF) throw new Error("Unknown binding");
      return Response.json({ bindingRef: PAYMENTS_PLAYGROUND_BINDING_REF, providerId: "stripe", stripeAccountId: account, mode: "test", ready: true });
    }
    if (target.pathname !== "/v1/checkout/session" && target.pathname !== "/v1/checkout/lookup") {
      throw new Error("Unexpected Payments route");
    }
    const currentVisitor = visitor.getStore();
    if (!currentVisitor?.sessionId) throw new Error("Visitor session unavailable");
    const clientIp = currentVisitor.clientIp;
    // Snapshot caller-owned `init` fields ONCE so direct callers cannot mutate `init` between reservation and dispatch.
    const bodyText = typeof init.body === "string" ? init.body : null;
    const headersSnapshot = new Headers(init.headers);
    const dispatchInitSnapshot: RequestInit = { ...init, body: bodyText, headers: headersSnapshot, redirect: "manual" };
    const attemptId = readAttemptId(bodyText);
    if (!attemptId) throw new Error("Checkout attempt unavailable");
    const bindingStore = currentVisitor.bindings;
    if (!bindingStore || !hasAtomicCas(bindingStore)) throw new Error("Visitor binding store unavailable");
    // Payments requires the visitor IP to create a session (per-IP limit); a
    // lookup forwards it when known.
    if (!clientIp && target.pathname === "/v1/checkout/session") throw new Error("Visitor IP unavailable");
    if (target.pathname === "/v1/checkout/session" && typeof bindingStore.reserve !== "function") {
      throw new Error("Visitor binding store unavailable");
    }
    const tenantKey = checkoutTenantKey(env);

    // Read `deps.attemptLease` ONCE so an accessor cannot swap leases between identity checks and dispatch.
    const suppliedLease = deps.attemptLease;
    let ownedLease: ReservedCheckoutAttempt | null = null;
    let activeLease: ReservedCheckoutAttempt | null = null;
    if (suppliedLease) {
      if (
        suppliedLease.attemptId !== attemptId ||
        suppliedLease.sessionId !== currentVisitor.sessionId ||
        suppliedLease.tenantKey !== tenantKey ||
        suppliedLease.pathname !== target.pathname
      ) {
        throw new Error("Checkout lease mismatch");
      }
      activeLease = suppliedLease;
    } else if (bodyText !== null) {
      ownedLease = await reserveCheckoutAttempt(env, target.pathname, bodyText);
      activeLease = ownedLease;
    }
    if (!activeLease) {
      // Distinguish expired / visitor mismatch / unbound lookup errors for direct callers while failing closed on contention.
      const existing = await bindingStore.get(attemptId);
      const nowErr = playgroundNow(env);
      if (existing && existing.expiresAt <= nowErr) throw new Error("Checkout attempt expired");
      if (existing && existing.sessionId !== currentVisitor.sessionId) throw new Error("Checkout visitor mismatch");
      if (target.pathname === "/v1/checkout/lookup" && !existing) throw new Error("Checkout attempt is not bound to this visitor");
      throw new Error("Checkout attempt unavailable");
    }
    try {
      const binding = await bindingStore.get(attemptId);
      const nowAfterGet = playgroundNow(env);
      if (binding && !binding.provisional && binding.expiresAt > nowAfterGet && binding.sessionId === currentVisitor.sessionId) {
        recordTenantBoundAttempt(tenantKey, attemptId, binding.sessionId, binding.expiresAt, nowAfterGet, false);
      }
      const tenantOwner = boundMapForTenant(tenantKey).get(attemptId);
      if (tenantOwner && tenantOwner.expiresAt > nowAfterGet && tenantOwner.sessionId !== currentVisitor.sessionId) {
        throw new Error("Checkout visitor mismatch");
      }
      if (binding && binding.expiresAt <= nowAfterGet) {
        throw new Error("Checkout attempt expired");
      } else if (binding && binding.sessionId !== currentVisitor.sessionId) {
        throw new Error("Checkout visitor mismatch");
      }
      if (target.pathname === "/v1/checkout/lookup" && !binding) {
        throw new Error("Checkout attempt is not bound to this visitor");
      }
      if (!(await activeLease.verify(() => playgroundNow(env)))) {
        throw new Error("Checkout attempt reservation lost");
      }
      const preCommitNow = playgroundNow(env);
      if (binding && binding.expiresAt <= preCommitNow) {
        throw new Error("Checkout attempt expired");
      }
      deps.assertReadyBeforeFetch?.();
      // For session creation, commit durable reservation ownership AND establish an atomic
      // provisional CAS claim BEFORE contacting Payments so a subsequent storage outage,
      // slow upstream call, 4xx/5xx, truncated 2xx, or failed finalization write can NEVER
      // leave a deletable or hijackable reservation behind.
      if (target.pathname === "/v1/checkout/session") {
        await activeLease.commitDurableOwnership(preCommitNow + COMMITTED_FALLBACK_TTL_MS);
        const owned = await readOwned(bindingStore, attemptId);
        const claimNow = playgroundNow(env);
        if (owned && owned.value.expiresAt <= claimNow) {
          throw new Error("Checkout attempt expired");
        }
        if (owned && owned.value.sessionId !== currentVisitor.sessionId) {
          throw new Error("Checkout visitor mismatch");
        }
        if (!owned) {
          const claim: PlaygroundCheckoutBindingRecord = {
            recordKind: "playground-checkout-binding",
            attemptId,
            sessionId: currentVisitor.sessionId,
            expiresAt: claimNow + CLAIM_LEASE_MS,
            provisional: true,
          };
          const inserted = await bindingStore.compareAndSet(attemptId, null, claim);
          if (!inserted.applied) {
            const existing = await readOwned(bindingStore, attemptId);
            const existingNow = playgroundNow(env);
            if (!existing) throw new Error("Checkout binding was not stored");
            if (existing.value.expiresAt <= existingNow) throw new Error("Checkout attempt expired");
            if (existing.value.sessionId !== currentVisitor.sessionId) throw new Error("Checkout visitor mismatch");
          }
        }
      }
      if (clientIp) headersSnapshot.set(PAYMENTS_CLIENT_IP_HEADER, clientIp);
      const localTarget = env.DINKUS_LOCAL_PROOF === "1" && typeof env.PAYMENTS_LOCAL_HTTP_URL === "string"
        ? new URL(target.pathname + target.search, env.PAYMENTS_LOCAL_HTTP_URL)
        : target;
      // Synchronous final gate immediately before dispatch (zero awaits between binding/JWT expiry checks and fetch).
      const finalNow = playgroundNow(env);
      if (binding && binding.expiresAt <= finalNow) {
        throw new Error("Checkout attempt expired");
      }
      const finalTenantOwner = boundMapForTenant(tenantKey).get(attemptId);
      if (finalTenantOwner && finalTenantOwner.expiresAt > finalNow && finalTenantOwner.sessionId !== currentVisitor.sessionId) {
        throw new Error("Checkout visitor mismatch");
      }
      deps.assertReadyBeforeFetch?.();
      const recordProvisionalTenantOwnership = (expiresAt?: number): void => {
        const nowFail = playgroundNow(env);
        recordTenantBoundAttempt(
          tenantKey,
          attemptId,
          currentVisitor.sessionId,
          expiresAt ?? (nowFail + CLAIM_LEASE_MS),
          nowFail,
          true,
        );
      };
      // A stored provisional claim is never deleted on an upstream refusal or error: another
      // Worker for the same visitor may be in flight to Payments (or Payments may already
      // hold a session). Keeping the claim pinned to the owning visitor lets that visitor
      // retry while preventing another visitor from hijacking it.
      let response: Response;
      try {
        // Dispatch the snapshotted immutable `dispatchInitSnapshot` rather than the caller's live `init`.
        response = await (deps.fetchImpl ?? fetch)(localTarget.href, dispatchInitSnapshot);
      } catch (dispatchError) {
        if (target.pathname === "/v1/checkout/session") {
          recordProvisionalTenantOwnership();
        }
        throw dispatchError;
      }
      if (target.pathname === "/v1/checkout/session" && !response.ok) {
        recordProvisionalTenantOwnership();
        return response;
      }
      if (target.pathname === "/v1/checkout/session" && response.ok) {
        // Consume the one response stream with a hard bound, then hand Commerce a
        // rebuilt Response. No clone/tee: an oversized body is rejected at once
        // instead of waiting on an unread sibling branch.
        let bytes: Uint8Array | null;
        try {
          bytes = await readBoundedPaymentsResponse(response);
        } catch (readError) {
          recordProvisionalTenantOwnership();
          throw readError;
        }
        if (bytes === null) {
          recordProvisionalTenantOwnership();
          throw new Error("Payments response too large");
        }
        const responseBody = new TextDecoder().decode(bytes);
        let parsed: unknown;
        try {
          parsed = JSON.parse(responseBody);
        } catch {
          recordProvisionalTenantOwnership();
          throw new Error("Payments response invalid");
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          recordProvisionalTenantOwnership();
          throw new Error("Payments response invalid");
        }
        const result = parsed as { attemptId?: unknown; session?: { expiresAt?: unknown } };
        if (typeof result.attemptId !== "string" || result.attemptId !== attemptId) {
          recordProvisionalTenantOwnership();
          throw new Error("Payments attempt identity mismatch");
        }
        const stripeExpiresAt = convertedDeadline(result.session?.expiresAt, env);
        if (stripeExpiresAt === null) {
          recordProvisionalTenantOwnership();
          throw new Error("Payments expiry unavailable");
        }
        const sessionDeadline = playgroundSessionExpiresAt(currentVisitor.sessionId, playgroundNow(env));
        const expiresAt = sessionDeadline !== undefined
          ? Math.max(stripeExpiresAt, sessionDeadline)
          : stripeExpiresAt;
        const fresh = await readOwned(bindingStore, attemptId);
        if (fresh && fresh.value.expiresAt <= playgroundNow(env)) {
          throw new Error("Checkout attempt expired");
        }
        if (fresh && fresh.value.sessionId !== currentVisitor.sessionId) {
          throw new Error("Checkout visitor mismatch");
        }
        if (!fresh) {
          recordProvisionalTenantOwnership(expiresAt);
          throw new Error("Checkout binding was not stored");
        }
        const next: PlaygroundCheckoutBindingRecord = {
          recordKind: "playground-checkout-binding",
          attemptId,
          sessionId: currentVisitor.sessionId,
          expiresAt,
        };
        if (!(await persistBinding(bindingStore, fresh, next, env))) {
          recordProvisionalTenantOwnership(expiresAt);
          await activeLease.commitDurableOwnership(expiresAt).catch(() => {});
          throw new Error("Checkout binding was not stored");
        }
        recordTenantBoundAttempt(tenantKey, attemptId, currentVisitor.sessionId, expiresAt, playgroundNow(env), false);
        const rebuiltHeaders = new Headers(response.headers);
        rebuiltHeaders.delete("content-length");
        rebuiltHeaders.delete("content-encoding");
        return new Response(bytes.buffer as ArrayBuffer, { status: response.status, statusText: response.statusText, headers: rebuiltHeaders });
      }
      return response;
    } finally {
      if (ownedLease) await ownedLease.release().catch(() => {});
    }
  };
}

function hasAtomicCas(store: PlaygroundCheckoutBindingStore): boolean {
  return typeof store.getVersioned === "function"
    && typeof store.compareAndSet === "function"
    && typeof store.compareAndDelete === "function";
}

type OwnedBinding = { value: PlaygroundCheckoutBindingRecord; revision: string };

async function readOwned(store: PlaygroundCheckoutBindingStore, attemptId: string): Promise<OwnedBinding | null> {
  const versioned = await store.getVersioned(attemptId);
  return versioned ? { value: versioned.value, revision: versioned.revision } : null;
}

function bindingSatisfies(
  value: PlaygroundCheckoutBindingRecord | null | undefined,
  expected: PlaygroundCheckoutBindingRecord,
  now: number,
): boolean {
  return Boolean(value
    && !value.provisional
    && value.attemptId === expected.attemptId
    && value.sessionId === expected.sessionId
    && value.expiresAt >= expected.expiresAt
    && value.expiresAt > now);
}

function convertedDeadline(value: unknown, env: EnvLike): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const expiresAt = value * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= playgroundNow(env)) return null;
  return expiresAt;
}

async function persistBinding(
  store: PlaygroundCheckoutBindingStore,
  basis: OwnedBinding,
  next: PlaygroundCheckoutBindingRecord,
  env: EnvLike,
): Promise<boolean> {
  let current: OwnedBinding = basis;
  for (let attempt = 0; attempt < BINDING_WRITE_ATTEMPTS; attempt += 1) {
    try {
      const now = playgroundNow(env);
      if (current.value.sessionId !== next.sessionId || current.value.expiresAt <= now) return false;
      if (bindingSatisfies(current.value, next, now)) return true;
      const targetExpiresAt = current.value.provisional
        ? next.expiresAt
        : Math.max(current.value.expiresAt, next.expiresAt);
      const candidate: PlaygroundCheckoutBindingRecord = {
        recordKind: "playground-checkout-binding",
        attemptId: next.attemptId,
        sessionId: next.sessionId,
        expiresAt: targetExpiresAt,
      };
      const result = await store.compareAndSet(next.attemptId, current.revision, candidate);
      if (!result.applied) {
        const latest = await readOwned(store, next.attemptId);
        const latestNow = playgroundNow(env);
        if (!latest || latest.value.sessionId !== next.sessionId || latest.value.expiresAt <= latestNow) {
          return false;
        }
        if (bindingSatisfies(latest.value, next, latestNow)) return true;
        current = latest;
        continue;
      }
      const verified = await readOwned(store, next.attemptId);
      const verifyNow = playgroundNow(env);
      if (bindingSatisfies(verified?.value, candidate, verifyNow)) return true;
      if (!verified || verified.value.sessionId !== next.sessionId || verified.value.expiresAt <= verifyNow) {
        return false;
      }
      current = verified;
    } catch {
      // A failed or lost write is retried so a created Payments session still gets a local owner.
    }
  }
  return false;
}

function readAttemptId(body: BodyInit | null | undefined): string | null {
  if (typeof body !== "string") return null;
  try {
    const value = JSON.parse(body) as { attemptId?: unknown };
    return typeof value.attemptId === "string" && value.attemptId.length > 0 ? value.attemptId : null;
  } catch {
    return null;
  }
}

/**
 * Reads the session response body once, bounded. On overflow the stream is
 * cancelled without awaiting (cancellation must never delay the rejection).
 */
export async function readBoundedPaymentsResponse(response: Response): Promise<Uint8Array | null> {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > MAX_PAYMENTS_RESPONSE_BYTES)) {
    response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_PAYMENTS_RESPONSE_BYTES) {
        reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
