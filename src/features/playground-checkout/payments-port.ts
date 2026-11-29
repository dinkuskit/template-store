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
  type PlaygroundCheckoutBindingRecord,
  type PlaygroundCheckoutBindingStore,
} from "./binding-auth.js";
export { playgroundAttemptBelongsToVisitor } from "./binding-auth.js";
export { playgroundCheckoutBindingStore } from "./binding-store.js";
export type { PlaygroundCheckoutBindingStore } from "./binding-auth.js";
import {
  isCheckoutEnabled,
  readStripeAccount,
  PAYMENTS_CLIENT_IP_HEADER,
  readPaymentsConfig,
} from "./index.js";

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

const stripeAccount = readStripeAccount;

/**
 * Payments (#41) serves the playground tenant on session, lookup and receipt
 * only; its binding is fixed (binding ref "playground", Stripe test mode). So
 * Commerce's binding pre-check is answered here with that fixed binding
 * instead of calling a route the playground pass cannot reach.
 */
export function playgroundPaymentsFetch(
  env: EnvLike,
  deps: { fetchImpl?: typeof fetch; passFetchImpl?: typeof fetch } = {},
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
    const attemptId = readAttemptId(init.body);
    if (!attemptId) throw new Error("Checkout attempt unavailable");
    const bindingStore = currentVisitor.bindings;
    if (!bindingStore) throw new Error("Visitor binding store unavailable");
    // Payments requires the visitor IP to create a session (per-IP limit); a
    // lookup forwards it when known.
    if (!clientIp && target.pathname === "/v1/checkout/session") throw new Error("Visitor IP unavailable");
    const headers = new Headers(init.headers);
    if (clientIp) headers.set(PAYMENTS_CLIENT_IP_HEADER, clientIp);
    const localTarget = env.DINKUS_LOCAL_PROOF === "1" && typeof env.PAYMENTS_LOCAL_HTTP_URL === "string"
      ? new URL(target.pathname + target.search, env.PAYMENTS_LOCAL_HTTP_URL)
      : target;
    const callUpstream = () => (deps.fetchImpl ?? fetch)(localTarget.href, { ...init, headers, redirect: "manual" });
    if (target.pathname === "/v1/checkout/session") {
      return withAttemptFlight(attemptId, () => bindPlaygroundSession({
        env,
        bindingStore,
        attemptId,
        sessionId: currentVisitor.sessionId,
        callUpstream,
      }));
    }
    const binding = await bindingStore.get(attemptId);
    if (binding && binding.expiresAt <= playgroundNow(env)) {
      throw new Error("Checkout attempt expired");
    } else if (binding && binding.sessionId !== currentVisitor.sessionId) {
      throw new Error("Checkout visitor mismatch");
    }
    if (!binding) throw new Error("Checkout attempt is not bound to this visitor");
    return callUpstream();
  };
}

const attemptFlights = new Map<string, Promise<void>>();

function withAttemptFlight<T>(attemptId: string, run: () => Promise<T>): Promise<T> {
  const previous = attemptFlights.get(attemptId) ?? Promise.resolve();
  const current = previous.then(run, run);
  const settled = current.then(() => undefined, () => undefined);
  attemptFlights.set(attemptId, settled);
  void settled.then(() => {
    if (attemptFlights.get(attemptId) === settled) attemptFlights.delete(attemptId);
  });
  return current;
}

type OwnedBinding = { value: PlaygroundCheckoutBindingRecord; revision: string | null };

async function readOwned(store: PlaygroundCheckoutBindingStore, attemptId: string): Promise<OwnedBinding | null> {
  if (store.getVersioned) {
    const versioned = await store.getVersioned(attemptId);
    return versioned ? { value: versioned.value, revision: versioned.revision } : null;
  }
  const value = await store.get(attemptId);
  return value ? { value, revision: null } : null;
}

function sameBinding(
  value: PlaygroundCheckoutBindingRecord | null | undefined,
  expected: PlaygroundCheckoutBindingRecord,
): boolean {
  return Boolean(value
    && value.attemptId === expected.attemptId
    && value.sessionId === expected.sessionId
    && value.expiresAt === expected.expiresAt);
}

async function releaseClaim(store: PlaygroundCheckoutBindingStore, owned: OwnedBinding): Promise<void> {
  if (!owned.revision || !store.compareAndDelete) return;
  await store.compareAndDelete(owned.value.attemptId, owned.revision);
}

function convertedDeadline(value: unknown, env: EnvLike): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const expiresAt = value * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= playgroundNow(env)) return null;
  return expiresAt;
}

