import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { admitRegistryCheckoutConfig } from "@dinkuskit/playground-commerce/features/checkout";
import { resetStorePassCache } from "../../apps/playground/src/features/playground-checkout/index.js";
import {
  playgroundAttemptBelongsToVisitor,
  playgroundPaymentsFetch,
  withCheckoutVisitor,
} from "../../apps/playground/src/features/playground-checkout/payments-port.js";
import type {
  PlaygroundCheckoutBindingRecord,
  PlaygroundCheckoutBindingStore,
} from "../../apps/playground/src/features/playground-checkout/binding-auth.js";
import { playgroundDinkusKitFetch } from "../../apps/playground/src/features/playground-plugins/dinkuskit-stand-in.js";
import { PLAYGROUND_TTL_SECONDS } from "../../apps/playground/src/features/playground/contract.js";
import { PLAYGROUND_FLAT_RATE_SHIPPING } from "../../apps/playground/src/features/playground/flat-rate-shipping.js";

const env = {
  DINKUS_CHECKOUT_ENABLED: "1",
  PAYMENTS_URL: "https://payments.dinkuskit.com",
  PAYMENTS_STORE_KEY: `dk_store_${"k".repeat(43)}`,
  PAYMENTS_STRIPE_ACCOUNT_ID: "acct_TEST1",
  EMDASH_SITE_URL: "https://playground.dinkuskit.com",
};
const STORE = "https://playground.dinkuskit.com";

function createMemoryBindingStore(): PlaygroundCheckoutBindingStore {
  let seq = 0;
  const entries = new Map<string, { value: PlaygroundCheckoutBindingRecord; revision: string }>();
  const locks = new Map<string, { sessionId: string; leaseId: string; committed: boolean }>();
  const nextRev = () => `rev-${++seq}`;
  return {
    get: async (id) => entries.get(id)?.value ?? null,
    put: async (id, value) => { entries.set(id, { value, revision: nextRev() }); },
    reserve: async (id, sessionId) => {
      const existing = locks.get(id);
      if (existing) {
        if (existing.sessionId !== sessionId || !existing.committed) return null;
        return {
          release: async () => {},
          verify: async () => locks.get(id)?.sessionId === sessionId,
          commitOwnership: async () => { existing.committed = true; },
        };
      }
      const leaseId = crypto.randomUUID();
      const record = { sessionId, leaseId, committed: false };
      locks.set(id, record);
      return {
        release: async () => {
          const current = locks.get(id);
          if (current && !current.committed && current.leaseId === leaseId) locks.delete(id);
        },
        verify: async () => {
          const current = locks.get(id);
          return Boolean(current && current.sessionId === sessionId && (current.committed || current.leaseId === leaseId));
        },
        commitOwnership: async () => { record.committed = true; },
      };
    },
    getVersioned: async (id) => {
      const entry = entries.get(id);
      return entry ? { value: entry.value, revision: entry.revision } : null;
    },
    compareAndSet: async (id, expectedRevision, value) => {
      const current = entries.get(id);
      if (expectedRevision === null) {
        if (current) return { applied: false };
      } else if (!current || current.revision !== expectedRevision) {
        return { applied: false };
      }
      const revision = nextRev();
      entries.set(id, { value, revision });
      return { applied: true, revision };
    },
    compareAndDelete: async (id, expectedRevision) => {
      const current = entries.get(id);
      if (!current || current.revision !== expectedRevision) return false;
      entries.delete(id);
      return true;
    },
  };
}

