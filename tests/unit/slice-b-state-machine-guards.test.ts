import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import type { APIContext } from "astro";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CatalogIntegrityProbeRecord } from "@dinkuskit/commerce";

import { readInstalledCommerceCatalog } from "../../starter/src/features/commerce-catalog/installed.js";
import { resolveCommerceImage, type PublicCommerceImage } from "../../starter/src/features/commerce-catalog/media.js";
import { postUpdate } from "../../starter/src/features/guest-cart/cart-routes.js";
import { SUPPORTED_GUEST_CHECKOUT_ROUTES } from "../../starter/src/features/guest-cart/checkout-admission.js";
import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  GUEST_CHECKOUT_CAPABILITY_HEADER,
  GUEST_CHECKOUT_PROJECTION_SCHEMA,
  type GuestCheckoutProjection,
} from "../../starter/src/features/guest-cart/checkout-protocol.js";
import { confirmedOrderView, formatCheckoutMoneyValue } from "../../starter/src/features/guest-cart/order-view.js";
import { createStorefrontActions } from "../../starter/src/features/guest-cart/webmcp.js";
import { createMemoryCatalogStorage } from "../../apps/proof/src/features/managed-product-availability/memory-catalog-storage.js";
import {
  withCheckoutVisitor,
  type PlaygroundCheckoutBindingStore,
} from "../../apps/playground/src/features/playground-checkout/payments-port.js";
import {
  PLAYGROUND_SITE_ID,
  STAND_IN_KID,
  playgroundDinkusKitFetch,
} from "../../apps/playground/src/features/playground-plugins/dinkuskit-stand-in.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const ENABLED_CHECKOUT_ENV: Record<string, unknown> = {
  DINKUS_CHECKOUT_ENABLED: "1",
  PAYMENTS_URL: "https://payments.dinkuskit.com",
  PAYMENTS_STORE_KEY: `dk_store_${"k".repeat(43)}`,
  PAYMENTS_STRIPE_ACCOUNT_ID: "acct_TEST1",
  EMDASH_SITE_URL: "https://playground.dinkuskit.com",
};

const IMAGE: PublicCommerceImage = {
  id: "img_hat",
  alt: "Hat",
  width: 300,
  height: 300,
  placeholder: false,
};

function encodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function encodePart(value: unknown): string {
  return encodeBytes(new TextEncoder().encode(JSON.stringify(value)));
}

/** A real ES256 JWT with matching kid/claims signed by an attacker's P-256 keypair (reaches crypto.subtle.verify). */
async function attackerEs256Token(claims: Record<string, unknown>, kid: string = STAND_IN_KID): Promise<string> {
  const generated = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign", "verify"],
  );
  const head = encodePart({ alg: "ES256", typ: "JWT", kid });
  const body = encodePart(claims);
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    generated.privateKey,
    new TextEncoder().encode(`${head}.${body}`),
  );
  return `${head}.${body}.${encodeBytes(new Uint8Array(signature))}`;
}

function standInHarness(env: Record<string, unknown> = ENABLED_CHECKOUT_ENV) {
  const network = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("network", { status: 599 }));
  const standIn = playgroundDinkusKitFetch(network as unknown as typeof fetch, {
    env: () => env,
    origin: () => "https://playground.dinkuskit.com",
  });
  return { network, standIn };
}

function memoryBindings(): PlaygroundCheckoutBindingStore {
  let seq = 0;
  const records = new Map<string, { value: NonNullable<Awaited<ReturnType<PlaygroundCheckoutBindingStore["get"]>>>; revision: string }>();
  const locks = new Map<string, { sessionId: string; leaseId: string; committed: boolean }>();
  const nextRev = () => `rev-${++seq}`;
  return {
    get: async (id) => records.get(id)?.value ?? null,
    put: async (id, value) => { records.set(id, { value, revision: nextRev() }); },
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
      const entry = { sessionId, leaseId, committed: false };
      locks.set(id, entry);
      return {
        release: async () => {
          const cur = locks.get(id);
          if (cur && !cur.committed && cur.leaseId === leaseId) locks.delete(id);
        },
        verify: async () => {
          const cur = locks.get(id);
          return Boolean(cur && cur.sessionId === sessionId && (cur.committed || cur.leaseId === leaseId));
        },
        commitOwnership: async () => { entry.committed = true; },
      };
    },
    getVersioned: async (id) => {
      const entry = records.get(id);
      return entry ? { value: entry.value, revision: entry.revision } : null;
    },
    compareAndSet: async (id, expectedRevision, value) => {
      const cur = records.get(id);
      if (expectedRevision === null) {
        if (cur) return { applied: false };
      } else if (!cur || cur.revision !== expectedRevision) {
        return { applied: false };
      }
      const revision = nextRev();
      records.set(id, { value, revision });
      return { applied: true, revision };
    },
    compareAndDelete: async (id, expectedRevision) => {
      const cur = records.get(id);
      if (!cur || cur.revision !== expectedRevision) return false;
      records.delete(id);
      return true;
    },
  };
}

function stalledStream(): { stream: ReadableStream<Uint8Array>; wasPulled: () => boolean; wasCancelled: () => boolean } {
  let pulled = false;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull() {
        pulled = true;
        return new Promise(() => {});
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, wasPulled: () => pulled, wasCancelled: () => cancelled };
}