async function persistBinding(
  store: PlaygroundCheckoutBindingStore,
  basis: OwnedBinding | null,
  next: PlaygroundCheckoutBindingRecord,
  env: EnvLike,
): Promise<boolean> {
  let expectedRevision = basis?.revision ?? null;
  for (let attempt = 0; attempt < BINDING_WRITE_ATTEMPTS; attempt += 1) {
    try {
      if (store.compareAndSet) {
        const result = await store.compareAndSet(next.attemptId, expectedRevision, next);
        if (!result.applied) {
          const current = await readOwned(store, next.attemptId);
          if (sameBinding(current?.value, next)) return true;
          if (!current?.revision || current.value.sessionId !== next.sessionId || current.value.expiresAt <= playgroundNow(env)) {
            return false;
          }
          expectedRevision = current.revision;
          continue;
        }
      } else {
        await store.put(next.attemptId, next);
      }
      if (sameBinding(await store.get(next.attemptId), next)) return true;
    } catch {
      // A failed or lost write is retried so a created Payments session still gets a local owner.
    }
  }
  return false;
}

async function bindPlaygroundSession(input: {
  env: EnvLike;
  bindingStore: PlaygroundCheckoutBindingStore;
  attemptId: string;
  sessionId: string;
  callUpstream: () => Promise<Response>;
}): Promise<Response> {
  const { env, bindingStore, attemptId, sessionId, callUpstream } = input;
  let owned = await readOwned(bindingStore, attemptId);
  if (owned && owned.value.expiresAt <= playgroundNow(env)) throw new Error("Checkout attempt expired");
  if (owned && owned.value.sessionId !== sessionId) throw new Error("Checkout visitor mismatch");
  let createdClaim = false;
  if (!owned && bindingStore.compareAndSet) {
    const claim = {
      recordKind: "playground-checkout-binding" as const,
      attemptId,
      sessionId,
      expiresAt: playgroundNow(env) + CLAIM_LEASE_MS,
    };
    const inserted = await bindingStore.compareAndSet(attemptId, null, claim);
    if (inserted.applied) {
      owned = { value: claim, revision: inserted.revision };
      createdClaim = true;
    } else {
      owned = await readOwned(bindingStore, attemptId);
      if (!owned) throw new Error("Checkout binding was not stored");
      if (owned.value.expiresAt <= playgroundNow(env)) throw new Error("Checkout attempt expired");
      if (owned.value.sessionId !== sessionId) throw new Error("Checkout visitor mismatch");
    }
  }
  let response: Response;
  try {
    response = await callUpstream();
  } catch (error) {
    if (createdClaim && owned) await releaseClaim(bindingStore, owned);
    throw error;
  }
  if (!response.ok) {
    if (createdClaim && owned) await releaseClaim(bindingStore, owned);
    return response;
  }
  let accepted = false;
  try {
    // Consume the one response stream with a hard bound, then hand Commerce a
    // rebuilt Response. No clone/tee: an oversized body is rejected at once
    // instead of waiting on an unread sibling branch.
    const bytes = await readBoundedPaymentsResponse(response);
    if (bytes === null) throw new Error("Payments response too large");
    let result: { attemptId?: unknown; session?: { expiresAt?: unknown } };
    try {
      result = JSON.parse(new TextDecoder().decode(bytes)) as { attemptId?: unknown; session?: { expiresAt?: unknown } };
    } catch {
      throw new Error("Payments response invalid");
    }
    if (typeof result.attemptId !== "string" || result.attemptId !== attemptId) {
      throw new Error("Payments attempt identity mismatch");
    }
    const expiresAt = convertedDeadline(result.session?.expiresAt, env);
    if (expiresAt === null) throw new Error("Payments expiry unavailable");
    const fresh = await readOwned(bindingStore, attemptId);
    if (fresh && fresh.value.expiresAt <= playgroundNow(env)) throw new Error("Checkout attempt expired");
    if (fresh && fresh.value.sessionId !== sessionId) throw new Error("Checkout visitor mismatch");
    const next = {
      recordKind: "playground-checkout-binding" as const,
      attemptId,
      sessionId,
      expiresAt,
    };
    accepted = true;
    if (!(await persistBinding(bindingStore, fresh ?? owned, next, env))) {
      throw new Error("Checkout binding was not stored");
    }
    const rebuiltHeaders = new Headers(response.headers);
    rebuiltHeaders.delete("content-length");
    rebuiltHeaders.delete("content-encoding");
    return new Response(bytes.buffer as ArrayBuffer, {
      status: response.status,
      statusText: response.statusText,
      headers: rebuiltHeaders,
    });
  } catch (error) {
    if (createdClaim && owned && !accepted) {
      const current = await readOwned(bindingStore, attemptId);
      if (current && sameBinding(current.value, owned.value)) await releaseClaim(bindingStore, current);
    }
    throw error;
  }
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