let bindings: PlaygroundCheckoutBindingStore;
beforeEach(() => {
  resetStorePassCache();
  bindings = createMemoryBindingStore();
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** A real pass the real DinkusKit.com would hand the playground's own checkout key. */
const realPass = (secondsLeft = 300) =>
  `h.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + secondsLeft })).replaceAll("=", "")}.s`;
const json = (init: RequestInit) => JSON.stringify(init.body === undefined ? {} : JSON.parse(init.body as string));
const post = (body: unknown, key?: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
  body: JSON.stringify(body),
});

describe("the pretend DinkusKit sets up the visitor's Commerce (template-one-build-registry-20261031)", () => {
  const standIn = (environment: Record<string, unknown>, network = vi.fn(async () => new Response("network", { status: 599 }))) =>
    ({ network, fetch: playgroundDinkusKitFetch(network as never, { env: () => environment, origin: () => STORE }) });
  const connectCommerceKey = async (fetchImpl: typeof globalThis.fetch): Promise<string> => {
    const verifier = "commerce-port-pkce-verifier-0123456789abcdef";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const started = await (await fetchImpl("https://dinkuskit.com/api/store-connections", post({
      protocol_version: 2,
      client_id: "dinkus-commerce-emdash",
      service: "commerce",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }))).json() as { connection_id: string };
    const approved = await (await fetchImpl("https://dinkuskit.com/api/store-connections/token", post({
      client_id: "dinkus-commerce-emdash",
      connection_id: started.connection_id,
      code_verifier: verifier,
    }))).json() as { store_key: string };
    return approved.store_key;
  };
  const settingsPass = async (fetch: typeof globalThis.fetch) => {
    const key = await connectCommerceKey(fetch);
    const pass = await (await fetch("https://dinkuskit.com/api/store-passes",
      post({ site_id: "playground", scope: "commerce:settings", audience: "dinkuskit" }, key))).json() as { access_token: string };
    return pass.access_token;
  };
  const settings = async (fetch: typeof globalThis.fetch) => (await fetch("https://dinkuskit.com/api/commerce-settings?shipping=free-over",
    { method: "GET", headers: { authorization: `Bearer ${await settingsPass(fetch)}` } })).json();

  it("hands Commerce the playground's checkout settings, which Commerce's own rules admit", async () => {
    const { fetch, network } = standIn(env);
    const value = await settings(fetch);
    expect(value).toMatchObject({ enabled: true, siteId: "playground", bindingRef: "playground", providerId: "stripe", stripeAccountId: "acct_TEST1",
      mode: "test", paymentsOrigin: "https://payments.dinkuskit.com", commerceOrigin: STORE });
    expect((value as { shipping: unknown }).shipping).toEqual(PLAYGROUND_FLAT_RATE_SHIPPING);
    expect(admitRegistryCheckoutConfig(value, STORE)).toMatchObject({ siteId: "playground", mode: "test" });
    expect(network).not.toHaveBeenCalled();
  });

  it("hands Commerce turned-off settings, so its checkout stays closed, unless the flag and every value are set", async () => {
    for (const environment of [{ ...env, DINKUS_CHECKOUT_ENABLED: "0" }, { ...env, PAYMENTS_URL: undefined },
      { ...env, PAYMENTS_STORE_KEY: undefined }, { ...env, PAYMENTS_STRIPE_ACCOUNT_ID: undefined },
      { ...env, EMDASH_SITE_URL: undefined }]) {
      const value = await settings(standIn(environment).fetch);
      expect(value).toEqual({ schema: "dinkuskit.commerce.registry-checkout/v1", enabled: false });
      expect(admitRegistryCheckoutConfig(value, STORE)).toBeNull();
    }
  });

  it("mints a local stand-in checkout pass from Commerce's key and swaps in the real playground pass only inside guarded visitor checkout", async () => {
    const pass = realPass();
    const passes = vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${env.PAYMENTS_STORE_KEY}`);
      expect(JSON.parse(init.body as string)).toEqual({ site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" });
      return Response.json({ access_token: pass, token_type: "Bearer", expires_in: 300 });
    });
    vi.stubGlobal("fetch", passes);
    const expiresAt = Math.floor(Date.now() / 1000) + 1800;
    const network = vi.fn(async (_url: string, init: RequestInit) =>
      Response.json({
        outcome: "open",
        attemptId: (JSON.parse(init.body as string) as { attemptId?: string }).attemptId,
        session: { sessionId: "cs_test_1", expiresAt },
      }));
    const { fetch } = standIn(env, network as never);
    const key = await connectCommerceKey(fetch);
    const ask = post({ site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" }, key);
    const answer = await (await fetch("https://dinkuskit.com/api/store-passes", ask)).json() as { access_token: string; expires_in: number };
    // Never hands the raw real playground Payments JWT back to storePass callers.
    expect(answer.access_token).not.toBe(pass);
    expect(answer.expires_in).toBeGreaterThan(250);
    expect(passes).not.toHaveBeenCalled();

    // Outside a visitor checkout request, the stand-in checkout pass is refused without touching PAYMENTS_STORE_KEY.
    expect((await fetch("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: `Bearer ${answer.access_token}` },
      body: JSON.stringify({ attemptId: "att_no_visitor" }),
    })).status).toBe(503);
    expect(passes).not.toHaveBeenCalled();

    // Inside an active visitor checkout session, guardedPayments swaps in the real playground pass.
    const session = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      fetch("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${answer.access_token}` },
        body: JSON.stringify({ attemptId: "att_swapped" }),
      }), bindings);
    expect(session.status).toBe(200);
    expect(passes).toHaveBeenCalledTimes(1);
    expect(new Headers((network.mock.calls[0] as unknown as [string, RequestInit])[1].headers).get("authorization")).toBe(`Bearer ${pass}`);

    const offStandIn = standIn({ ...env, DINKUS_CHECKOUT_ENABLED: "0" });
    const offKey = await connectCommerceKey(offStandIn.fetch);
    const off = await offStandIn.fetch("https://dinkuskit.com/api/store-passes",
      post({ site_id: "playground", scope: "payments:checkout", audience: "dinkus-payments" }, offKey));
    expect(off.status).toBe(403);
    resetStorePassCache();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));
    const failedSwap = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      fetch("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${answer.access_token}` },
        body: JSON.stringify({ attemptId: "att_swap_fail" }),
      }), bindings);
    expect(failedSwap.status).toBe(503);
  });

  it("puts Commerce's real-pass Payments calls through the playground's checkout guard", async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 1800;
    const network = vi.fn(async (_url: string, init: RequestInit) =>
      Response.json({
        outcome: "open",
        attemptId: (JSON.parse(init.body as string) as { attemptId?: string }).attemptId,
        session: { sessionId: "cs_test_1", expiresAt },
      }));
    const { fetch } = standIn(env, network as never);
    const binding = await fetch("https://payments.dinkuskit.com/v1/checkout-binding?bindingRef=playground", { method: "GET", headers: { authorization: `Bearer ${realPass()}` } });
    expect(await binding.json()).toEqual({ bindingRef: "playground", providerId: "stripe", stripeAccountId: "acct_TEST1", mode: "test", ready: true });
    // EmDash hands a plugin's request body over as bytes.
    const body = new TextEncoder().encode(JSON.stringify({ attemptId: "att_1" })).buffer;
    const session = await withCheckoutVisitor("203.0.113.7", "visitor-a", () => fetch("https://payments.dinkuskit.com/v1/checkout/session",
      { method: "POST", headers: { authorization: `Bearer ${realPass()}` }, body }), bindings);
    expect(session.status).toBe(200);
    expect(new Headers((network.mock.calls[0] as unknown as [string, RequestInit])[1].headers).get("x-dinkus-client-ip")).toBe("203.0.113.7");
    expect(await playgroundAttemptBelongsToVisitor("att_1", "visitor-a", bindings)).toBe(true);
    // Another visitor's lookup, and a route the playground tenant does not serve, are refused before any call.
    const before = network.mock.calls.length;
    const foreign = await withCheckoutVisitor("203.0.113.8", "visitor-b", () => fetch("https://payments.dinkuskit.com/v1/checkout/lookup",
      { method: "POST", headers: { authorization: `Bearer ${realPass()}` }, body: JSON.stringify({ attemptId: "att_1" }) }), bindings);
    expect(foreign.status).toBe(503);
    expect((await fetch("https://payments.dinkuskit.com/v1/checkout/wakes?bindingRef=playground", { method: "GET", headers: { authorization: `Bearer ${realPass()}` } })).status).toBe(503);
    expect(network.mock.calls.length).toBe(before);
    expect(json({ body: undefined })).toBe("{}");
  });
});