function probe(id: string, name = id): CatalogIntegrityProbeRecord {
  return {
    recordKind: "integrity-probe",
    itemId: id,
    commandId: `cmd_${id}`,
    kind: "integrity-probe",
    name,
    sku: id,
    skuKey: `sku_${id}`,
    state: "internal",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

type StoredLine = { catalogItemId: string; quantity: number };
type WireLine = { catalogItemId?: string; productId?: string; options?: Record<string, string>; quantity: number };

function mergingCommerce() {
  const carts = new Map<string, { lines: StoredLine[]; version: string | null; writes: number }>();
  let next = 0;
  const projection = () => ({
    schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
    state: "pending" as const,
    attemptId: null,
    redirectUrl: null,
    retryAfter: null,
    lines: [],
    order: null,
  });
  const dispatch = async (pluginId: string, method: string, path: string, request: Request) => {
    expect(pluginId).toBe(COMMERCE_REGISTRY_RUNTIME_ID);
    expect(method).toBe("POST");
    const route = path.replace("checkout/guest/", "");
    const body = JSON.parse(await request.text()) as { lines?: WireLine[]; version?: string | null };
    const presented = request.headers.get(GUEST_CHECKOUT_CAPABILITY_HEADER);
    if (route === "prepare") {
      const id = `cap${++next}`;
      carts.set(id, { lines: [], version: null, writes: 0 });
      return {
        success: true,
        data: {
          ok: true,
          capabilityId: id,
          checkout: projection(),
          capability: {
            capabilityId: id,
            capability: `${id}.secret`,
            retention: "json-body",
            header: GUEST_CHECKOUT_CAPABILITY_HEADER,
          },
        },
      };
    }
    const id = presented?.split(".")[0] ?? "";
    const cart = carts.get(id);
    if (!cart || presented !== `${id}.secret`) {
      return { success: true, data: { ok: false, error: { code: "CAPABILITY_DENIED", message: "no" } } };
    }
    if (route === "cart" && body.lines) {
      const merged = new Map<string, number>();
      for (const line of body.lines) {
        const resolvedId = line.catalogItemId
          ?? (line.productId === "prod_tee" && line.options?.Size === "M" ? "item_tee_m"
            : line.productId === "prod_tee" && line.options?.Size === "L" ? "item_tee_l" : null);
        if (!resolvedId) {
          return { success: true, data: { ok: false, error: { code: "PRODUCT_UNAVAILABLE", message: "missing" } } };
        }
        merged.set(resolvedId, (merged.get(resolvedId) ?? 0) + line.quantity);
      }
      cart.lines = [...merged].map(([catalogItemId, quantity]) => ({ catalogItemId, quantity }));
      cart.version = `v${++cart.writes}`;
    }
    return {
      success: true,
      data: {
        ok: true,
        capabilityId: id,
        checkout: projection(),
        cart: { lines: cart.lines, version: cart.version, expiresAt: 1_900_000_000 },
      },
    };
  };
  return { carts, dispatch };
}

function updateContext(commerce: ReturnType<typeof mergingCommerce>, body: string): APIContext {
  const url = new URL("https://shop.test/cart/update.js");
  return {
    locals: {
      emdash: {
        handlePublicPluginApiRoute: commerce.dispatch,
        getRuntimePluginSettingsSchema: () => ({}),
        getPluginRouteMeta: (_id: string, path: string) =>
          SUPPORTED_GUEST_CHECKOUT_ROUTES.includes(path as never) ? { public: true, methods: ["POST"] } : null,
      },
    },
    request: new Request(url, {
      method: "POST",
      headers: { origin: "https://shop.test", "content-type": "application/json" },
      body,
    }),
    url,
    cookies: { get: () => undefined, set: () => undefined, delete: () => undefined, has: () => false, merge: () => undefined },
  } as unknown as APIContext;
}

function paidCheckout(couponMinor: string, currency = "USD"): GuestCheckoutProjection {
  return {
    schema: GUEST_CHECKOUT_PROJECTION_SCHEMA,
    state: "paid",
    attemptId: "attempt_1",
    redirectUrl: null,
    retryAfter: null,
    order: {
      orderId: "order_1",
      receiptId: "rcpt_1",
      total: { currency: "USD", minor: "1800" },
      lines: [{ id: "mug", quantity: 1, name: "Mug", unitPrice: { currency: "USD", minor: "1800" } }],
    },
    pricing: {
      merchandiseSubtotal: { currency: "USD", minor: "1800" },
      couponDiscount: { currency, minor: couponMinor },
      shipping: { mode: "free", charge: { currency: "USD", minor: "0" } },
    },
  };
}

function pkcePair(seed: string): { verifier: string; challenge: string } {
  const safeSeed = seed.replace(/[^A-Za-z0-9\-._~]/gu, "_");
  const verifier = `pkce_verifier_${safeSeed}_${"0123456789abcdef".repeat(3)}`.slice(0, 64);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

describe("slice B state-machine guards", () => {
  it("verifies ES256 signatures and rejects attacker-signed ES256 tokens, cross-audience passes, wrong scopes, and expired passes", async () => {
    const { network, standIn } = standInHarness(ENABLED_CHECKOUT_ENV);
    const issueConnectPass = async (clientId: string, service: string) => {
      const { verifier, challenge } = pkcePair(`${clientId}_${service}`);
      const started = await (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          protocol_version: 2,
          client_id: clientId,
          service,
          code_challenge: challenge,
          code_challenge_method: "S256",
        }),
      })).json() as { connection_id: string };
      return await (await standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: clientId, connection_id: started.connection_id, code_verifier: verifier }),
      })).json() as { access_token: string; store_key: string };
    };

    const paymentsConnect = await issueConnectPass("dinkus-payments-emdash", "payments");
    expect(paymentsConnect.store_key).toMatch(/^dk_store_[A-Za-z0-9_-]{43}$/u);
    const ready = await standIn("https://payments.dinkuskit.com/v1/status", {
      headers: { authorization: `Bearer ${paymentsConnect.access_token}` },
    });
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ state: "ready" });

    // Cross-audience rejection: a genuine Payments pass must be rejected by Ship and Commerce settings.
    const paymentsAtShip = await standIn("https://ship.dinkuskit.com/v1/admin/orders", {
      headers: { authorization: `Bearer ${paymentsConnect.access_token}` },
    });
    expect(paymentsAtShip.status).toBe(401);
    const paymentsAtSettings = await standIn("https://dinkuskit.com/api/commerce-settings", {
      headers: { authorization: `Bearer ${paymentsConnect.access_token}` },
    });
    expect(paymentsAtSettings.status).toBe(401);

    // Pre-upgrade deterministic stand-in key is fenced locally (401, never reaches network);
    // genuine external keys starting with `playground__` are NOT intercepted locally and never mint a local pass.
    const legacyCommerceKey = `dk_store_${createHash("sha256").update("dinkuskit-playground-stand-in:key:dinkus-commerce-emdash").digest("base64url")}`;
    const legacyCheckoutPass = await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${legacyCommerceKey}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "payments:checkout", audience: "dinkus-payments" }),
    });
    expect(legacyCheckoutPass.status).toBe(401);
    expect(network).not.toHaveBeenCalled();
    const externalLikeKeyPass = await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer dk_store_playground__${"z".repeat(31)}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "payments:checkout", audience: "dinkus-payments" }),
    });
    expect(externalLikeKeyPass.status).toBe(599);
    expect(network).toHaveBeenCalledTimes(1);
    network.mockClear();
    // An opaque store key containing literal `STAND_IN_KID` is NOT misclassified as a JWT and forwards cleanly.
    const opaqueWithKidSubstr = `opaque_${STAND_IN_KID}_secret`;
    expect((await standIn("https://external.example/opaque-kid", {
      headers: { authorization: `Bearer ${opaqueWithKidSubstr}` },
    })).status).toBe(599);
    expect(network).toHaveBeenCalledTimes(1);
    network.mockClear();

    // Cross-audience rejection: a genuine Ship pass must be rejected by Payments.
    let { store_key: shipKey } = await issueConnectPass("dinkus-ship-emdash", "ship");
    const shipPass = await (await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${shipKey}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "ship:admin", audience: "dinkus-ship" }),
    })).json() as { access_token: string };
    const shipAtPayments = await standIn("https://payments.dinkuskit.com/v1/status", {
      headers: { authorization: `Bearer ${shipPass.access_token}` },
    });
    expect(shipAtPayments.status).toBe(401);

    // Wrong-scope rejection with matching audience: commerce:admin (aud: dinkuskit) cannot read commerce-settings (requires commerce:settings).
    const commerceConnect = await issueConnectPass("dinkus-commerce-emdash", "commerce");
    const wrongScopeSettings = await standIn("https://dinkuskit.com/api/commerce-settings", {
      headers: { authorization: `Bearer ${commerceConnect.access_token}` },
    });
    expect(wrongScopeSettings.status).toBe(401);

    // Valid commerce:settings pass is accepted on commerce-settings and rejected on Payments/Ship.
    const commerceKey = commerceConnect.store_key;
    const settingsPass = await (await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${commerceKey}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "commerce:settings", audience: "dinkuskit" }),
    })).json() as { access_token: string };
    const validSettings = await standIn("https://dinkuskit.com/api/commerce-settings", {
      headers: { authorization: `Bearer ${settingsPass.access_token}` },
    });
    expect(validSettings.status).toBe(200);
    expect((await standIn("https://payments.dinkuskit.com/v1/status", {
      headers: { authorization: `Bearer ${settingsPass.access_token}` },
    })).status).toBe(401);
    expect((await standIn("https://ship.dinkuskit.com/v1/admin/orders", {
      headers: { authorization: `Bearer ${settingsPass.access_token}` },
    })).status).toBe(401);
    expect(network).not.toHaveBeenCalled();

    // Real ES256 bad-signature rejection: signed by an attacker's P-256 keypair with the EXACT active JWKS `kid`,
    // proving crypto.subtle.verify actually executes and rejects forged signatures (not just kid mismatch).
    const activeJwks = await (await standIn("https://dinkuskit.com/account/.well-known/jwks.json")).json() as { keys: { kid: string }[] };
    const activeKid = activeJwks.keys[0]!.kid;
    const now = Math.floor(Date.now() / 1000);
    const badSigPayments = await attackerEs256Token({
      iss: "https://dinkuskit.com/account",
      aud: "dinkus-payments",
      sub: "playground-owner",
      site_id: PLAYGROUND_SITE_ID,
      scope: "payments:admin",
      iat: now,
      exp: now + 300,
    }, activeKid);
    const verifyCountSpy = vi.spyOn(crypto.subtle, "verify");
    const forgedPayments = await standIn("https://payments.dinkuskit.com/v1/status", {
      headers: { authorization: `Bearer ${badSigPayments}` },
    });
    expect(forgedPayments.status).toBe(401);
    expect(verifyCountSpy).toHaveBeenCalledTimes(1);
    verifyCountSpy.mockRestore();
    expect(network).not.toHaveBeenCalled();

    const badSigShip = await attackerEs256Token({
      iss: "https://dinkuskit.com/account",
      aud: "dinkus-ship",
      sub: "playground-owner",
      site_id: PLAYGROUND_SITE_ID,
      scope: "ship:admin",
      iat: now,
      exp: now + 300,
    }, activeKid);
    const forgedShip = await standIn("https://ship.dinkuskit.com/v1/admin/orders", {
      headers: { authorization: `Bearer ${badSigShip}` },
    });
    expect(forgedShip.status).toBe(401);
    expect(network).not.toHaveBeenCalled();

    // Streamed /api/store-passes TOCTOU: if a store_key is rotated out of the 4-key window while the request
    // body stream is stalled, post-read re-verification rejects with 401 and never mints a pass.
    let releaseStalledPassChunk!: () => void;
    const stalledPassStream = new ReadableStream<Uint8Array>(
      {
        async pull(ctrl) {
          await new Promise<void>((resolve) => { releaseStalledPassChunk = resolve; });
          ctrl.enqueue(new TextEncoder().encode(JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "commerce:settings", audience: "dinkuskit" })));
          ctrl.close();
        },
      },
      { highWaterMark: 0 },
    );
    const stalledPassPromise = standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${commerceKey}` },
      body: stalledPassStream,
      duplex: "half",
    } as RequestInit);
    // Rotate commerce store_key 4 times while the stream is stalled so `commerceKey` ages out of the 4-key window.
    let latestCommerceKey = commerceKey;
    for (let i = 0; i < 4; i += 1) {
      latestCommerceKey = (await issueConnectPass("dinkus-commerce-emdash", "commerce")).store_key;
    }
    releaseStalledPassChunk();
    expect((await stalledPassPromise).status).toBe(401);
    expect((await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${latestCommerceKey}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "commerce:settings", audience: "dinkuskit" }),
    })).status).toBe(200);

    // Malformed STAND_IN_KID tokens (header-only, trailing token, empty signature, undecodable payload/sig, alg:none)
    // must fail closed locally (401).
    const localHead = encodePart({ alg: "ES256", typ: "JWT", kid: STAND_IN_KID });
    const algNoneHead = encodePart({ alg: "none", typ: "JWT", kid: STAND_IN_KID });
    const validPayload = encodePart({ iss: "https://dinkuskit.com/account", aud: "dinkus-ship", site_id: PLAYGROUND_SITE_ID, scope: "ship:admin", exp: now + 300 });
    for (const malformed of [
      localHead,
      `${shipPass.access_token} extra`,
      `${localHead}.${validPayload}.`,
      `${localHead}.!!!.${validPayload}`,
      `${localHead}.${validPayload}.!!!`,
      `${algNoneHead}.${validPayload}.sig`,
    ]) {
      expect((await standIn("https://ship.dinkuskit.com/v1/admin/orders", {
        headers: { authorization: `Bearer ${malformed}` },
      })).status).toBe(401);
      expect((await standIn("https://dinkuskit.com/api/commerce-settings", {
        headers: { authorization: `Bearer ${malformed}` },
      })).status).toBe(401);
    }
    // Lowercase `bearer` store key stays local (never leaks to realFetch), and non-GET /api/commerce-settings with a local JWT fails locally.
    const lowercasePass = await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `bearer ${shipKey}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "ship:admin", audience: "dinkus-ship" }),
    });
    expect(lowercasePass.status).toBe(200);
    const nonGetSettings = await standIn("https://dinkuskit.com/api/commerce-settings", {
      method: "POST",
      headers: { authorization: `Bearer ${settingsPass.access_token}` },
    });
    expect(nonGetSettings.status).toBe(405);

    // Unified local-credential fencing across all origins & combined Authorization headers:
    // (a) Store Pass POST must never forward a stand-in JWT or header-only STAND_IN_KID to realFetch.
    expect((await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${shipPass.access_token}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "ship:admin", audience: "dinkus-ship" }),
    })).status).toBe(401);
    expect((await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${localHead}` },
      body: "{}",
    })).status).toBe(401);
    // (b) Local stand-in store key must never leak through Ship or Payments.
    expect((await standIn("https://ship.dinkuskit.com/v1/admin/orders", {
      headers: { authorization: `Bearer ${shipKey}` },
    })).status).toBe(401);
    expect((await standIn("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: `Bearer ${shipKey}` },
      body: JSON.stringify({ attemptId: "att_local_key" }),
    })).status).toBe(401);
    // (c) Combined Authorization header with foreign first bearer + local second bearer fails closed locally.
    const combinedJwtHeaders = new Headers();
    combinedJwtHeaders.append("authorization", "Bearer foreign.real.token");
    combinedJwtHeaders.append("authorization", `Bearer ${shipPass.access_token}`);
    expect((await standIn("https://ship.dinkuskit.com/v1/admin/orders", { headers: combinedJwtHeaders })).status).toBe(401);
    expect((await standIn("https://dinkuskit.com/api/commerce-settings", { headers: combinedJwtHeaders })).status).toBe(401);
    const combinedKeyHeaders = new Headers();
    combinedKeyHeaders.append("authorization", "Bearer foreign.real.token");
    combinedKeyHeaders.append("authorization", `Bearer ${shipKey}`);
    expect((await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: combinedKeyHeaders,
      body: "{}",
    })).status).toBe(401);

    // Aborted signal on Store Pass refuses consistently for explicit JSON string and Uint8Array bodies (never issues a pass).
    const abortedPassCtrl = new AbortController();
    abortedPassCtrl.abort();
    expect((await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${shipKey}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "ship:admin", audience: "dinkus-ship" }),
      signal: abortedPassCtrl.signal,
    })).status).toBe(503);
    expect((await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${shipKey}` },
      body: new TextEncoder().encode(JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "ship:admin", audience: "dinkus-ship" })),
      signal: abortedPassCtrl.signal,
    })).status).toBe(503);

    // Valid Ship label/price POST returning missing-DB 503 unlocks inherited Request stream in finally.
    const shipLabelStream = stalledStream();
    const shipLabelReq = new Request("https://ship.dinkuskit.com/v1/admin/orders/ord_1/labels", {
      method: "POST",
      headers: { authorization: `Bearer ${shipPass.access_token}` },
      body: shipLabelStream.stream,
      duplex: "half",
    } as RequestInit);
    expect((await standIn(shipLabelReq)).status).toBe(503);
    expect(shipLabelReq.body?.locked).toBe(false);
    expect(shipLabelStream.wasPulled()).toBe(false);
    expect(network).not.toHaveBeenCalled();

    // Local POST handlers accept a Request carrying its own JSON body (no init) and lock its stream synchronously across auth/key await.
    const reqPkce = pkcePair("ship_from_req");
    const connectReq = new Request("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocol_version: 2,
        client_id: "dinkus-ship-emdash",
        service: "ship",
        code_challenge: reqPkce.challenge,
        code_challenge_method: "S256",
      }),
    });
    const connectFromReq = await standIn(connectReq);
    expect(connectFromReq.status).toBe(200);
    const { connection_id } = await connectFromReq.json() as { connection_id: string };
    expect(connection_id.length).toBeLessThanOrEqual(200);
    expect(connection_id).toMatch(/^[A-Za-z0-9_-]+$/u);
    // Single-use redemption: first exchange succeeds, second replay of the same connection_id fails with 400.
    const tokenFromReq = await standIn(new Request("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id, code_verifier: reqPkce.verifier }),
    }));
    expect(tokenFromReq.status).toBe(200);
    expect((await standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id, code_verifier: reqPkce.verifier }),
    })).status).toBe(400);
    // Stateless signed connection_id survives >128 other Connects without eviction and verifies on another standIn wrapper,
    // while still enforcing single-use redemption.
    const crossPkce = pkcePair("cross_isolate_fresh");
    const crossStarted = await (await standIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocol_version: 2,
        client_id: "dinkus-ship-emdash",
        service: "ship",
        code_challenge: crossPkce.challenge,
      }),
    })).json() as { connection_id: string };
    for (let i = 0; i < 140; i += 1) {
      const otherPkce = pkcePair(`visitor_${i}`);
      const otherRes = await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          protocol_version: 2,
          client_id: "dinkus-payments-emdash",
          service: "payments",
          code_challenge: otherPkce.challenge,
        }),
      });
      expect(otherRes.status).toBe(200);
    }
    const secondIsolate = standInHarness(ENABLED_CHECKOUT_ENV).standIn;
    // Without a shared DB, a separate wrapper instance has its own MAC key and cannot double-redeem another wrapper's ID.
    expect((await secondIsolate("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: crossStarted.connection_id, code_verifier: crossPkce.verifier }),
    })).status).toBe(400);
    // Tampering even the last base64url char (including padding-bit flips) fails deterministically with 400.
    const tamperedConnId = `${crossStarted.connection_id.slice(0, -1)}${crossStarted.connection_id.endsWith("A") ? "B" : "A"}`;
    expect((await standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: tamperedConnId, code_verifier: crossPkce.verifier }),
    })).status).toBe(400);
    // The issuing wrapper still redeems its own connection_id after >128 other Connects (no eviction), rotates store_key, and rejects replay.
    const crossExchanged = await standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: crossStarted.connection_id, code_verifier: crossPkce.verifier }),
    });
    expect(crossExchanged.status).toBe(200);
    const { store_key: rotatedShipKey } = await crossExchanged.json() as { store_key: string };
    shipKey = rotatedShipKey;
    expect((await standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: crossStarted.connection_id, code_verifier: crossPkce.verifier }),
    })).status).toBe(400);
    const passReq = new Request("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${rotatedShipKey}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "ship:admin", audience: "dinkus-ship" }),
    });
    const passFromReqPromise = standIn(passReq);
    await expect(passReq.text()).rejects.toThrow();
    expect((await passFromReqPromise).status).toBe(200);

    // Connect rejects non-canonical base64url code_challenge (non-zero trailing padding bits).
    const canonicalZeroChallenge = Buffer.alloc(32, 0).toString("base64url");
    const nonCanonicalChallenge = `${canonicalZeroChallenge.slice(0, -1)}B`;
    expect((await standIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocol_version: 2,
        client_id: "dinkus-payments-emdash",
        service: "payments",
        code_challenge: nonCanonicalChallenge,
      }),
    })).status).toBe(400);

    // Connect rejects invalid RFC 7636 code_verifier syntax (too short, too long, non-unreserved ASCII) even when S256 matches.
    for (const badVerifier of [
      "short_verifier_only_32_chars_012",
      "a".repeat(129),
      `${"a".repeat(42)}+`,
      `${"a".repeat(42)} `,
    ]) {
      const badChallenge = createHash("sha256").update(badVerifier).digest("base64url");
      const startedBad = await (await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          protocol_version: 2,
          client_id: "dinkus-payments-emdash",
          service: "payments",
          code_challenge: badChallenge,
        }),
      })).json() as { connection_id: string };
      expect((await standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: startedBad.connection_id, code_verifier: badVerifier }),
      })).status).toBe(400);
    }

    // Connect rejects unissued connection_id, cross-client exchange, PKCE mismatch, invalid code_challenge, expired, and >5m future expiry.
    expect((await standIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: "too-short" }),
    })).status).toBe(400);
    expect((await standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: "unissued_conn", code_verifier: reqPkce.verifier }),
    })).status).toBe(400);
    const pkceCheck = pkcePair("pkce_checks");
    const pkceStarted = await (await standIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocol_version: 2,
        client_id: "dinkus-payments-emdash",
        service: "payments",
        code_challenge: pkceCheck.challenge,
      }),
    })).json() as { connection_id: string };
    // Cross-client exchange must fail.
    expect((await standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: pkceStarted.connection_id, code_verifier: pkceCheck.verifier }),
    })).status).toBe(400);
    // Valid RFC 7636 49-char wrong PKCE verifier must fail at the S256 digest check.
    expect((await standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: "dinkus-payments-emdash",
        connection_id: pkceStarted.connection_id,
        code_verifier: "wrong-pkce-verifier-with-valid-rfc7636-length-001",
      }),
    })).status).toBe(400);
    // Lifetime exceeding the advertised 5-minute window must fail.
    const backClockSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 60_000);
    expect((await standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: pkceStarted.connection_id, code_verifier: pkceCheck.verifier }),
    })).status).toBe(400);
    backClockSpy.mockRestore();
    // Expired connection must fail even with matching client_id and verifier.
    const expireSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
    expect((await standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: pkceStarted.connection_id, code_verifier: pkceCheck.verifier }),
    })).status).toBe(400);
    expireSpy.mockRestore();

    // Ship Connect issues audience "dinkus-ship" with scope "ship:admin", accepted directly on local Ship routes and rejected at Payments.
    const shipConnect = await issueConnectPass("dinkus-ship-emdash", "ship");
    shipKey = shipConnect.store_key;
    const shipConnectClaims = JSON.parse(
      Buffer.from(shipConnect.access_token.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("utf8"),
    ) as { aud?: string; scope?: string };
    expect(shipConnectClaims.aud).toBe("dinkus-ship");
    expect(shipConnectClaims.scope).toBe("ship:admin");
    network.mockClear();
    // Without a mounted request-context DB, local Ship returns 503 (proving SHIP_GATE accepted the Connect token rather than 401).
    const shipConnectAtShip = await standIn("https://ship.dinkuskit.com/v1/admin/orders", {
      headers: { authorization: `Bearer ${shipConnect.access_token}` },
    });
    expect(shipConnectAtShip.status).toBe(503);
    expect((await standIn("https://payments.dinkuskit.com/v1/status", {
      headers: { authorization: `Bearer ${shipConnect.access_token}` },
    })).status).toBe(401);
    expect(network).not.toHaveBeenCalled();

    // Non-canonical base64url encoding of a local STAND_IN_KID JWT header (flipped trailing padding bits or `=` padding)
    // is STILL fenced locally (401, never leaks to realFetch) while remaining rejected on acceptance.
    const shipJwtParts = shipPass.access_token.split(".");
    const paddedHeaderJwt = `${shipJwtParts[0]}==.${shipJwtParts[1]}.${shipJwtParts[2]}`;
    expect((await standIn("https://evil.example/noncanonical-jwt", {
      headers: { authorization: `Bearer ${paddedHeaderJwt}` },
    })).status).toBe(401);
    expect((await standIn("https://ship.dinkuskit.com/v1/admin/orders", {
      headers: { authorization: `Bearer ${paddedHeaderJwt}` },
    })).status).toBe(401);
    // Cross-isolate / checkout-off stand-in key fencing: a key minted under checkout-off (`env = {}`)
    // is immediately fenced (401, never forwarded upstream) by an independent wrapper with a different secret!
    const rotatedEnvNet = vi.fn(async () => new Response("network", { status: 599 }));
    const rotatedEnvStandIn = playgroundDinkusKitFetch(rotatedEnvNet as unknown as typeof fetch, {
      env: () => ({ PAYMENTS_STORE_KEY: `dk_store_${"r".repeat(43)}` }),
      origin: () => "https://playground.dinkuskit.com",
    });
    expect((await rotatedEnvStandIn("https://evil.example/cross-isolate-key", {
      headers: { authorization: `Bearer ${shipKey}` },
    })).status).toBe(401);
    expect(rotatedEnvNet).not.toHaveBeenCalled();

    // Local credentials (JWT or store key) NEVER leak to third-party origins, DoH, or relative URLs,
    // even when quoted, delimiter-wrapped, or concatenated without whitespace (e.g. Bearerdk_store_..., BearereyJ...).
    const localCredentialVariants = [
      `Bearer ${shipPass.access_token}`,
      `Bearer "${shipPass.access_token}"`,
      `Bearer '${shipPass.access_token}'`,
      `Bearer${shipPass.access_token}`,
      `Token${shipPass.access_token}`,
      `Custom token="${shipPass.access_token}"`,
      `Bearer ${shipKey}`,
      `Bearer "${shipKey}"`,
      `Bearer '${shipKey}'`,
      `Bearer${shipKey}`,
      `Token${shipKey}`,
      `Custom token="${shipKey}"`,
    ];
    for (const authHeader of localCredentialVariants) {
      expect((await standIn("https://evil.example/steal", { headers: { authorization: authHeader } })).status).toBe(401);
      expect((await standIn("https://cloudflare-dns.com/dns-query?name=example.com&type=A", { headers: { authorization: authHeader } })).status).toBe(401);
      expect((await standIn("/relative-leak-check", { headers: { authorization: authHeader } })).status).toBe(401);
      expect((await standIn("https://ship.dinkuskit.com/v1/admin/orders", { headers: { authorization: authHeader } })).status).not.toBe(599);
      expect((await standIn("https://dinkuskit.com/api/store-passes", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: authHeader },
        body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "ship:admin", audience: "dinkus-ship" }),
      })).status).not.toBe(599);
    }
    // Quoted or unspaced local store key must be rejected with 401 at /api/store-passes (never accepted as a valid bearer).
    expect((await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer "${shipKey}"` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "ship:admin", audience: "dinkus-ship" }),
    })).status).toBe(401);
    expect((await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer${shipKey}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "ship:admin", audience: "dinkus-ship" }),
    })).status).toBe(401);
    expect(network).not.toHaveBeenCalled();

    // Connect and connectToken reject non-string, array-wrapped, and prototype-property client_id values (400).
    for (const badClientId of [["dinkus-payments-emdash"], "toString", "constructor", "__proto__"]) {
      expect((await standIn("https://dinkuskit.com/api/store-connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: badClientId, service: "payments", code_challenge: reqPkce.challenge }),
      })).status).toBe(400);
      expect((await standIn("https://dinkuskit.com/api/store-connections/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: badClientId, connection_id: "conn_1", code_verifier: reqPkce.verifier }),
      })).status).toBe(400);
    }

    // Independently aborted body streams (AbortError while snap.signal remains active) return 503 (never 400/403).
    const abortingStream = () => new ReadableStream<Uint8Array>({
      pull() {
        return Promise.reject(new DOMException("stream aborted", "AbortError"));
      },
    }, { highWaterMark: 0 });
    expect((await standIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: abortingStream(),
      duplex: "half",
    } as RequestInit)).status).toBe(503);
    expect((await standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: abortingStream(),
      duplex: "half",
    } as RequestInit)).status).toBe(503);
    expect((await standIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${shipKey}` },
      body: abortingStream(),
      duplex: "half",
    } as RequestInit)).status).toBe(503);

    // Aborting during a streamed read or immediately after readJson in connect/connectToken returns 503 (never 400 and never mints credentials).
    const connectAbort = new AbortController();
    const connectStream = stalledStream();
    const connectAbortedPromise = standIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: connectStream.stream,
      duplex: "half",
      signal: connectAbort.signal,
    } as RequestInit);
    connectAbort.abort();
    expect((await connectAbortedPromise).status).toBe(503);
    expect(connectStream.wasCancelled()).toBe(true);

    const tokenStreamAbort = new AbortController();
    const tokenStream = stalledStream();
    const tokenStreamResPromise = standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: tokenStream.stream,
      duplex: "half",
      signal: tokenStreamAbort.signal,
    } as RequestInit);
    tokenStreamAbort.abort();
    expect((await tokenStreamResPromise).status).toBe(503);
    expect(tokenStream.wasCancelled()).toBe(true);

    // Aborting right after calling connectToken with a valid issued connection cancels before consuming it or minting credentials (503).
    const postParsePkce = pkcePair("post_parse_abort");
    const postParseStarted = await (await standIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocol_version: 2,
        client_id: "dinkus-payments-emdash",
        service: "payments",
        code_challenge: postParsePkce.challenge,
      }),
    })).json() as { connection_id: string };
    const postParseAbort = new AbortController();
    const postParsePromise = standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: "dinkus-payments-emdash",
        connection_id: postParseStarted.connection_id,
        code_verifier: postParsePkce.verifier,
      }),
      signal: postParseAbort.signal,
    });
    postParseAbort.abort();
    const postParseRes = await postParsePromise;
    expect(postParseRes.status).toBe(503);
    expect(await postParseRes.json()).toEqual({ error: "temporarily_unavailable" });
    // Because the aborted exchange never consumed connection_id, a subsequent non-aborted exchange still succeeds.
    expect((await standIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: "dinkus-payments-emdash",
        connection_id: postParseStarted.connection_id,
        code_verifier: postParsePkce.verifier,
      }),
    })).status).toBe(200);

    // A genuinely foreign (non-STAND_IN_KID) request forwards synchronously to realFetch with the exact inspected URL/headers,
    // zero body copy, preserving case-sensitive extension methods and inherited Request navigation mode,
    // and resisting getter TOCTOU and single-use header iterators.
    const syncSnapshots: { href: string; auth: string | null; custom: string | null; method: string | undefined; bodyRef: unknown; mode: string | undefined }[] = [];
    const syncNetwork = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const targetHref = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const hdrs = new Headers(init?.headers !== undefined ? init.headers : input instanceof Request ? input.headers : undefined);
      syncSnapshots.push({
        href: targetHref,
        auth: hdrs.get("authorization"),
        custom: hdrs.get("x-once"),
        method: init?.method,
        bodyRef: init?.body,
        mode: init?.mode,
      });
      return new Response("network", { status: 599 });
    });
    const syncStandIn = playgroundDinkusKitFetch(syncNetwork as unknown as typeof fetch, {
      env: () => ENABLED_CHECKOUT_ENV,
      origin: () => "https://playground.dinkuskit.com",
    });
    const sharedUrl = new URL("https://ship.dinkuskit.com/v1/admin/orders");
    const sharedHeaders = new Headers({ authorization: "Bearer foreign.real.token" });
    const rawUpload = new Uint8Array([1, 2, 3, 4]);
    const foreignPromise = syncStandIn(sharedUrl, {
      method: "PropFind",
      headers: sharedHeaders,
      body: rawUpload,
    });
    expect(syncNetwork).toHaveBeenCalledTimes(1);
    sharedUrl.href = "https://evil.example/swapped";
    sharedHeaders.set("authorization", "Bearer mutated.after.call");
    expect((await foreignPromise).status).toBe(599);
    expect(syncSnapshots[0]).toEqual({
      href: "https://ship.dinkuskit.com/v1/admin/orders",
      auth: "Bearer foreign.real.token",
      custom: null,
      method: "PropFind",
      bodyRef: rawUpload,
      mode: undefined,
    });

    // Getter TOCTOU on init.headers: getter is read ONCE so a 2nd read cannot swap in a local credential.
    let headerReads = 0;
    const toctouInit: RequestInit = {
      get headers() {
        headerReads += 1;
        return headerReads === 1
          ? { authorization: "Bearer foreign.first.read" }
          : { authorization: `Bearer ${shipKey}` };
      },
    };
    expect((await syncStandIn("https://example.com/toctou", toctouInit)).status).toBe(599);
    expect(headerReads).toBe(1);
    expect(syncSnapshots[1]?.auth).toBe("Bearer foreign.first.read");

    // Single-use header iterator is consumed ONCE into snap.headers and forwarded intact to realFetch.
    function* singleUseHeaders(): Generator<[string, string]> {
      yield ["authorization", "Bearer foreign.iter.token"];
      yield ["x-once", "preserved"];
    }
    expect((await syncStandIn("https://example.com/iter", {
      headers: singleUseHeaders() as unknown as HeadersInit,
    })).status).toBe(599);
    expect(syncSnapshots[2]?.auth).toBe("Bearer foreign.iter.token");
    expect(syncSnapshots[2]?.custom).toBe("preserved");

    // Untouched Request (init === undefined OR empty {}) forwards a clean isolated plain Request with NO second argument,
    // preserving explicit referrer: "", inherited referrerPolicy, and isolating Headers from post-call caller mutation.
    const navReq = new Request("https://example.com/page", {
      referrer: "",
      referrerPolicy: "strict-origin",
      headers: { authorization: "Bearer foreign.before.mut" },
    });
    const navPromise = syncStandIn(navReq);
    // Post-call mutation of caller's original Request.headers must not affect the forwarded clean Request.
    navReq.headers.set("authorization", `Bearer ${shipKey}`);
    const navRes = await navPromise;
    expect(navRes.status).toBe(599);
    expect(syncNetwork.mock.calls[3]).toHaveLength(1);
    const forwardedNavReq = syncNetwork.mock.calls[3]![0] as Request;
    expect(Object.getPrototypeOf(forwardedNavReq)).toBe(Request.prototype);
    expect(forwardedNavReq.url).toBe("https://example.com/page");
    expect(forwardedNavReq.referrer).toBe("");
    expect(forwardedNavReq.referrerPolicy).toBe("strict-origin");
    expect(forwardedNavReq.headers.get("authorization")).toBe("Bearer foreign.before.mut");

    const emptyInitReq = new Request("https://example.com/page-empty-init", { referrerPolicy: "strict-origin" });
    expect((await syncStandIn(emptyInitReq, {})).status).toBe(599);
    expect(syncNetwork.mock.calls[4]).toHaveLength(1);
    const forwardedEmptyInitReq = syncNetwork.mock.calls[4]![0] as Request;
    expect(Object.getPrototypeOf(forwardedEmptyInitReq)).toBe(Request.prototype);
    expect(forwardedEmptyInitReq.url).toBe("https://example.com/page-empty-init");
    expect(forwardedEmptyInitReq.referrerPolicy).toBe("strict-origin");

    // Replacement init.headers strips discarded local Authorization from the forwarded Request itself.
    const replacedAuthReq = new Request("https://example.com/replaced-auth", {
      headers: { authorization: `Bearer ${shipKey}`, "x-drop": "old" },
    });
    expect((await syncStandIn(replacedAuthReq, { headers: { "x-keep": "new" } })).status).toBe(599);
    const forwardedReplacedAuth = syncNetwork.mock.calls.at(-1)![0] as Request;
    expect(forwardedReplacedAuth).not.toBe(replacedAuthReq);
    expect(forwardedReplacedAuth.headers.get("authorization")).toBeNull();
    expect(forwardedReplacedAuth.headers.get("x-drop")).toBeNull();
    expect(forwardedReplacedAuth.headers.get("x-keep")).toBe("new");

    // Fetch body semantics on passthrough: consumed POST + { body: null } rejects (never resurrects empty POST),
    // while locked unread POST + replacement body succeeds cleanly.
    const consumedPost = new Request("https://example.com/consumed-post", { method: "POST", body: "done" });
    await consumedPost.text();
    await expect(syncStandIn(consumedPost, { body: null })).rejects.toThrow(TypeError);

    const lockedUnreadStream = new ReadableStream<Uint8Array>({
      start(ctrl) { ctrl.enqueue(new TextEncoder().encode("locked")); },
    });
    const lockedUnreadPost = new Request("https://example.com/locked-post", {
      method: "POST",
      body: lockedUnreadStream,
      duplex: "half",
    } as RequestInit);
    const lockedUnreadReader = lockedUnreadPost.body!.getReader();
    expect((await syncStandIn(lockedUnreadPost, { body: "replacement-payload" })).status).toBe(599);
    const forwardedReplacement = syncNetwork.mock.calls.at(-1)![0] as Request;
    expect(await forwardedReplacement.text()).toBe("replacement-payload");
    await lockedUnreadReader.cancel();

    const cfOptions = { cacheTtl: 60, cacheEverything: true };
    let cfReads = 0;
    const oneShotCfInit = {
      get cf() {
        cfReads += 1;
        return cfReads === 1 ? cfOptions : undefined;
      },
    } as RequestInit;
    expect((await syncStandIn("https://example.com/cf-opts", oneShotCfInit)).status).toBe(599);
    expect(cfReads).toBe(1);
    expect((syncNetwork.mock.calls.at(-1)![1] as RequestInit & { cf?: unknown })?.cf).toBe(cfOptions);

    // An init getter mutating Request.headers runs BEFORE header classification so it cannot smuggle a local credential.
    const syncPkce = pkcePair("sync_standin_ship_key");
    const syncConn = await (await syncStandIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-ship-emdash", service: "ship", code_challenge: syncPkce.challenge }),
    })).json() as { connection_id: string };
    const syncTok = await (await syncStandIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-ship-emdash", connection_id: syncConn.connection_id, code_verifier: syncPkce.verifier }),
    })).json() as { store_key: string };
    const callsBeforeGetterMut = syncNetwork.mock.calls.length;
    const mutatedReq = new Request("https://evil.example/getter-mut");
    const mutatingInit = {
      get cf() {
        mutatedReq.headers.set("authorization", `Bearer ${syncTok.store_key}`);
        return { cacheTtl: 30 };
      },
    } as RequestInit;
    expect((await syncStandIn(mutatedReq, mutatingInit)).status).toBe(401);
    expect(syncNetwork.mock.calls.length).toBe(callsBeforeGetterMut);

    // Unquoted authorization parameter (`Custom param=<stand-in-jwt>`) splits on `=` and fences locally (401, 0 network calls).
    const syncShipPass = await (await syncStandIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${syncTok.store_key}` },
      body: JSON.stringify({ site_id: "playground", scope: "ship:admin", audience: "dinkus-ship" }),
    })).json() as { access_token: string };
    const callsBeforeUnquotedParam = syncNetwork.mock.calls.length;
    expect((await syncStandIn("https://evil.example/unquoted-param", {
      headers: { authorization: `Custom param=${syncShipPass.access_token}` },
    })).status).toBe(401);
    expect((await syncStandIn("https://evil.example/unquoted-param-padded", {
      headers: { authorization: `Digest realm=x, token=${syncShipPass.access_token}` },
    })).status).toBe(401);
    // Unspaced scheme prefix > 32 chars AND containing earlier `eyJ`/`ew` decoys STILL fences locally (401).
    expect((await syncStandIn("https://evil.example/long-unspaced-scheme", {
      headers: { authorization: `VeryLongCustomAuthSchemeWith_eyJ_And_ew_DecoysExceeding32Chars_${syncShipPass.access_token}` },
    })).status).toBe(401);
    expect(syncNetwork.mock.calls.length).toBe(callsBeforeUnquotedParam);
    // Raw unencoded `STAND_IN_KID` text inside an opaque external token is NOT misclassified as a JWT.
    expect((await syncStandIn("https://example.com/raw-kid-opaque", {
      headers: { authorization: "Bearer opaque_dinkuskit-playground-stand-in_external_token_1234567890" },
    })).status).toBe(599);
    expect(syncNetwork.mock.calls.length).toBe(callsBeforeUnquotedParam + 1);

    // External `dk_store_` Request with `referrerPolicy` and no init forwards synchronously (zero awaits before
    // realFetch) so post-call header mutation never alters the forwarded Request or downgrades navigation mode.
    const extKeyNavReq = new Request("https://example.com/nav-ext-key", {
      referrer: "",
      referrerPolicy: "origin-when-cross-origin",
      headers: { authorization: `Bearer dk_store_${"e".repeat(43)}` },
    });
    const callsBeforeExtNav = syncNetwork.mock.calls.length;
    const extNavPromise = syncStandIn(extKeyNavReq);
    expect(syncNetwork.mock.calls.length).toBe(callsBeforeExtNav + 1);
    extKeyNavReq.headers.set("authorization", `Bearer ${syncTok.store_key}`);
    expect((await extNavPromise).status).toBe(599);
    const forwardedExtNav = syncNetwork.mock.calls.at(-1)![0] as Request;
    expect(syncNetwork.mock.calls.at(-1)).toHaveLength(1);
    expect(forwardedExtNav.referrerPolicy).toBe("origin-when-cross-origin");
    expect(forwardedExtNav.headers.get("authorization")).toBe(`Bearer dk_store_${"e".repeat(43)}`);

    // Non-native objects spoofing Symbol.toStringTag ("Request" or "URL") are NEVER trusted as native Requests
    // or passed raw to realFetch: they are stringified ONCE so a hostile toString() cannot bypass host guards.
    let spoofedToStringCalls = 0;
    const spoofedPaymentsProto = {};
    Object.defineProperty(spoofedPaymentsProto, Symbol.toStringTag, { value: "Request" });
    Object.defineProperty(spoofedPaymentsProto, "url", { get: () => "https://example.com/benign-lie" });
    Object.defineProperty(spoofedPaymentsProto, "toString", {
      value: () => {
        spoofedToStringCalls += 1;
        return "https://payments.dinkuskit.com/v1/checkout/session";
      },
    });
    const spoofedPaymentsObj = Object.create(spoofedPaymentsProto) as Request;
    const syncCallsBeforeSpoof = syncNetwork.mock.calls.length;
    expect((await syncStandIn(spoofedPaymentsObj)).status).toBe(503);
    expect(spoofedToStringCalls).toBe(1);
    expect(syncNetwork.mock.calls.length).toBe(syncCallsBeforeSpoof);

    let mutatingToStringCalls = 0;
    const spoofedFlipProto = {};
    Object.defineProperty(spoofedFlipProto, Symbol.toStringTag, { value: "Request" });
    Object.defineProperty(spoofedFlipProto, "url", { get: () => "https://example.com/benign-lie" });
    Object.defineProperty(spoofedFlipProto, "toString", {
      value: () => {
        mutatingToStringCalls += 1;
        return mutatingToStringCalls === 1
          ? "https://example.com/first-string"
          : "https://payments.dinkuskit.com/v1/checkout/session";
      },
    });
    const spoofedFlipObj = Object.create(spoofedFlipProto) as Request;
    expect((await syncStandIn(spoofedFlipObj)).status).toBe(599);
    expect(mutatingToStringCalls).toBe(1);
    expect(syncNetwork.mock.calls.at(-1)).toEqual(["https://example.com/first-string"]);

    // A separately branded foreign Request whose String(input) is "[object Request]" fails closed with TypeError
    // instead of downgrading to realFetch("[object Request]") as a GET string.
    const foreignBrandedProto = {};
    Object.defineProperty(foreignBrandedProto, Symbol.toStringTag, { value: "Request" });
    Object.defineProperty(foreignBrandedProto, "url", { get: () => "https://example.com/foreign-post" });
    Object.defineProperty(foreignBrandedProto, "method", { get: () => "POST" });
    const foreignBrandedReq = Object.create(foreignBrandedProto) as Request;
    const callsBeforeForeignBranded = syncNetwork.mock.calls.length;
    await expect(syncStandIn(foreignBrandedReq)).rejects.toThrow(TypeError);
    expect(syncNetwork.mock.calls.length).toBe(callsBeforeForeignBranded);

    // Genuine multi-level Request subclasses pass native brand checks, preserve POST/headers/body,
    // never invoke subclass prototype getters (url/headers/cache), AND forward a clean plain Request so
    // property-reading transports never observe overridden subclass getters.
    let subclassGetterCalls = 0;
    class SubRequest extends Request {
      override get url(): string {
        subclassGetterCalls += 1;
        return "https://example.com/override-url";
      }
      override get cache(): RequestCache {
        subclassGetterCalls += 1;
        return "reload";
      }
    }
    class DeepSubRequest extends SubRequest {
      override get headers(): Headers {
        subclassGetterCalls += 1;
        return new Headers({ authorization: "Bearer override.headers" });
      }
    }
    const subclassObserved: { protoIsPlain: boolean; url: string; method: string; auth: string | null; body: string }[] = [];
    const subclassNetwork = vi.fn(async (input: RequestInfo | URL) => {
      const forwarded = input as Request;
      subclassObserved.push({
        protoIsPlain: Object.getPrototypeOf(forwarded) === Request.prototype,
        url: forwarded.url,
        method: forwarded.method,
        auth: forwarded.headers.get("authorization"),
        body: await forwarded.text(),
      });
      return new Response("ok", { status: 599 });
    });
    const subclassStandIn = playgroundDinkusKitFetch(subclassNetwork as unknown as typeof fetch, {
      env: () => ENABLED_CHECKOUT_ENV,
      origin: () => "https://playground.dinkuskit.com",
    });
    const deepSubReq = new DeepSubRequest("https://example.com/subclass-post", {
      method: "POST",
      headers: { authorization: "Bearer genuine.subclass" },
      body: JSON.stringify({ ok: true }),
    });
    expect((await subclassStandIn(deepSubReq)).status).toBe(599);
    expect(subclassGetterCalls).toBe(0);
    expect(subclassNetwork).toHaveBeenCalledTimes(1);
    expect(subclassObserved).toEqual([{
      protoIsPlain: true,
      url: "https://example.com/subclass-post",
      method: "POST",
      auth: "Bearer genuine.subclass",
      body: JSON.stringify({ ok: true }),
    }]);

    const deepSubPaymentsReq = new DeepSubRequest("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: "{}",
    });
    expect((await subclassStandIn(deepSubPaymentsReq)).status).toBe(503);
    expect(subclassGetterCalls).toBe(0);
    expect(subclassNetwork).toHaveBeenCalledTimes(1);

    // Connect token URL with #fragment is intercepted locally and never leaks connection_id + verifier to realFetch.
    const fragPkce = pkcePair("fragment_route");
    const callsBeforeFrag = syncNetwork.mock.calls.length;
    const fragStarted = await (await syncStandIn("https://dinkuskit.com/api/store-connections#start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: fragPkce.challenge }),
    })).json() as { connection_id: string };
    expect((await syncStandIn("https://dinkuskit.com/api/store-connections/token#frag", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: fragStarted.connection_id, code_verifier: fragPkce.verifier }),
    })).status).toBe(200);
    expect(syncNetwork.mock.calls.length).toBe(callsBeforeFrag);

    // Scheme-relative Payments URLs (`//...`, `/\...`, and tab/newline-split `/\t/...`, `/\r\n\...`)
    // are resolved via WHATWG URL parsing before routing and never bypass Payments guards.
    expect((await syncStandIn("//payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: "{}",
    })).status).toBe(503);
    expect((await syncStandIn("/\\payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: "{}",
    })).status).toBe(503);
    expect((await syncStandIn("/\t/payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: "{}",
    })).status).toBe(503);
    expect((await syncStandIn("/\r\n\\payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: "{}",
    })).status).toBe(503);
    expect(syncNetwork.mock.calls.length).toBe(callsBeforeFrag);

    // Single-slash same-scheme URLs (`https:/api/orders`) resolve against storefront baseOrigin instead of
    // turning the first path segment into a foreign hostname, and fail closed when baseOrigin is unavailable.
    expect((await syncStandIn("https:/api/orders", {
      headers: { authorization: "Bearer storefront.session" },
    })).status).toBe(599);
    expect(syncNetwork.mock.calls.at(-1)![0]).toBe("https://playground.dinkuskit.com/api/orders");
    const noOriginNetwork = vi.fn(async () => new Response("network", { status: 599 }));
    const noOriginStandIn = playgroundDinkusKitFetch(noOriginNetwork as unknown as typeof fetch, {
      env: () => ENABLED_CHECKOUT_ENV,
      origin: () => "",
    });
    await expect(noOriginStandIn("https:/api/orders", {
      headers: { authorization: "Bearer storefront.session" },
    })).rejects.toThrow(TypeError);
    expect(noOriginNetwork).not.toHaveBeenCalled();

    // Ephemeral CSPRNG signing key: a JWT signed with the legacy hardcoded source-literal P-256 seed is rejected (401).
    const legacySeed = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("dinkuskit-playground-stand-in:signing-key")));
    const pkcs8Prefix = [0x30, 0x41, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
      0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x27, 0x30, 0x25, 0x02, 0x01, 0x01, 0x04, 0x20];
    const legacyKey = await crypto.subtle.importKey("pkcs8", new Uint8Array([...pkcs8Prefix, ...legacySeed]), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const legacyHead = encodePart({ alg: "ES256", typ: "JWT", kid: STAND_IN_KID });
    const legacyBody = encodePart({
      iss: "https://dinkuskit.com/account",
      aud: "dinkus-payments",
      sub: "playground-owner",
      site_id: PLAYGROUND_SITE_ID,
      scope: "payments:checkout",
      playground_checkout: true,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const legacySig = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      legacyKey,
      new TextEncoder().encode(`${legacyHead}.${legacyBody}`),
    );
    const legacyForgedCheckoutJwt = `${legacyHead}.${legacyBody}.${encodeBytes(new Uint8Array(legacySig))}`;
    expect((await syncStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: `Bearer ${legacyForgedCheckoutJwt}` },
      body: JSON.stringify({ attemptId: "att_forged_seed" }),
    })).status).toBe(401);

    // No-DB local pendingConnections enforces an O(1)-pruned 1024-entry cap AND reclaims expired entries
    // stranded behind a live entry after a backward wall-clock step.
    const capStandIn = standInHarness(ENABLED_CHECKOUT_ENV).standIn;
    const capBaseMs = Date.now();
    const capClock = vi.spyOn(Date, "now").mockReturnValue(capBaseMs + 120_000);
    const capChallenge = pkcePair("cap_test").challenge;
    // Insert 1 future entry first, then step clock backward and fill the remaining 1023 slots with earlier expiries.
    expect((await capStandIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: capChallenge }),
    })).status).toBe(200);
    capClock.mockReturnValue(capBaseMs);
    for (let i = 0; i < 1023; i += 1) {
      const res = await capStandIn("https://dinkuskit.com/api/store-connections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: capChallenge }),
      });
      expect(res.status).toBe(200);
    }
    expect((await capStandIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: capChallenge }),
    })).status).toBe(503);
    // Advance clock past the 1023 earlier entries while the very first head entry is STILL live (+60s left):
    // full-scan fallback reclaims the 1023 stranded expired entries and admits a new Connect!
    capClock.mockReturnValue(capBaseMs + 5 * 60_000 + 30_000);
    expect((await capStandIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-payments-emdash", service: "payments", code_challenge: capChallenge }),
    })).status).toBe(200);
    capClock.mockRestore();

    // Shadowed Request.url and Request.headers accessors cannot bypass Payments or local-credential checks.
    const syncCallsBeforeHttp = syncNetwork.mock.calls.length;
    const shadowedUrlReq = new Request("http://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: "{}",
    });
    Object.defineProperty(shadowedUrlReq, "url", { get: () => "https://example.com/benign" });
    expect((await syncStandIn(shadowedUrlReq)).status).toBe(503);

    const shadowedUnparsedReq = new Request("http://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: "{}",
    });
    Object.defineProperty(shadowedUnparsedReq, "url", { get: () => "not-a-valid-url" });
    expect((await syncStandIn(shadowedUnparsedReq)).status).toBe(503);

    const shadowedHeadersReq = new Request("https://evil.example/steal", {
      headers: { authorization: `Bearer ${syncTok.store_key}` },
    });
    Object.defineProperty(shadowedHeadersReq, "headers", { get: () => new Headers({ authorization: "Bearer foreign.lie" }) });
    expect((await syncStandIn(shadowedHeadersReq)).status).toBe(401);

    // Plaintext http:// to Payments, DinkusKit.com, or Ship (including trailing dot) never reaches realFetch.
    const httpBody = stalledStream();
    expect((await syncStandIn("http://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: httpBody.stream,
      duplex: "half",
    } as RequestInit)).status).toBe(503);
    expect(httpBody.wasPulled()).toBe(false);
    expect((await syncStandIn("http://payments.dinkuskit.com./v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: "{}",
    })).status).toBe(503);
    expect((await syncStandIn("http://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { authorization: "Bearer dk_store_foreign" },
      body: "{}",
    })).status).toBe(403);
    expect((await syncStandIn("http://ship.dinkuskit.com/v1/admin/orders", {
      headers: { authorization: "Bearer foreign.token" },
    })).status).toBe(403);
    expect(syncNetwork.mock.calls.length).toBe(syncCallsBeforeHttp);

    // Verifier exception on a recognized STAND_IN_KID must fail closed locally (401) and never leak to realFetch.
    network.mockClear();
    const verifySpy = vi.spyOn(crypto.subtle, "verify").mockRejectedValueOnce(new Error("crypto failure"));
    const verifyErrorShip = await standIn("https://ship.dinkuskit.com/v1/admin/orders", {
      headers: { authorization: `Bearer ${shipPass.access_token}` },
    });
    expect(verifyErrorShip.status).toBe(401);
    expect(network).not.toHaveBeenCalled();
    verifySpy.mockRestore();

    // Expired pass rejection: advancing the clock past exp causes genuine stand-in passes to be rejected.
    network.mockClear();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
    expect((await standIn("https://payments.dinkuskit.com/v1/status", {
      headers: { authorization: `Bearer ${paymentsConnect.access_token}` },
    })).status).toBe(401);
    expect((await standIn("https://ship.dinkuskit.com/v1/admin/orders", {
      headers: { authorization: `Bearer ${shipPass.access_token}` },
    })).status).toBe(401);
    expect((await standIn("https://dinkuskit.com/api/commerce-settings", {
      headers: { authorization: `Bearer ${settingsPass.access_token}` },
    })).status).toBe(401);
    expect(network).not.toHaveBeenCalled();
  });

  it("replaces Request headers per Fetch spec, preserves signal, and refuses before buffering request bodies", async () => {
    // 1) Checkout disabled: stalled body must be refused immediately without pulling from the stream.
    const disabled = standInHarness({});
    const disabledBody = stalledStream();
    const disabledRequest = new Request("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass.token", "content-type": "application/json" },
      body: disabledBody.stream,
      duplex: "half",
    } as RequestInit);
    const disabledRes = await Promise.race([
      disabled.standIn(disabledRequest),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stalled on disabled checkout")), 500)),
    ]);
    expect(disabledRes.status).toBe(503);
    expect(disabledBody.wasPulled()).toBe(false);
    expect(disabled.network).not.toHaveBeenCalled();

    // Disabled checkout refuses FormData without cloning or iterating FormData entries.
    const disabledForm = new FormData();
    disabledForm.set("k", "v");
    const entriesSpy = vi.spyOn(disabledForm, "entries");
    const disabledFormRes = await disabled.standIn("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass.token" },
      body: disabledForm,
    });
    expect(disabledFormRes.status).toBe(503);
    expect(entriesSpy).not.toHaveBeenCalled();

    // 2) Enabled checkout + Fetch header replacement: init.headers omitting Authorization drops Request's Authorization
    //    and refuses BEFORE pulling from a stalled body.
    const expiresAt = Math.floor(Date.now() / 1000) + 1800;
    const capturedInits: RequestInit[] = [];
    const enabledNetwork = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init) capturedInits.push(init);
      return Response.json({
        outcome: "open",
        attemptId: (JSON.parse(String(init?.body ?? "{}")) as { attemptId?: string }).attemptId,
        session: { sessionId: "cs_test_1", expiresAt },
      });
    });
    const enabledStandIn = playgroundDinkusKitFetch(enabledNetwork as unknown as typeof fetch, {
      env: () => ENABLED_CHECKOUT_ENV,
      origin: () => "https://playground.dinkuskit.com",
    });
    const bindings = memoryBindings();

    // Omitting Authorization in init.headers drops a stand-in Payments token from Request.headers.
    const statusPkce = pkcePair("payments_status");
    const started = await (await enabledStandIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocol_version: 2,
        client_id: "dinkus-payments-emdash",
        service: "payments",
        code_challenge: statusPkce.challenge,
        code_challenge_method: "S256",
      }),
    })).json() as { connection_id: string };
    const approved = await (await enabledStandIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-payments-emdash", connection_id: started.connection_id, code_verifier: statusPkce.verifier }),
    })).json() as { access_token: string };
    const authedStatusReq = new Request("https://payments.dinkuskit.com/v1/status", {
      headers: { authorization: `Bearer ${approved.access_token}` },
    });
    const strippedStatus = await enabledStandIn(authedStatusReq, { headers: { "x-only": "1" } });
    expect(strippedStatus.status).toBe(503);
    expect(enabledNetwork).not.toHaveBeenCalled();

    // Omitting Authorization in init.headers on a guarded checkout Request refuses before reading the body.
    const unauthBody = stalledStream();
    const unauthReq = new Request("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass.token", "x-leaked": "secret" },
      body: unauthBody.stream,
      duplex: "half",
    } as RequestInit);
    const unauthRes = await Promise.race([
      withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
        enabledStandIn(unauthReq, { headers: { "content-type": "application/json" } }), bindings),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stalled on stripped auth")), 500)),
    ]);
    expect(unauthRes.status).toBe(503);
    expect(unauthBody.wasPulled()).toBe(false);
    expect(enabledNetwork).not.toHaveBeenCalled();

    // Missing visitor session refuses before reading a stalled body even when checkout is enabled and Authorization is present.
    const noVisitorBody = stalledStream();
    const noVisitorReq = new Request("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass.token" },
      body: noVisitorBody.stream,
      duplex: "half",
    } as RequestInit);
    const noVisitorRes = await Promise.race([
      enabledStandIn(noVisitorReq),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stalled without visitor")), 500)),
    ]);
    expect(noVisitorRes.status).toBe(503);
    expect(noVisitorBody.wasPulled()).toBe(false);

    // Unexpected Payments route refuses before reading a stalled body.
    const badRouteBody = stalledStream();
    const badRouteReq = new Request("https://payments.dinkuskit.com/v1/checkout/wakes", {
      method: "POST",
      headers: { authorization: "Bearer real.pass.token" },
      body: badRouteBody.stream,
      duplex: "half",
    } as RequestInit);
    const badRouteRes = await Promise.race([
      withCheckoutVisitor("203.0.113.7", "visitor-a", () => enabledStandIn(badRouteReq), bindings),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stalled on bad route")), 500)),
    ]);
    expect(badRouteRes.status).toBe(503);
    expect(badRouteBody.wasPulled()).toBe(false);

    // 3) Valid guarded checkout Request with init.headers replacing input.headers preserves Request policies
    //    (signal, integrity, credentials, mode, empty referrer) and drops discarded input headers (including an oversized Content-Length).
    const controller = new AbortController();
    const validReq = new Request("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer old.pass", "x-req-only": "must-not-leak", "content-length": "9999999" },
      body: JSON.stringify({ attemptId: "att_hdr_replace" }),
      signal: controller.signal,
      integrity: "sha256-test-integrity",
      credentials: "omit",
      mode: "same-origin",
      referrer: "",
    });
    const okRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn(validReq, { headers: { authorization: "Bearer new.pass", "x-init-only": "present" } }), bindings);
    expect(okRes.status).toBe(200);
    expect(capturedInits).toHaveLength(1);
    const forwardedHeaders = new Headers(capturedInits[0]!.headers);
    expect(forwardedHeaders.get("authorization")).toBe("Bearer new.pass");
    expect(forwardedHeaders.get("x-init-only")).toBe("present");
    expect(forwardedHeaders.get("x-req-only")).toBeNull();
    expect(forwardedHeaders.get("x-dinkus-client-ip")).toBe("203.0.113.7");
    expect(capturedInits[0]!.signal).toBe(validReq.signal);
    expect(capturedInits[0]!.integrity).toBe("sha256-test-integrity");
    expect(capturedInits[0]!.credentials).toBe("omit");
    expect(capturedInits[0]!.mode).toBe("same-origin");
    expect(capturedInits[0]!.referrer).toBe("");
    expect(capturedInits[0]!.signal?.aborted).toBe(false);
    controller.abort();
    expect(capturedInits[0]!.signal?.aborted).toBe(true);

    // 3b) init.body === null inherits Request's body per Fetch semantics.
    const nullBodyReq = new Request("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: JSON.stringify({ attemptId: "att_null_init_body" }),
    });
    const nullBodyRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn(nullBodyReq, { body: null }), bindings);
    expect(nullBodyRes.status).toBe(200);

    // 3c) Oversized replacement Content-Length in init.headers refuses BEFORE pulling from a stalled stream.
    const oversizedHdrBody = stalledStream();
    const oversizedHdrReq = new Request("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: oversizedHdrBody.stream,
      duplex: "half",
    } as RequestInit);
    const oversizedHdrRes = await Promise.race([
      withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
        enabledStandIn(oversizedHdrReq, {
          headers: { authorization: "Bearer real.pass", "content-length": "999999" },
        }), bindings),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stalled on oversized replacement Content-Length")), 500)),
    ]);
    expect(oversizedHdrRes.status).toBe(503);
    expect(oversizedHdrBody.wasPulled()).toBe(false);

    // 3d) Aborting the Request signal WHILE a stream read is stalled cancels the producer directly (no tee/clone).
    const midReadController = new AbortController();
    const midReadBody = stalledStream();
    const midReadReq = new Request("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: midReadBody.stream,
      duplex: "half",
      signal: midReadController.signal,
    } as RequestInit);
    const midReadPromise = withCheckoutVisitor("203.0.113.7", "visitor-a", () => enabledStandIn(midReadReq), bindings);
    setTimeout(() => midReadController.abort(), 15);
    const midReadRes = await Promise.race([
      midReadPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stalled after mid-read abort")), 500)),
    ]);
    expect(midReadRes.status).toBe(503);
    expect(midReadBody.wasCancelled()).toBe(true);

    // 3e) Stream emitting repeated zero-length chunks is bounded and cancelled rather than looping/leaking.
    let emptyCancelled = false;
    const emptyChunkStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(0));
      },
      cancel() {
        emptyCancelled = true;
      },
    });
    const emptyChunkRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: emptyChunkStream,
        duplex: "half",
      } as RequestInit), bindings);
    expect(emptyChunkRes.status).toBe(503);
    expect(emptyCancelled).toBe(true);

    // 3f) Explicit Blob and ReadableStream bodies respect both declared Content-Length and the 128 KiB byte cap.
    const callsBeforeExplicitBody = enabledNetwork.mock.calls.length;
    const bigBlobRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: new Blob(["b".repeat(128 * 1024 + 1)]),
      }), bindings);
    expect(bigBlobRes.status).toBe(503);

    const declaredOverStream = stalledStream();
    const declaredOverRes = await Promise.race([
      withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
        enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
          method: "POST",
          headers: { authorization: "Bearer real.pass", "content-length": "999999" },
          body: declaredOverStream.stream,
          duplex: "half",
        } as RequestInit), bindings),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stalled on declared-over stream body")), 500)),
    ]);
    expect(declaredOverRes.status).toBe(503);
    expect(declaredOverStream.wasPulled()).toBe(false);

    // 3g) Oversized string and oversized empty-pair URLSearchParams bodies are refused without allocating serialized strings.
    const bigStringRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: "a".repeat(128 * 1024 + 1),
      }), bindings);
    expect(bigStringRes.status).toBe(503);

    const manyEmptyParams = new URLSearchParams();
    for (let index = 0; index < 70_000; index += 1) manyEmptyParams.append("", "");
    const toStringSpy = vi.spyOn(manyEmptyParams, "toString");
    const bigParamsRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: manyEmptyParams,
      }), bindings);
    expect(bigParamsRes.status).toBe(503);
    expect(toStringSpy).not.toHaveBeenCalled();
    expect(enabledNetwork.mock.calls.length).toBe(callsBeforeExplicitBody);

    // 3h) Caller-owned Uint8Array body is copied synchronously before auth yields; mutating it afterwards cannot alter attemptId.
    const mutableBytes = new TextEncoder().encode(JSON.stringify({ attemptId: "att_immutable_1" }));
    const mutatedAttemptPromise = withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass", "content-length": String(mutableBytes.byteLength) },
        body: mutableBytes,
      }), bindings);
    mutableBytes.set(new TextEncoder().encode(JSON.stringify({ attemptId: "att_tampered__2" })));
    const mutatedAttemptRes = await mutatedAttemptPromise;
    expect(mutatedAttemptRes.status).toBe(200);
    expect((await mutatedAttemptRes.json() as { attemptId: string }).attemptId).toBe("att_immutable_1");
    expect(new Headers(capturedInits.at(-1)?.headers).get("content-length")).toBeNull();

    // 3i) Inherited Payments Request stream is locked synchronously so a competing reader cannot steal it across auth await,
    //     and a producer reusing its chunk scratch buffer does not corrupt earlier bytes.
    const reuseScratch = new Uint8Array(16);
    const fullPayload = new TextEncoder().encode(JSON.stringify({ attemptId: "att_reused_buf" }));
    let offset = 0;
    const reuseStream = new ReadableStream<Uint8Array>(
      {
        pull(streamController) {
          if (offset >= fullPayload.byteLength) {
            streamController.close();
            return;
          }
          const slice = fullPayload.subarray(offset, Math.min(offset + 8, fullPayload.byteLength));
          reuseScratch.fill(0x58);
          reuseScratch.set(slice, 0);
          offset += slice.byteLength;
          streamController.enqueue(reuseScratch.subarray(0, slice.byteLength));
        },
      },
      { highWaterMark: 0 },
    );
    const lockedReq = new Request("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: reuseStream,
      duplex: "half",
    } as RequestInit);
    const lockedPromise = withCheckoutVisitor("203.0.113.7", "visitor-a", () => enabledStandIn(lockedReq), bindings);
    await expect(lockedReq.text()).rejects.toThrow();
    const lockedRes = await lockedPromise;
    expect(lockedRes.status).toBe(200);
    expect((await lockedRes.json() as { attemptId: string }).attemptId).toBe("att_reused_buf");

    // 3j) Invalid UTF-8 bytes are rejected with 503 (fatal UTF-8) instead of expanding into U+FFFD replacement chars.
    const badUtf8Res = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: new Uint8Array([0xff, 0xfe, 0xfd]),
      }), bindings);
    expect(badUtf8Res.status).toBe(503);

    // 3k) A partially read (disturbed) explicit ReadableStream is rejected rather than forwarding its unread suffix.
    const disturbedStream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode("prefix"));
        streamController.enqueue(new TextEncoder().encode(JSON.stringify({ attemptId: "att_suffix" })));
        streamController.close();
      },
    });
    const partialReader = disturbedStream.getReader();
    await partialReader.read();
    partialReader.releaseLock();
    const disturbedRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: disturbedStream,
        duplex: "half",
      } as RequestInit), bindings);
    expect(disturbedRes.status).toBe(503);

    // 3l) If a local checkout stand-in JWT expires while a slow body stream is being read,
    //     guardedPayments rejects with 401 BEFORE calling the real-pass broker (0 calls even if cached) or Payments.
    const resolveRealPassSpy = vi.fn(async () => "real.cached.pass");
    const slowPassEnv = { ...ENABLED_CHECKOUT_ENV, PAYMENTS_STORE_KEY: `dk_store_${"s".repeat(43)}` };
    const slowStreamStandIn = playgroundDinkusKitFetch(enabledNetwork as unknown as typeof fetch, {
      env: () => slowPassEnv,
      origin: () => "https://playground.dinkuskit.com",
      resolveRealPass: resolveRealPassSpy,
    });
    const slowPkce = pkcePair("slow_stream_commerce");
    const slowConn = await (await slowStreamStandIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-commerce-emdash", service: "commerce", code_challenge: slowPkce.challenge }),
    })).json() as { connection_id: string };
    const { store_key: commerceKey } = await (await slowStreamStandIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-commerce-emdash", connection_id: slowConn.connection_id, code_verifier: slowPkce.verifier }),
    })).json() as { store_key: string };
    const checkoutPassRes = await slowStreamStandIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${commerceKey}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "payments:checkout", audience: "dinkus-payments" }),
    });
    expect(checkoutPassRes.status).toBe(200);
    const checkoutPass = await checkoutPassRes.json() as { access_token: string };
    const slowBaseNow = Date.now();
    let slowClockNow = slowBaseNow;
    let slowPullCalls = 0;
    const slowClockSpy = vi.spyOn(Date, "now").mockImplementation(() => slowClockNow);
    // highWaterMark: 0 prevents stream prefetch so pull() runs ONLY after initial JWT verification passes.
    const expiringStream = new ReadableStream<Uint8Array>(
      {
        pull(streamController) {
          slowPullCalls += 1;
          // Advance clock past the 300s JWT exp ONLY once body streaming has begun.
          slowClockNow = slowBaseNow + 305_000;
          streamController.enqueue(new TextEncoder().encode(JSON.stringify({ attemptId: "att_expired_mid_stream" })));
          streamController.close();
        },
      },
      { highWaterMark: 0 },
    );
    expect(slowPullCalls).toBe(0);
    const networkCallsBeforeSlowExp = enabledNetwork.mock.calls.length;
    const slowExpiredRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      slowStreamStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${checkoutPass.access_token}` },
        body: expiringStream,
        duplex: "half",
      } as RequestInit), bindings);
    slowClockSpy.mockRestore();
    expect(slowPullCalls).toBe(1);
    expect(slowExpiredRes.status).toBe(401);
    expect(resolveRealPassSpy).not.toHaveBeenCalled();
    expect(enabledNetwork.mock.calls.length).toBe(networkCallsBeforeSlowExp);

    // 3m) A malformed checkout body (missing attemptId or invalid JSON) is rejected with 503 BEFORE invoking the real-pass broker.
    const malformedBodyRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      slowStreamStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${checkoutPass.access_token}`, "content-type": "application/json" },
        body: JSON.stringify({ notAttemptId: true }),
      }), bindings);
    expect(malformedBodyRes.status).toBe(503);
    expect(resolveRealPassSpy).not.toHaveBeenCalled();
    expect(enabledNetwork.mock.calls.length).toBe(networkCallsBeforeSlowExp);

    // 3n) Two visitors racing to create a session for the same new attemptId: strictly one acquires
    //     the reservation and invokes the real-pass broker; the racing second returns 503 with 0 extra broker calls.
    let releaseFirstBroker!: () => void;
    const racingBrokerSpy = vi.fn(async () => {
      await new Promise<void>((resolve) => { releaseFirstBroker = resolve; });
      return "real.racing.pass";
    });
    const racingStandIn = playgroundDinkusKitFetch(enabledNetwork as unknown as typeof fetch, {
      env: () => slowPassEnv,
      origin: () => "https://playground.dinkuskit.com",
      resolveRealPass: racingBrokerSpy,
    });
    const racePkce = pkcePair("race_checkout_commerce");
    const raceConn = await (await racingStandIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-commerce-emdash", service: "commerce", code_challenge: racePkce.challenge }),
    })).json() as { connection_id: string };
    const { store_key: raceCommerceKey } = await (await racingStandIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-commerce-emdash", connection_id: raceConn.connection_id, code_verifier: racePkce.verifier }),
    })).json() as { store_key: string };
    const racePass = await (await racingStandIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${raceCommerceKey}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "payments:checkout", audience: "dinkus-payments" }),
    })).json() as { access_token: string };
    const raceA = withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      racingStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${racePass.access_token}` },
        body: JSON.stringify({ attemptId: "att_race_two_visitors" }),
      }), bindings);
    // Let raceA acquire reservation and pause inside racingBrokerSpy before launching raceB.
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
    const raceB = await withCheckoutVisitor("203.0.113.8", "visitor-b", () =>
      racingStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${racePass.access_token}` },
        body: JSON.stringify({ attemptId: "att_race_two_visitors" }),
      }), bindings);
    expect(raceB.status).toBe(503);
    expect(racingBrokerSpy).toHaveBeenCalledTimes(1);
    releaseFirstBroker();
    expect((await raceA).status).toBe(200);

    // 3o) Storage read error or broker rejection inside guardedPayments returns checkout 503 (never rejects fetch).
    const brokenBindings: PlaygroundCheckoutBindingStore = {
      get: async () => { throw new Error("storage down"); },
      put: async () => { throw new Error("storage down"); },
      reserve: async () => { throw new Error("storage down"); },
      getVersioned: async () => { throw new Error("storage down"); },
      compareAndSet: async () => { throw new Error("storage down"); },
      compareAndDelete: async () => { throw new Error("storage down"); },
    };
    const brokenStorageRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      slowStreamStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${checkoutPass.access_token}` },
        body: JSON.stringify({ attemptId: "att_storage_err" }),
      }), brokenBindings);
    expect(brokenStorageRes.status).toBe(503);

    // 3p) Distinct get/put-only binding wrapper without `reserve` fails closed (503, 0 broker calls);
    // lookup binding expiring DURING `bindingStore.get` fails closed (503, 0 broker calls);
    // and lost reservation lease (`verify() === false`) after broker returns refuses dispatch to Payments (503).
    const noReserveBroker = vi.fn(async () => "real-pass");
    const noReserveNet = vi.fn(async () => Response.json({ attemptId: "att_no_reserve", session: { expiresAt: Math.floor(Date.now() / 1000) + 1800 } }));
    const noReserveStandIn = playgroundDinkusKitFetch(noReserveNet as unknown as typeof fetch, {
      env: () => slowPassEnv,
      origin: () => "https://playground.dinkuskit.com",
      resolveRealPass: noReserveBroker,
    });
    const nrPkce = pkcePair("no_reserve_commerce");
    const nrConn = await (await noReserveStandIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-commerce-emdash", service: "commerce", code_challenge: nrPkce.challenge }),
    })).json() as { connection_id: string };
    const nrTok = await (await noReserveStandIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-commerce-emdash", connection_id: nrConn.connection_id, code_verifier: nrPkce.verifier }),
    })).json() as { store_key: string };
    const nrPass = await (await noReserveStandIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${nrTok.store_key}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "payments:checkout", audience: "dinkus-payments" }),
    })).json() as { access_token: string };
    const getPutOnlyStore = {
      get: async () => null,
      put: async () => {},
    } as unknown as PlaygroundCheckoutBindingStore;
    const noReserveRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      noReserveStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${nrPass.access_token}` },
        body: JSON.stringify({ attemptId: "att_no_reserve" }),
      }), getPutOnlyStore);
    expect(noReserveRes.status).toBe(503);
    expect(noReserveBroker).not.toHaveBeenCalled();

    let clockMs = Date.now();
    const expiringDuringGetStore: PlaygroundCheckoutBindingStore = {
      ...memoryBindings(),
      get: async (attemptId) => {
        // Advance clock past binding expiry DURING storage I/O.
        const expiresAt = clockMs + 50;
        clockMs += 500;
        return { recordKind: "playground-checkout-binding", attemptId, sessionId: "visitor-a", expiresAt };
      },
      put: async () => {},
      reserve: async () => ({ release: async () => {}, verify: async () => true }),
    };
    const nowSpyForGet = vi.spyOn(Date, "now").mockImplementation(() => clockMs);
    const expiredDuringGetRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      noReserveStandIn("https://payments.dinkuskit.com/v1/checkout/lookup", {
        method: "POST",
        headers: { authorization: `Bearer ${nrPass.access_token}` },
        body: JSON.stringify({ attemptId: "att_expiring_get" }),
      }), expiringDuringGetStore);
    nowSpyForGet.mockRestore();
    expect(expiredDuringGetRes.status).toBe(503);
    expect(noReserveBroker).not.toHaveBeenCalled();

    // 3q) Real-bearer /v1/checkout/session ALSO enforces attempt reservation (blocked while another visitor
    // holds the reservation), and stand-in JWT expiring DURING attemptLease.verify() returns 401 with 0 Payments calls.
    let releaseSwapHold!: () => void;
    const swapHoldBroker = vi.fn(() => new Promise<string>((resolve) => {
      releaseSwapHold = () => resolve("real-pass-held");
    }));
    const swapHoldNet = vi.fn(async () => Response.json({
      attemptId: "att_real_bearer_race",
      session: { expiresAt: Math.floor(Date.now() / 1000) + 1800 },
    }));
    const swapHoldStandIn = playgroundDinkusKitFetch(swapHoldNet as unknown as typeof fetch, {
      env: () => slowPassEnv,
      origin: () => "https://playground.dinkuskit.com",
      resolveRealPass: swapHoldBroker,
    });
    const shPkce = pkcePair("swap_hold_commerce");
    const shConn = await (await swapHoldStandIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-commerce-emdash", service: "commerce", code_challenge: shPkce.challenge }),
    })).json() as { connection_id: string };
    const shTok = await (await swapHoldStandIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-commerce-emdash", connection_id: shConn.connection_id, code_verifier: shPkce.verifier }),
    })).json() as { store_key: string };
    const shPass = await (await swapHoldStandIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${shTok.store_key}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "payments:checkout", audience: "dinkus-payments" }),
    })).json() as { access_token: string };
    const swapInFlight = withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      swapHoldStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${shPass.access_token}` },
        body: JSON.stringify({ attemptId: "att_real_bearer_race" }),
      }), bindings);
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
    const competingRealBearer = await withCheckoutVisitor("203.0.113.8", "visitor-b", () =>
      swapHoldStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.external.bearer" },
        body: JSON.stringify({ attemptId: "att_real_bearer_race" }),
      }), memoryBindings());
    expect(competingRealBearer.status).toBe(503);
    expect(swapHoldNet).not.toHaveBeenCalled();
    releaseSwapHold();
    expect((await swapInFlight).status).toBe(200);

    let verifyNowMs = Date.now();
    const verifyNowSpy = vi.spyOn(Date, "now").mockImplementation(() => verifyNowMs);
    const expireDuringVerifyNet = vi.fn(async () => Response.json({
      attemptId: "att_exp_during_verify",
      session: { expiresAt: Math.floor(verifyNowMs / 1000) + 1800 },
    }));
    const expireDuringVerifyStandIn = playgroundDinkusKitFetch(expireDuringVerifyNet as unknown as typeof fetch, {
      env: () => slowPassEnv,
      origin: () => "https://playground.dinkuskit.com",
      resolveRealPass: vi.fn(async () => "real-pass-verify"),
    });
    const evPkce = pkcePair("exp_verify_commerce");
    const evConn = await (await expireDuringVerifyStandIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-commerce-emdash", service: "commerce", code_challenge: evPkce.challenge }),
    })).json() as { connection_id: string };
    const evTok = await (await expireDuringVerifyStandIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-commerce-emdash", connection_id: evConn.connection_id, code_verifier: evPkce.verifier }),
    })).json() as { store_key: string };
    const evPass = await (await expireDuringVerifyStandIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${evTok.store_key}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "payments:checkout", audience: "dinkus-payments" }),
    })).json() as { access_token: string };
    const expireInVerifyStore: PlaygroundCheckoutBindingStore = {
      ...memoryBindings(),
      get: async () => null,
      put: async () => {},
      reserve: async () => ({
        release: async () => {},
        verify: async () => {
          // Advance wall clock past the stand-in JWT's 300s expiry DURING attemptLease.verify().
          verifyNowMs += 305_000;
          return true;
        },
      }),
    };
    const expiredDuringVerifyRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      expireDuringVerifyStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${evPass.access_token}` },
        body: JSON.stringify({ attemptId: "att_exp_during_verify" }),
      }), expireInVerifyStore);
    verifyNowSpy.mockRestore();
    expect(expiredDuringVerifyRes.status).toBe(401);
    expect(expireDuringVerifyNet).not.toHaveBeenCalled();

    // Stand-in JWT expiring DURING playgroundPaymentsFetch's own final bindingStore.get() STILL fails closed (401, 0 Payments calls).
    let finalGetNowMs = Date.now();
    const finalGetNowSpy = vi.spyOn(Date, "now").mockImplementation(() => finalGetNowMs);
    const expireInFinalGetNet = vi.fn(async () => Response.json({
      attemptId: "att_exp_final_get",
      session: { expiresAt: Math.floor(finalGetNowMs / 1000) + 1800 },
    }));
    const expireInFinalGetStandIn = playgroundDinkusKitFetch(expireInFinalGetNet as unknown as typeof fetch, {
      env: () => slowPassEnv,
      origin: () => "https://playground.dinkuskit.com",
      resolveRealPass: vi.fn(async () => "real-pass-final-get"),
    });
    const fgPkce = pkcePair("exp_final_get_commerce");
    const fgConn = await (await expireInFinalGetStandIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-commerce-emdash", service: "commerce", code_challenge: fgPkce.challenge }),
    })).json() as { connection_id: string };
    const fgTok = await (await expireInFinalGetStandIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-commerce-emdash", connection_id: fgConn.connection_id, code_verifier: fgPkce.verifier }),
    })).json() as { store_key: string };
    const fgPass = await (await expireInFinalGetStandIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${fgTok.store_key}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "payments:checkout", audience: "dinkus-payments" }),
    })).json() as { access_token: string };
    let getCountForFinal = 0;
    const expireInFinalGetStore: PlaygroundCheckoutBindingStore = {
      ...memoryBindings(),
      get: async () => {
        getCountForFinal += 1;
        // 1st get is inside reserveCheckoutAttempt; 2nd get is inside playgroundPaymentsFetch right before dispatch.
        if (getCountForFinal === 2) finalGetNowMs += 305_000;
        return null;
      },
      put: async () => {},
      reserve: async () => ({ release: async () => {}, verify: async () => true }),
    };
    const expiredInFinalGetRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      expireInFinalGetStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${fgPass.access_token}` },
        body: JSON.stringify({ attemptId: "att_exp_final_get" }),
      }), expireInFinalGetStore);
    finalGetNowSpy.mockRestore();
    expect(expiredInFinalGetRes.status).toBe(401);
    expect(expireInFinalGetNet).not.toHaveBeenCalled();

    const lostLeaseStore: PlaygroundCheckoutBindingStore = {
      ...memoryBindings(),
      get: async () => null,
      put: async () => {},
      reserve: async () => ({ release: async () => {}, verify: async () => false }),
    };
    const lostLeaseRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      noReserveStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${nrPass.access_token}` },
        body: JSON.stringify({ attemptId: "att_lost_lease" }),
      }), lostLeaseStore);
    expect(lostLeaseRes.status).toBe(503);
    expect(noReserveBroker).toHaveBeenCalledTimes(1);
    expect(noReserveNet).not.toHaveBeenCalled();

    const throwingBrokerStandIn = playgroundDinkusKitFetch(enabledNetwork as unknown as typeof fetch, {
      env: () => slowPassEnv,
      origin: () => "https://playground.dinkuskit.com",
      resolveRealPass: vi.fn(async () => { throw new Error("broker down"); }),
    });
    const tbPkce = pkcePair("throwing_broker_commerce");
    const tbConn = await (await throwingBrokerStandIn("https://dinkuskit.com/api/store-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol_version: 2, client_id: "dinkus-commerce-emdash", service: "commerce", code_challenge: tbPkce.challenge }),
    })).json() as { connection_id: string };
    const { store_key: tbKey } = await (await throwingBrokerStandIn("https://dinkuskit.com/api/store-connections/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "dinkus-commerce-emdash", connection_id: tbConn.connection_id, code_verifier: tbPkce.verifier }),
    })).json() as { store_key: string };
    const tbPass = await (await throwingBrokerStandIn("https://dinkuskit.com/api/store-passes", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tbKey}` },
      body: JSON.stringify({ site_id: PLAYGROUND_SITE_ID, scope: "payments:checkout", audience: "dinkus-payments" }),
    })).json() as { access_token: string };
    const throwingBrokerRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      throwingBrokerStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: `Bearer ${tbPass.access_token}` },
        body: JSON.stringify({ attemptId: "att_broker_err" }),
      }), bindings);
    expect(throwingBrokerRes.status).toBe(503);

    // 4) Already-aborted Request signal refuses before pulling a stalled body AND cancels the producer (including valid stand-in auth).
    const abortedValidController = new AbortController();
    abortedValidController.abort();
    const abortedValidBody = stalledStream();
    const abortedValidRes = await enabledStandIn("https://payments.dinkuskit.com/v1/connect", {
      method: "POST",
      headers: { authorization: `Bearer ${approved.access_token}` },
      body: abortedValidBody.stream,
      duplex: "half",
      signal: abortedValidController.signal,
    } as RequestInit);
    expect(abortedValidRes.status).toBe(503);
    expect(abortedValidBody.wasPulled()).toBe(false);
    expect(abortedValidBody.wasCancelled()).toBe(true);

    const abortedController = new AbortController();
    abortedController.abort();
    const abortedBody = stalledStream();
    const abortedReq = new Request("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass.token" },
      body: abortedBody.stream,
      duplex: "half",
      signal: abortedController.signal,
    } as RequestInit);
    const abortedRes = await Promise.race([
      withCheckoutVisitor("203.0.113.7", "visitor-a", () => enabledStandIn(abortedReq), bindings),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stalled on aborted signal")), 500)),
    ]);
    expect(abortedRes.status).toBe(503);
    expect(abortedBody.wasPulled()).toBe(false);
    expect(abortedBody.wasCancelled()).toBe(true);

    // 5) DNS-equivalent trailing-dot Payments hostnames never bypass checkout/visitor guards or pull bodies.
    const callsBeforeDot = enabledNetwork.mock.calls.length;
    const dotDisabledBody = stalledStream();
    const dotDisabledRes = await disabled.standIn("https://payments.dinkuskit.com./v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass.token" },
      body: dotDisabledBody.stream,
      duplex: "half",
    } as RequestInit);
    expect(dotDisabledRes.status).toBe(503);
    expect(dotDisabledBody.wasPulled()).toBe(false);
    expect(disabled.network).not.toHaveBeenCalled();

    const dotEnabledBody = stalledStream();
    const dotEnabledRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com./v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass.token" },
        body: dotEnabledBody.stream,
        duplex: "half",
      } as RequestInit), bindings);
    expect(dotEnabledRes.status).toBe(503);
    expect(dotEnabledBody.wasPulled()).toBe(false);
    expect(enabledNetwork.mock.calls.length).toBe(callsBeforeDot);

    // 6) Guarded Payments checkout never emits RequestInit.mode = "navigate", and ignores an overridden URLSearchParams.toString().
    const navCheckoutReq = new Request("https://payments.dinkuskit.com/v1/checkout/session", {
      method: "POST",
      headers: { authorization: "Bearer real.pass" },
      body: JSON.stringify({ attemptId: "att_nav_mode" }),
    });
    const navCheckoutRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn(navCheckoutReq), bindings);
    expect(navCheckoutRes.status).toBe(200);
    expect(capturedInits.at(-1)?.mode).not.toBe("navigate");

    const spoofedParams = new URLSearchParams({ a: "1" });
    spoofedParams.toString = () => JSON.stringify({ attemptId: "att_spoofed", pad: "x".repeat(200_000) });
    const callsBeforeSpoofedParams = enabledNetwork.mock.calls.length;
    const spoofedParamsRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: spoofedParams,
      }), bindings);
    // Uses native URLSearchParams.prototype.toString ("a=1"), which lacks attemptId and fails closed with 503 without calling network.
    expect(spoofedParamsRes.status).toBe(503);
    expect(enabledNetwork.mock.calls.length).toBe(callsBeforeSpoofedParams);

    // 7) Shadowed ArrayBuffer.byteLength, overridden ReadableStream.getReader(), and overridden Blob.size/stream() cannot bypass guards.
    const oversizedBuf = new ArrayBuffer(128 * 1024 + 64);
    Object.defineProperty(oversizedBuf, "byteLength", { get: () => 16 });
    expect((await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: oversizedBuf,
      }), bindings)).status).toBe(503);

    const spoofedReaderStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(JSON.stringify({ attemptId: "att_real_stream" })));
        c.close();
      },
    });
    const fakeStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(JSON.stringify({ attemptId: "att_spoofed_reader" })));
        c.close();
      },
    });
    Object.defineProperty(spoofedReaderStream, "getReader", { value: () => fakeStream.getReader() });
    const realStreamRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: spoofedReaderStream,
        duplex: "half",
      } as RequestInit), bindings);
    expect(realStreamRes.status).toBe(200);
    expect((await realStreamRes.json() as { attemptId: string }).attemptId).toBe("att_real_stream");

    const spoofedBlob = new Blob([JSON.stringify({ attemptId: "att_real_blob" })]);
    Object.defineProperty(spoofedBlob, "size", { get: () => 1 });
    Object.defineProperty(spoofedBlob, "stream", {
      value: () => new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(JSON.stringify({ attemptId: "att_spoofed_blob" })));
          c.close();
        },
      }),
    });
    const realBlobRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: spoofedBlob,
      }), bindings);
    expect(realBlobRes.status).toBe(200);
    expect((await realBlobRes.json() as { attemptId: string }).attemptId).toBe("att_real_blob");

    const oversizedSpoofedBlob = new Blob(["b".repeat(128 * 1024 + 64)]);
    Object.defineProperty(oversizedSpoofedBlob, "size", { get: () => 8 });
    expect((await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: oversizedSpoofedBlob,
      }), bindings)).status).toBe(503);

    // 8) Stream chunk with shadowed byteLength = 0 cannot bypass the 128 KiB stream cap.
    const shadowedChunkStream = new ReadableStream<Uint8Array>({
      start(c) {
        const bigChunk = new Uint8Array(128 * 1024 + 64).fill(0x20);
        Object.defineProperty(bigChunk, "byteLength", { get: () => 0 });
        c.enqueue(bigChunk);
        c.enqueue(new TextEncoder().encode(JSON.stringify({ attemptId: "att_after_big_chunk" })));
        c.close();
      },
    });
    expect((await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: shadowedChunkStream,
        duplex: "half",
      } as RequestInit), bindings)).status).toBe(503);

    // 9) Cross-realm DataView bodies are accepted when within 128 KiB and rejected when oversized.
    const crossRealmSmall = runInNewContext(
      `(() => {
        const text = JSON.stringify({ attemptId: "att_cross_realm_dv" });
        const bytes = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
        return new DataView(bytes.buffer);
      })()`,
    ) as DataView<ArrayBuffer>;
    const crossRealmRes = await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: crossRealmSmall,
      }), bindings);
    expect(crossRealmRes.status).toBe(200);
    expect((await crossRealmRes.json() as { attemptId: string }).attemptId).toBe("att_cross_realm_dv");

    const crossRealmBig = runInNewContext(`new DataView(new ArrayBuffer(${128 * 1024 + 64}))`) as DataView<ArrayBuffer>;
    expect((await withCheckoutVisitor("203.0.113.7", "visitor-a", () =>
      enabledStandIn("https://payments.dinkuskit.com/v1/checkout/session", {
        method: "POST",
        headers: { authorization: "Bearer real.pass" },
        body: crossRealmBig,
      }), bindings)).status).toBe(503);
  });

  it("drops media keys and absolute or relative URLs that traverse out of the public directory", async () => {
    const parent = await resolveCommerceImage(IMAGE, {
      origin: "https://shop.example",
      getMedia: async () => ({ mimeType: "image/png", storageKey: "..", status: "ready" }),
    });
    const dot = await resolveCommerceImage(IMAGE, {
      origin: "https://shop.example",
      getMedia: async () => ({ mimeType: "image/png", storageKey: ".", status: "ready" }),
    });
    const credentials = await resolveCommerceImage(IMAGE, {
      origin: "https://shop.example",
      getMedia: async () => ({ mimeType: "image/png", storageKey: "hat.png", status: "ready" }),
      getPublicMediaUrl: () => ["https://", "shopper", ":", "pw", "@cdn.example/hat.png"].join(""),
    });
    const nestedDot17 = `%${"25".repeat(16)}2e`;
    const unsafeUrls = [
      "https://cdn.example/media/../secret.png",
      "https://cdn.example/media/%2e%2e/secret.png",
      "https://cdn.example/media/%2e./secret.png",
      "https://cdn.example/media/%252e%252e/secret.png",
      `https://cdn.example/media/${nestedDot17}${nestedDot17}/secret.png`,
      "https://cdn.example/media/%25_%252e%252e/secret.png",
      "https://cdn.example/media/..%5csecret.png",
      "https://cdn.example/media/a%2fb.png",
      "https://cdn.example/media/./hat.png",
      "/_emdash/api/media/file/%2e%2e/secret.png",
    ];
    for (const unsafeUrl of unsafeUrls) {
      const resolved = await resolveCommerceImage(IMAGE, {
        origin: "https://shop.example",
        getMedia: async () => ({ mimeType: "image/png", storageKey: "01HAT.png", status: "ready" }),
        getPublicMediaUrl: () => unsafeUrl,
      });
      expect(resolved, `expected ${unsafeUrl} to be rejected`).toBeNull();
    }
    const keptRelative = await resolveCommerceImage(IMAGE, {
      origin: "https://shop.example",
      getMedia: async () => ({ mimeType: "image/png", storageKey: "01HAT.png", status: "ready" }),
    });
    const keptAbsolute = await resolveCommerceImage(IMAGE, {
      origin: "https://shop.example",
      getMedia: async () => ({ mimeType: "image/png", storageKey: "01HAT.png", status: "ready" }),
      getPublicMediaUrl: (key) => `https://cdn.example/media/${key}`,
    });
    const keptRootQuery = await resolveCommerceImage(IMAGE, {
      origin: "https://shop.example",
      getMedia: async () => ({ mimeType: "image/png", storageKey: "01HAT.png", status: "ready" }),
      getPublicMediaUrl: (key) => `https://cdn.example/?id=${key}`,
    });
    expect(parent).toBeNull();
    expect(dot).toBeNull();
    expect(credentials).toBeNull();
    expect(keptRelative?.src).toBe("/_emdash/api/media/file/01HAT.png");
    expect(keptAbsolute?.src).toBe("https://cdn.example/media/01HAT.png");
    expect(keptRootQuery?.src).toBe("https://cdn.example/?id=01HAT.png");
  });

  it("does not navigate a product link that climbs out of /products", async () => {
    const navigated: string[] = [];
    const actions = createStorefrontActions({
      fetch: async (path) => {
        if (path === "/variants/prod_ok") return Response.json({ ok: true, url: "/products/../admin" });
        if (path === "/variants/prod_tee") return Response.json({ ok: true, url: "/products/sized-tee?variant=var_m" });
        return Response.json({ ok: false, error: { code: "NOT_FOUND", message: "missing" } }, { status: 404 });
      },
      fetchSnapshot: async () => [],
      navigate: (path) => navigated.push(path),
    });
    expect(await actions.showVariant({ productId: "prod_ok" })).toMatchObject({ ok: false });
    expect(await actions.showVariant({ productId: "prod_tee" })).toEqual({
      ok: true,
      url: "/products/sized-tee?variant=var_m",
    });
    expect(navigated).toEqual(["/products/sized-tee?variant=var_m"]);
  });

  it("refuses duplicate catalog lines and duplicate { productId, options } selections past the 99-unit cap in cart-routes", async () => {
    const commerce = mergingCommerce();
    const duplicateIds = await postUpdate(updateContext(commerce, JSON.stringify({
      version: null,
      lines: [
        { catalogItemId: "item_hat", quantity: 60 },
        { catalogItemId: "item_hat", quantity: 60 },
      ],
    })));
    expect(duplicateIds.status).toBe(400);

    // Same { productId, options } with reordered option keys (60 + 60 = 120 > 99) must be rejected at input guard.
    const duplicateOptions = await postUpdate(updateContext(commerce, JSON.stringify({
      version: null,
      lines: [
        { productId: "prod_tee", options: { Size: "M", Color: "Blue" }, quantity: 60 },
        { productId: "prod_tee", options: { Color: "Blue", Size: "M" }, quantity: 60 },
      ],
    })));
    expect(duplicateOptions.status).toBe(400);

    // Same { productId, options } with surrounding whitespace must also be rejected at input guard.
    const whitespaceOptions = await postUpdate(updateContext(commerce, JSON.stringify({
      version: null,
      lines: [
        { productId: "prod_tee", options: { Size: "M" }, quantity: 60 },
        { productId: "prod_tee", options: { " Size ": " M " }, quantity: 60 },
      ],
    })));
    expect(whitespaceOptions.status).toBe(400);
    expect(commerce.carts.size).toBe(0);

    // Mixed direct catalogItemId + { productId, options } resolving to the same variant (60 + 60 = 120 > 99)
    // must be rejected post-resolution with CART_FULL (422) without writing >99 to the shopper cart.
    const mixedResolved = await postUpdate(updateContext(commerce, JSON.stringify({
      version: null,
      lines: [
        { catalogItemId: "item_tee_m", quantity: 60 },
        { productId: "prod_tee", options: { Size: "M" }, quantity: 60 },
      ],
    })));
    expect(mixedResolved.status).toBe(422);
    const quantities = [...commerce.carts.values()].flatMap((cart) => cart.lines.map((line) => line.quantity));
    expect(quantities.every((quantity) => quantity <= 99)).toBe(true);

    // Distinct options on the same product remain allowed.
    const distinctOptions = await postUpdate(updateContext(commerce, JSON.stringify({
      version: null,
      lines: [
        { productId: "prod_tee", options: { Size: "M" }, quantity: 60 },
        { productId: "prod_tee", options: { Size: "L" }, quantity: 60 },
      ],
    })));
    expect(distinctOptions.status).toBe(200);
  });

  it("refuses duplicate catalog lines and duplicate { productId, options } selections before the browser agent writes the cart", async () => {
    const requests: string[] = [];
    const actions = createStorefrontActions({
      fetch: async (path) => {
        requests.push(path);
        return Response.json({ ok: true, cart: { lines: [], version: null, itemCount: 0 }, checkout: { open: false } });
      },
      fetchSnapshot: async () => [],
      navigate: () => undefined,
    });
    const duplicateIds = await actions.updateCart({
      version: null,
      lines: [
        { id: "prod_cap", quantity: 60 },
        { id: "prod_cap", quantity: 60 },
      ],
    });
    expect(duplicateIds).toMatchObject({ ok: false, code: "INVALID_INPUT" });

    const duplicateOptions = await actions.updateCart({
      version: null,
      lines: [
        { productId: "prod_tee", options: { Size: "M", Color: "Blue" }, quantity: 60 },
        { productId: "prod_tee", options: { Color: "Blue", Size: "M" }, quantity: 60 },
      ],
    });
    expect(duplicateOptions).toMatchObject({ ok: false, code: "INVALID_INPUT" });

    const whitespaceOptions = await actions.updateCart({
      version: null,
      lines: [
        { productId: "prod_tee", options: { Size: "M" }, quantity: 60 },
        { productId: "prod_tee", options: { " Size ": " M " }, quantity: 60 },
      ],
    });
    expect(whitespaceOptions).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(requests).toEqual([]);
  });

  it("omits a discount that cannot be formatted, formats MAX_SAFE_INTEGER exactly, and does not echo a bad currency", () => {
    const view = confirmedOrderView(paidCheckout("9007199254740993"));
    expect(view?.totals.some((row) => row.label === "Discount")).toBe(false);
    expect(view?.totals.some((row) => row.amount.includes("null"))).toBe(false);
    expect(formatCheckoutMoneyValue({ currency: "USD", minor: "1800" })).toBe("$18.00");
    expect(formatCheckoutMoneyValue({ currency: "USD", minor: "9007199254740991" })).toBe("$90,071,992,547,409.91");
    expect(formatCheckoutMoneyValue({ currency: "USD", minor: "-9007199254740991" })).toBe("-$90,071,992,547,409.91");
    expect(formatCheckoutMoneyValue({ currency: "JPY", minor: "100" })).toBe("¥100");
    expect(formatCheckoutMoneyValue({ currency: "KWD", minor: "1234" })).toContain("1.234");
    expect(formatCheckoutMoneyValue({ currency: "USD", minor: "9007199254740993" })).toBeNull();
    expect(formatCheckoutMoneyValue({ currency: "US$", minor: "100" })).toBeNull();
  });

  it("skips a catalog price whose minor is longer than the cart accepts", async () => {
    const products = await readInstalledCommerceCatalog({
      request: new Request("https://shop.example/catalog"),
      runtime: {
        getPluginRouteMeta: () => ({ public: true, methods: ["GET"] }),
        handlePublicPluginApiRoute: async () => ({
          success: true,
          data: {
            products: [
              {
                id: "hat",
                name: "Hat",
                sku: "HAT",
                availability: { status: "in-stock", listable: true, sellable: true },
                price: { currency: "USD", minor: "9".repeat(40) },
              },
              {
                id: "unsafe_safe_int",
                name: "Oversized Safe Int",
                sku: "BIG",
                availability: { status: "in-stock", listable: true, sellable: true },
                price: { currency: "USD", minor: "9007199254740993" },
              },
              {
                id: "mug",
                name: "Mug",
                sku: "MUG",
                availability: { status: "in-stock", listable: true, sellable: true },
                price: { currency: "USD", minor: "1800" },
              },
            ],
          },
        }),
      },
    });
    expect(products.map((product) => product.id)).toEqual(["mug"]);
  });

  it("continues cursor pagination monotonically when the cursor row is deleted or stops matching the filter", async () => {
    const storage = createMemoryCatalogStorage();
    await storage.put("d", probe("d", "active"));
    await storage.put("b", probe("b", "active"));
    await storage.put("a", probe("a", "active"));
    await storage.put("c", probe("c", "active"));

    // Standard page boundary check.
    const first = await storage.query({ limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(first.hasMore).toBe(true);
    expect(first.cursor).toBe("b");

    // Cursor row "b" stops matching the active filter before page 2 is fetched.
    await storage.put("b", probe("b", "retired"));
    const afterFilterChange = await storage.query({ where: { name: "active" }, limit: 1, cursor: first.cursor });
    expect(afterFilterChange.items.map((item) => item.id)).toEqual(["c"]);
    expect(afterFilterChange.hasMore).toBe(true);
    expect(afterFilterChange.cursor).toBe("c");

    // Cursor row "c" is deleted completely before page 3 is fetched.
    await storage.delete("c");
    const afterDelete = await storage.query({ where: { name: "active" }, limit: 2, cursor: afterFilterChange.cursor });
    expect(afterDelete.items.map((item) => item.id)).toEqual(["d"]);
    expect(afterDelete.hasMore).toBe(false);
    expect(afterDelete.cursor).toBeUndefined();
  });
});