describe("the playground's checkout guard", () => {
  it("answers the binding pre-check locally and adds the visitor IP to session calls", async () => {
    const upstream = vi.fn(async () => Response.json({
      outcome: "open",
      attemptId: "att_0",
      session: { sessionId: "cs_test_0", expiresAt: Math.floor(Date.now() / 1000) + 1800 },
    }));
    const scoped = playgroundPaymentsFetch(env, { fetchImpl: upstream as never });
    const binding = await scoped("https://payments.dinkuskit.com/v1/checkout-binding?bindingRef=playground", { method: "GET" });
    expect(await binding.json()).toEqual({ bindingRef: "playground", providerId: "stripe", stripeAccountId: "acct_TEST1", mode: "test", ready: true });
    expect(upstream).not.toHaveBeenCalled();
    await expect(scoped("https://payments.dinkuskit.com/v1/checkout/session", { method: "POST", headers: { "x-dinkus-site": "playground" } }))
      .rejects.toThrow(/Visitor session/);
    await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      scoped("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { "x-dinkus-site": "playground" },
        body: JSON.stringify({ attemptId: "att_0" }),
      }), bindings);
    const headers = new Headers((upstream.mock.calls[0] as unknown as [string, RequestInit])[1].headers);
    expect(headers.get("x-dinkus-client-ip")).toBe("203.0.113.7");
    expect(headers.get("x-dinkus-site")).toBe("playground");
    await expect(scoped("https://evil.test/v1/checkout/session", { method: "POST" })).rejects.toThrow();
    await expect(scoped("https://payments.dinkuskit.com/v1/checkout/wakes?bindingRef=playground", { method: "GET" })).rejects.toThrow();
  });

  it("binds payment attempts to the playground session before lookup, and refuses expired ones", async () => {
    const upstream = vi.fn(async (_url: string, init: RequestInit) => Response.json({
      outcome: "open", attemptId: (JSON.parse(init.body as string) as { attemptId?: string }).attemptId,
      session: { sessionId: "cs_isolated", expiresAt: Math.floor(Date.now() / 1000) + 1800 },
    }));
    const scoped = playgroundPaymentsFetch(env, { fetchImpl: upstream as never });
    const call = (path: string, visitor: string) => withCheckoutVisitor("203.0.113.7", visitor, () =>
      scoped(`https://payments.dinkuskit.com${path}`, { method: "POST", body: JSON.stringify({ attemptId: "att_isolated" }) }), bindings);
    await call("/v1/checkout/session", "visitor-a");
    const callsAfterCreate = upstream.mock.calls.length;
    await expect(call("/v1/checkout/lookup", "visitor-b")).rejects.toThrow(/visitor mismatch|not bound/);
    await expect(call("/v1/checkout/lookup", "visitor-reset")).rejects.toThrow(/visitor mismatch|not bound/);
    expect(upstream).toHaveBeenCalledTimes(callsAfterCreate);
    await call("/v1/checkout/lookup", "visitor-a");
    expect(upstream).toHaveBeenCalledTimes(callsAfterCreate + 1);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 31 * 60 * 1000);
    await expect(call("/v1/checkout/lookup", "visitor-a")).rejects.toThrow(/expired/);
    expect(await playgroundAttemptBelongsToVisitor("missing-attempt", "visitor-a", bindings)).toBe(false);
  });
});

describe("playground checkout binding guards", () => {
  const session = (
    scoped: ReturnType<typeof playgroundPaymentsFetch>,
    attemptId: string,
    visitor = "visitor-a",
    store: PlaygroundCheckoutBindingStore = bindings,
  ) => withCheckoutVisitor("203.0.113.7", visitor, () => scoped("https://payments.dinkuskit.com/v1/checkout/session", {
    method: "POST",
    body: JSON.stringify({ attemptId }),
  }), store);

  it("lets only the first concurrent caller bind an attempt", async () => {
    let started = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const upstream = vi.fn(async (_url: string, init: RequestInit) => {
      started += 1;
      if (started === 1) await gate;
      return Response.json({
        outcome: "open",
        attemptId: JSON.parse(init.body as string).attemptId,
        session: { sessionId: "cs_race", expiresAt: Math.floor(Date.now() / 1000) + 1800 },
      });
    });
    const scoped = playgroundPaymentsFetch(env, { fetchImpl: upstream as never });
    const first = session(scoped, "att_race", "visitor-a");
    const second = session(scoped, "att_race", "visitor-b");
    const resultsPromise = Promise.allSettled([first, second]);
    await vi.waitFor(() => expect(started).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 30));
    release();
    const results = await resultsPromise;
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await bindings.get("att_race")).toMatchObject({ sessionId: "visitor-a" });
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
  });

  it("stores a local owner when the first binding write does not stick", async () => {
    const backing = createMemoryBindingStore();
    let updates = 0;
    const flaky: PlaygroundCheckoutBindingStore = {
      ...backing,
      compareAndSet: async (id, expectedRevision, value) => {
        if (expectedRevision !== null) {
          updates += 1;
          if (updates === 1) return { applied: true, revision: "dropped-rev" };
        }
        return backing.compareAndSet(id, expectedRevision, value);
      },
    };
    const expiresAt = Math.floor(Date.now() / 1000) + 1800;
    const upstream = vi.fn(async () => Response.json({
      outcome: "open", attemptId: "att_owner", session: { sessionId: "cs_owner", expiresAt },
    }));
    const scoped = playgroundPaymentsFetch(env, { fetchImpl: upstream as never });
    const response = await session(scoped, "att_owner", "visitor-a", flaky);
    expect(response.status).toBe(200);
    expect(await flaky.get("att_owner")).toEqual({
      recordKind: "playground-checkout-binding", attemptId: "att_owner", sessionId: "visitor-a", expiresAt: expiresAt * 1000,
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(updates).toBe(2);
  });

  it("stores a local owner when the first binding write throws", async () => {
    const backing = createMemoryBindingStore();
    let updates = 0;
    const flaky: PlaygroundCheckoutBindingStore = {
      ...backing,
      compareAndSet: async (id, expectedRevision, value) => {
        if (expectedRevision !== null) {
          updates += 1;
          if (updates === 1) throw new Error("transient binding write");
        }
        return backing.compareAndSet(id, expectedRevision, value);
      },
    };
    const expiresAt = Math.floor(Date.now() / 1000) + 1800;
    const upstream = vi.fn(async () => Response.json({
      outcome: "open", attemptId: "att_retry", session: { sessionId: "cs_retry", expiresAt },
    }));
    const scoped = playgroundPaymentsFetch(env, { fetchImpl: upstream as never });
    const response = await session(scoped, "att_retry", "visitor-a", flaky);
    expect(response.status).toBe(200);
    expect(await flaky.get("att_retry")).toEqual({
      recordKind: "playground-checkout-binding", attemptId: "att_retry", sessionId: "visitor-a", expiresAt: expiresAt * 1000,
    });
    expect(updates).toBe(2);
  });

  it("fails closed without calling Payments when the binding store lacks atomic CAS", async () => {
    const records = new Map<string, PlaygroundCheckoutBindingRecord>();
    const put = vi.fn(async (id: string, value: PlaygroundCheckoutBindingRecord) => { records.set(id, value); });
    const nonAtomic = {
      get: async (id: string) => records.get(id) ?? null,
      put,
    } as unknown as PlaygroundCheckoutBindingStore;
    const upstream = vi.fn(async () => Response.json({
      outcome: "open",
      attemptId: "att_no_cas",
      session: { sessionId: "cs_no_cas", expiresAt: Math.floor(Date.now() / 1000) + 1800 },
    }));
    const scoped = playgroundPaymentsFetch(env, { fetchImpl: upstream as never });
    await expect(session(scoped, "att_no_cas", "visitor-a", nonAtomic))
      .rejects.toThrow("Visitor binding store unavailable");
    await expect(withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      scoped("https://payments.dinkuskit.com/v1/checkout/lookup", {
        method: "POST",
        body: JSON.stringify({ attemptId: "att_no_cas" }),
      }), nonAtomic)).rejects.toThrow("Visitor binding store unavailable");
    expect(upstream).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("keeps expiresAt monotonic and never overwrites a newer deadline with an older one", async () => {
    const now = 1_750_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const attemptId = "att_monotonic";
    const laterSec = Math.floor(now / 1000) + 2400;
    const earlierSec = Math.floor(now / 1000) + 1200;
    const responses = [laterSec, earlierSec];
    const upstream = vi.fn(async () => Response.json({
      outcome: "open",
      attemptId,
      session: { sessionId: "cs_mono", expiresAt: responses.shift() },
    }));
    const scoped = playgroundPaymentsFetch(env, { fetchImpl: upstream as never });
    expect((await session(scoped, attemptId, "visitor-a")).status).toBe(200);
    expect(await bindings.get(attemptId)).toEqual({
      recordKind: "playground-checkout-binding", attemptId, sessionId: "visitor-a", expiresAt: laterSec * 1000,
    });
    expect((await session(scoped, attemptId, "visitor-a")).status).toBe(200);
    expect(await bindings.get(attemptId)).toEqual({
      recordKind: "playground-checkout-binding", attemptId, sessionId: "visitor-a", expiresAt: laterSec * 1000,
    });
  });

  it("preserves the owning visitor's provisional claim on 4xx, 5xx, and timeouts while allowing the owner to retry", async () => {
    const now = 1_750_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const finalizedSec = Math.floor(now / 1000) + 1800;
    for (const status of [400, 422, 429]) {
      const attemptId = `att_4xx_${status}`;
      let refuse = true;
      const upstream = vi.fn(async () => refuse
        ? new Response("refused", { status })
        : Response.json({ outcome: "open", attemptId, session: { sessionId: `cs_${status}`, expiresAt: finalizedSec } }));
      const scoped = playgroundPaymentsFetch(env, { fetchImpl: upstream as never });
      expect((await session(scoped, attemptId, "visitor-a")).status).toBe(status);
      // Provisional claim remains pinned to visitor-a so visitor-b cannot hijack it.
      expect(await bindings.get(attemptId)).toMatchObject({ sessionId: "visitor-a", provisional: true });
      await expect(session(scoped, attemptId, "visitor-b")).rejects.toThrow(/visitor mismatch/);
      expect(upstream).toHaveBeenCalledTimes(1);
      // The owning visitor can still retry and finalize the same attempt cleanly.
      refuse = false;
      expect((await session(scoped, attemptId, "visitor-a")).status).toBe(200);
      expect(await bindings.get(attemptId)).toEqual({
        recordKind: "playground-checkout-binding", attemptId, sessionId: "visitor-a", expiresAt: finalizedSec * 1000,
      });
    }

    // 5xx and network timeouts also keep the claim pinned to visitor-a.
    const serverErrScoped = playgroundPaymentsFetch(env, { fetchImpl: (async () => new Response("err", { status: 503 })) as never });
    expect((await session(serverErrScoped, "att_503", "visitor-a")).status).toBe(503);
    expect(await bindings.get("att_503")).toMatchObject({ sessionId: "visitor-a", provisional: true });

    const timeoutScoped = playgroundPaymentsFetch(env, { fetchImpl: (async () => { throw new Error("network timeout"); }) as never });
    await expect(session(timeoutScoped, "att_timeout", "visitor-a")).rejects.toThrow(/network timeout/);
    expect(await bindings.get("att_timeout")).toMatchObject({ sessionId: "visitor-a", provisional: true });
  });

  it("does not revive a binding that expires while the session update is in flight", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const attemptId = "att_inflight";
    const originalExpiry = now + 60_000;
    await bindings.put(attemptId, {
      recordKind: "playground-checkout-binding",
      attemptId,
      sessionId: "visitor-a",
      expiresAt: originalExpiry,
    });
    const upstream = vi.fn(async () => {
      vi.spyOn(Date, "now").mockReturnValue(now + 120_000);
      return Response.json({
        outcome: "open",
        attemptId,
        session: { sessionId: "cs_late", expiresAt: Math.floor((now + 120_000) / 1000) + 1800 },
      });
    });
    const scoped = playgroundPaymentsFetch(env, { fetchImpl: upstream as never });
    await expect(session(scoped, attemptId)).rejects.toThrow(/expired/);
    expect(await bindings.get(attemptId)).toMatchObject({ expiresAt: originalExpiry });
  });

  it("rejects a non-finite or stale converted Payments deadline before storing it", async () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const deadlines = [1e308, Math.floor(now / 1000) - 5, now / 1000];
    for (const [index, expiresAt] of deadlines.entries()) {
      const attemptId = `att_deadline_${index}`;
      const upstream = vi.fn(async () => Response.json({
        outcome: "open",
        attemptId,
        session: { sessionId: "cs_bad", expiresAt },
      }));
      const scoped = playgroundPaymentsFetch(env, { fetchImpl: upstream as never });
      await expect(session(scoped, attemptId)).rejects.toThrow(/expir/);
      // Pre-Payments claim stays provisional with the bounded lease rather than storing the bad deadline.
      expect(await bindings.get(attemptId)).toEqual({
        recordKind: "playground-checkout-binding",
        attemptId,
        sessionId: "visitor-a",
        expiresAt: now + 1_860_000,
        provisional: true,
      });
    }
  });
});

describe("playground Payments session response bounding", () => {
  function streamed(chunks: number, chunkBytes: number, onCancel: () => Promise<void> = () => new Promise(() => {})) {
    let sent = 0;
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= chunks) { controller.close(); return; }
        sent += 1;
        controller.enqueue(new Uint8Array(chunkBytes).fill(32));
      },
      // An upstream whose cancellation never settles must not stall the rejection.
      cancel: onCancel,
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  const session = (scoped: ReturnType<typeof playgroundPaymentsFetch>) => withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
    scoped("https://payments.dinkuskit.com/v1/checkout/session", { method: "POST", body: JSON.stringify({ attemptId: "att_big" }) }), bindings);

  it("rejects an oversized session body without a Content-Length promptly without finalizing the binding", async () => {
    const scoped = playgroundPaymentsFetch(env, { fetchImpl: (async () => streamed(40, 8 * 1024)) as never });
    const outcome = await Promise.race([
      session(scoped).then(() => "resolved", (error: Error) => error.message),
      new Promise((resolve) => setTimeout(() => resolve("stalled"), 1_000)),
    ]);
    expect(outcome).toBe("Payments response too large");
    expect(await bindings.get("att_big")).toMatchObject({ sessionId: "visitor-a", provisional: true });
  });

  it("hands Commerce a readable session body after recording the binding", async () => {
    const expiresAt = Math.floor(Date.now() / 1000) + 1800;
    const payload = JSON.stringify({ outcome: "open", attemptId: "att_ok", session: { sessionId: "cs_test_ok", expiresAt } });
    const scoped = playgroundPaymentsFetch(env, { fetchImpl: (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(payload)); controller.close(); },
    }), { status: 200, headers: { "content-type": "application/json" } })) as never });
    const response = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      scoped("https://payments.dinkuskit.com/v1/checkout/session", { method: "POST", body: JSON.stringify({ attemptId: "att_ok" }) }), bindings);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual(JSON.parse(payload));
    expect(await bindings.get("att_ok")).toMatchObject({ sessionId: "visitor-a", expiresAt: expiresAt * 1000 });
  });
});

describe("playground ULID session lifetime alignment", () => {
  const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const ulidAt = (ms: number, suffix = "0000000000000000"): string => {
    let value = ms;
    let time = "";
    for (let i = 0; i < 10; i += 1) {
      time = ULID_ALPHABET[value % 32] + time;
      value = Math.floor(value / 32);
    }
    return `${time}${suffix}`;
  };

  it("keeps a finalized binding valid through the 60-minute Playground TTL while enforcing visitor isolation and fail-closed expiry", async () => {
    const sessionStart = 1_800_000_000_000;
    const visitorA = ulidAt(sessionStart, "AAAAAAAAAAAAAAAA");
    const visitorB = ulidAt(sessionStart, "BBBBBBBBBBBBBBBB");
    let now = sessionStart + 2 * 60_000; // minute 2
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const stripeExpiresSec = Math.floor((now + 31 * 60_000) / 1000); // minute 33
    const upstream = vi.fn(async (_url: string, init: RequestInit) => Response.json({
      outcome: "open",
      attemptId: (JSON.parse(init.body as string) as { attemptId?: string }).attemptId,
      session: { sessionId: "cs_ulid_1", expiresAt: stripeExpiresSec },
    }));
    const scoped = playgroundPaymentsFetch(env, { fetchImpl: upstream as never });
    const call = (path: string, sessionId: string, attemptId = "att_ulid_1") =>
      withCheckoutVisitor("203.0.113.7", sessionId, () =>
        scoped(`https://payments.dinkuskit.com${path}`, {
          method: "POST",
          body: JSON.stringify({ attemptId }),
        }), bindings);

    expect((await call("/v1/checkout/session", visitorA)).status).toBe(200);
    const expectedSessionDeadline = sessionStart + PLAYGROUND_TTL_SECONDS * 1000;
    expect(await bindings.get("att_ulid_1")).toEqual({
      recordKind: "playground-checkout-binding",
      attemptId: "att_ulid_1",
      sessionId: visitorA,
      expiresAt: expectedSessionDeadline,
    });

    // Minute 35: past Stripe's 31-minute expiry, still inside the 60-minute Playground session.
    now = sessionStart + 35 * 60_000;
    expect(await playgroundAttemptBelongsToVisitor("att_ulid_1", visitorA, bindings)).toBe(true);
    expect(await playgroundAttemptBelongsToVisitor("att_ulid_1", visitorB, bindings)).toBe(false);
    expect((await call("/v1/checkout/lookup", visitorA)).status).toBe(200);
    const callsBeforeForeign = upstream.mock.calls.length;
    await expect(call("/v1/checkout/lookup", visitorB)).rejects.toThrow(/visitor mismatch/);
    expect(upstream).toHaveBeenCalledTimes(callsBeforeForeign);

    // Minute 61: past PLAYGROUND_TTL_SECONDS; binding expires fail-closed.
    now = sessionStart + 61 * 60_000;
    expect(await playgroundAttemptBelongsToVisitor("att_ulid_1", visitorA, bindings)).toBe(false);
    expect(await playgroundAttemptBelongsToVisitor("att_ulid_1", visitorB, bindings)).toBe(false);
    await expect(call("/v1/checkout/lookup", visitorA)).rejects.toThrow(/expired/);
  });

  it("preserves Stripe's expiry when a checkout starts late in the 60-minute session and ignores future-forged ULIDs", async () => {
    const sessionStart = 1_800_000_000_000;
    const lateVisitor = ulidAt(sessionStart, "CCCCCCCCCCCCCCCC");
    const now = sessionStart + 45 * 60_000; // minute 45
    vi.spyOn(Date, "now").mockReturnValue(now);
    const stripeExpiresSec = Math.floor((now + 31 * 60_000) / 1000); // minute 76
    const upstream = vi.fn(async (_url: string, init: RequestInit) => Response.json({
      outcome: "open",
      attemptId: (JSON.parse(init.body as string) as { attemptId?: string }).attemptId,
      session: { sessionId: "cs_late_ulid", expiresAt: stripeExpiresSec },
    }));
    const scoped = playgroundPaymentsFetch(env, { fetchImpl: upstream as never });

    await withCheckoutVisitor("203.0.113.7", lateVisitor, () =>
      scoped("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        body: JSON.stringify({ attemptId: "att_late_ulid" }),
      }), bindings);
    expect((await bindings.get("att_late_ulid"))?.expiresAt).toBe(stripeExpiresSec * 1000);

    // A forged far-future ULID cannot extend binding lifetime beyond Stripe's expiry.
    const forgedFuture = ulidAt(now + 10 * 60_000, "DDDDDDDDDDDDDDDD");
    await withCheckoutVisitor("203.0.113.7", forgedFuture, () =>
      scoped("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        body: JSON.stringify({ attemptId: "att_forged_ulid" }),
      }), bindings);
    expect((await bindings.get("att_forged_ulid"))?.expiresAt).toBe(stripeExpiresSec * 1000);
  });
});
