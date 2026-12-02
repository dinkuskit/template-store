/**
 * The playground's pretend DinkusKit.com (GrillTrack playground-pretend-connected-20261022).
 *
 * Payments and Ship run their released builds inside the playground store and
 * make the same calls they make on a real store. This answers the ones meant
 * for DinkusKit.com, Payments and Ship inside the playground Worker, so Connect
 * finishes, Payments shows Stripe test mode ready and Ship makes practice
 * labels, and none of it reaches dinkuskit.com. Each answer is signed with a
 * key only this playground uses; anything not made here goes out unchanged,
 * which keeps the playground's own test checkout on the real Payments service.
 */
import { OptionsRepository, PluginStorageRepository } from "emdash";
import { getRequestContext } from "emdash/request-context";
import { CHECKOUT_PRICING_SCHEMA } from "@dinkuskit/commerce/features/checkout";
import { getStorePass, isCheckoutEnabled, playgroundCheckoutConfigured, readPaymentsConfig, readStripeAccount } from "../playground-checkout/index.js";
import { checkoutVisitorReady, PAYMENTS_PLAYGROUND_BINDING_REF, playgroundPaymentsFetch } from "../playground-checkout/payments-port.js";
import { PLAYGROUND_FLAT_RATE_SHIPPING } from "../playground/flat-rate-shipping.js";
import { PLAYGROUND_INSTALLED_PLUGIN_IDS } from "./registry-plugins.mjs";

export const STAND_IN_KID = "dinkuskit-playground-stand-in";
export const PLAYGROUND_SITE_ID = "playground";
const DINKUSKIT_ORIGIN = "https://dinkuskit.com";
const ISSUER = "https://dinkuskit.com/account";
const CONNECT_URL = "https://dinkuskit.com/api/store-connections";
const STORE_PASSES_URL = "https://dinkuskit.com/api/store-passes";
const COMMERCE_SETTINGS_PATH = "/api/commerce-settings";
const JWKS_URL = "https://dinkuskit.com/account/.well-known/jwks.json";
const PAYMENTS_ORIGIN = "https://payments.dinkuskit.com";
const SHIP_ORIGIN = "https://ship.dinkuskit.com";
const PASS_SECONDS = 300;
const CONNECT_MS = 5 * 60_000;
/** Pretend connections and passes all name one owner. */
const OWNER = "playground-owner";

/** What each plugin's Connect is for, and the passes its key may get. */
const SERVICES = {
  "dinkus-payments-emdash": {
    service: "payments",
    connectAudience: "dinkus-payments",
    passes: [["payments:checkout", "dinkus-payments"]],
  },
  "dinkus-ship-emdash": {
    service: "ship",
    connectAudience: "dinkus-ship",
    passes: [["ship:admin", "dinkus-ship"]],
  },
  "dinkus-commerce-emdash": {
    service: "commerce",
    connectAudience: "dinkuskit",
    passes: [["commerce:settings", "dinkuskit"], ["payments:checkout", "dinkus-payments"]],
  },
} as const satisfies Record<string, { service: string; connectAudience: string; passes: readonly (readonly [string, string])[] }>;
type ClientId = keyof typeof SERVICES;

function isClientId(value: unknown): value is ClientId {
  return typeof value === "string" && Object.hasOwn(SERVICES, value);
}

const encoder = new TextEncoder();
const fatalUtf8 = new TextDecoder("utf-8", { fatal: true });
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const random = (size: number) => base64url(crypto.getRandomValues(new Uint8Array(size)));
const sha256 = async (value: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Synchronous FIPS 180-4 SHA-256 for deterministic local stand-in store key classification without async yields. */
function sha256Sync(value: string): Uint8Array {
  const msg = encoder.encode(value);
  const bitLen = msg.length * 8;
  const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false); outView.setUint32(4, h1, false); outView.setUint32(8, h2, false); outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false); outView.setUint32(20, h5, false); outView.setUint32(24, h6, false); outView.setUint32(28, h7, false);
  return out;
}

function standInStoreKeySync(clientId: ClientId): string {
  return `dk_store_${base64url(sha256Sync(`dinkuskit-playground-stand-in:key:${clientId}`))}`;
}

const STAND_IN_STORE_KEYS = new Map<string, ClientId>(
  (Object.keys(SERVICES) as ClientId[]).map((clientId) => [standInStoreKeySync(clientId), clientId]),
);

/** The store key Connect hands a plugin: a fixed pretend key per plugin, never a real DinkusKit.com key. */
export async function standInStoreKey(clientId: ClientId): Promise<string> {
  return standInStoreKeySync(clientId);
}

// ---------------------------------------------------------------------------
// Signing. Every Worker isolate derives the same P-256 key from a fixed public
// seed, so a token one isolate signs is accepted by every other. Only this
// playground's own plugins are ever told to trust it.

let signingKey: Promise<{ privateKey: CryptoKey; publicKey: CryptoKey; jwk: JsonWebKey }> | undefined;

function key() {
  signingKey ??= (async () => {
    const d = await sha256("dinkuskit-playground-stand-in:signing-key");
    // PKCS #8 for a P-256 private key without its public half; the runtime derives it.
    const prefix = [0x30, 0x41, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
      0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x27, 0x30, 0x25, 0x02, 0x01, 0x01, 0x04, 0x20];
    const pkcs8 = new Uint8Array([...prefix, ...d]);
    const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
    const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", privateKey) as JsonWebKey;
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      { kty, crv, x, y },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return { privateKey, publicKey, jwk: { kty, crv, x, y, kid: STAND_IN_KID, alg: "ES256", use: "sig" } as JsonWebKey };
  })();
  return signingKey;
}

async function sign(claims: Record<string, unknown>): Promise<string> {
  const { privateKey } = await key();
  const head = base64url(encoder.encode(JSON.stringify({ alg: "ES256", typ: "JWT", kid: STAND_IN_KID })));
  const body = base64url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, encoder.encode(`${head}.${body}`));
  return `${head}.${body}.${base64url(new Uint8Array(signature))}`;
}

function token(audience: string, scope: string) {
  const now = Math.floor(Date.now() / 1000);
  return sign({ iss: ISSUER, aud: audience, sub: OWNER, site_id: PLAYGROUND_SITE_ID, scope, iat: now, exp: now + PASS_SECONDS });
}

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function bytesFromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(value.length + ((4 - (value.length % 4)) % 4), "=");
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

type StandInGateRequirement = Readonly<{
  audience: string;
  scopes: readonly string[];
}>;

const COMMERCE_SETTINGS_GATE: StandInGateRequirement = { audience: "dinkuskit", scopes: ["commerce:settings"] };
const PAYMENTS_GATE: StandInGateRequirement = { audience: "dinkus-payments", scopes: ["payments:admin", "payments:checkout"] };
const SHIP_GATE: StandInGateRequirement = { audience: "dinkus-ship", scopes: ["ship:admin"] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type AuthClassification = Readonly<{
  hasStandInJwt: boolean;
  hasStandInKey: boolean;
  exactStandInKeyClientId: ClientId | null;
  exactSingleBearer: boolean;
  singleToken: string | null;
}>;

function decodeStandInHeader(token: string): Record<string, unknown> | null {
  const firstSegment = token.split(".", 1)[0];
  if (!firstSegment) return null;
  const headBytes = bytesFromBase64Url(firstSegment);
  if (!headBytes) return null;
  try {
    const head: unknown = JSON.parse(fatalUtf8.decode(headBytes));
    return isPlainObject(head) && head.kid === STAND_IN_KID ? head : null;
  } catch {
    return null;
  }
}

/**
 * Synchronously inspects EVERY maximal base64url/key token inside `Authorization`
 * (splitting on all non-`[A-Za-z0-9_-]` delimiters including quotes, commas, semicolons, and `=`)
 * so a combined, quoted, or malformed header carrying either a STAND_IN_KID JWT or a local stand-in
 * store key is always classified locally before an async boundary or realFetch call.
 */
function classifyAuthorization(authorization: string | null): AuthClassification {
  if (!authorization) {
    return {
      hasStandInJwt: false,
      hasStandInKey: false,
      exactStandInKeyClientId: null,
      exactSingleBearer: false,
      singleToken: null,
    };
  }
  let hasStandInJwt = false;
  let hasStandInKey = false;
  for (const part of authorization.split(/[^A-Za-z0-9_-]+/u)) {
    if (!part) continue;
    if (!hasStandInKey && STAND_IN_STORE_KEYS.has(part)) hasStandInKey = true;
    if (!hasStandInJwt && decodeStandInHeader(part)) hasStandInJwt = true;
    if (hasStandInJwt && hasStandInKey) break;
  }
  const trimmed = authorization.trim();
  const exactMatch = !trimmed.includes(",") ? /^Bearer\s+(\S+)$/iu.exec(trimmed) : null;
  const singleToken = exactMatch ? exactMatch[1]! : null;
  const exactStandInKeyClientId = singleToken !== null ? (STAND_IN_STORE_KEYS.get(singleToken) ?? null) : null;
  return {
    hasStandInJwt,
    hasStandInKey,
    exactStandInKeyClientId,
    exactSingleBearer: exactMatch !== null,
    singleToken,
  };
}

/**
 * Verifies a local STAND_IN_KID bearer against this playground's P-256 key and the target gate's claims.
 * Only called after `classifyAuthorization` has identified a STAND_IN_KID token.
 */
async function verifyStandInBearer(authInfo: AuthClassification, expected: StandInGateRequirement): Promise<"valid" | "rejected"> {
  if (!authInfo.exactSingleBearer || !authInfo.singleToken || authInfo.hasStandInKey) return "rejected";
  const head = decodeStandInHeader(authInfo.singleToken);
  if (!head) return "rejected";
  const parts = authInfo.singleToken.split(".");
  if (parts.length !== 3 || !parts[1] || !parts[2]) return "rejected";
  if (head.alg !== "ES256" || (head.typ !== undefined && head.typ !== "JWT")) return "rejected";
  const payloadBytes = bytesFromBase64Url(parts[1]);
  const signature = bytesFromBase64Url(parts[2]);
  if (!payloadBytes || !signature) return "rejected";
  let verified: boolean;
  try {
    const { publicKey } = await key();
    verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      arrayBufferOf(signature),
      arrayBufferOf(encoder.encode(`${parts[0]}.${parts[1]}`)),
    );
  } catch {
    return "rejected";
  }
  if (!verified) return "rejected";
  try {
    const claims: unknown = JSON.parse(fatalUtf8.decode(payloadBytes));
    if (!isPlainObject(claims)) return "rejected";
    const now = Date.now() / 1000;
    if (claims.iss !== ISSUER) return "rejected";
    if (claims.site_id !== PLAYGROUND_SITE_ID) return "rejected";
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= now) return "rejected";
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf) || claims.nbf > now)) {
      return "rejected";
    }
    if (claims.aud !== expected.audience) return "rejected";
    if (typeof claims.scope !== "string" || !expected.scopes.includes(claims.scope)) return "rejected";
    return "valid";
  } catch {
    return "rejected";
  }
}

// ---------------------------------------------------------------------------
// DinkusKit.com: Connect, the store keys' passes, and the key that signs them.

async function readJson(snap: RequestMeta, localBody: LocalBodySnapshot): Promise<Record<string, unknown>> {
  if (snap.signal?.aborted) {
    releaseLocalReader(localBody, true);
    return {};
  }
  if (localBody.oversized || localBody.unavailable || hasOversizedContentLength(snap.headers, MAX_PAYMENTS_REQUEST_BYTES)) {
    releaseLocalReader(localBody, false);
    return {};
  }
  try {
    let text: string | null = null;
    if (typeof localBody.body === "string") {
      releaseLocalReader(localBody, false);
      if (!exceedsUtf8Bytes(localBody.body, MAX_PAYMENTS_REQUEST_BYTES)) text = localBody.body;
    } else if (localBody.body instanceof Uint8Array) {
      releaseLocalReader(localBody, false);
      if (localBody.body.byteLength <= MAX_PAYMENTS_REQUEST_BYTES) text = fatalUtf8.decode(localBody.body);
    } else if (localBody.body instanceof URLSearchParams) {
      releaseLocalReader(localBody, false);
      if (!urlSearchParamsExceedBytes(localBody.body, MAX_PAYMENTS_REQUEST_BYTES)) {
        text = localBody.body.toString();
      }
    } else if (localBody.body instanceof Blob) {
      releaseLocalReader(localBody, false);
      if (localBody.body.size <= MAX_PAYMENTS_REQUEST_BYTES) {
        text = await readBoundedReaderText(localBody.body.stream().getReader(), MAX_PAYMENTS_REQUEST_BYTES, snap.signal);
      }
    } else if (localBody.lockedReader) {
      text = await readBoundedReaderText(localBody.lockedReader, MAX_PAYMENTS_REQUEST_BYTES, snap.signal);
    }
    if (!text) return {};
    const value: unknown = JSON.parse(text);
    return isPlainObject(value) ? value : {};
  } catch {
    return {};
  }
}

async function connect(snap: RequestMeta, localBody: LocalBodySnapshot): Promise<Response> {
  try {
    if (snap.signal?.aborted) {
      releaseLocalReader(localBody, true);
      return json({ error: "temporarily_unavailable" }, 503);
    }
    const body = await readJson(snap, localBody);
    if (snap.signal?.aborted) {
      releaseLocalReader(localBody, true);
      return json({ error: "temporarily_unavailable" }, 503);
    }
    if (!isClientId(body.client_id)) return json({ error: "invalid_request" }, 400);
    const client = SERVICES[body.client_id];
    if (body.service !== client.service || body.protocol_version !== 2) return json({ error: "invalid_request" }, 400);
    const connectionId = random(18);
    return json({
      protocol_version: 2,
      site_id: PLAYGROUND_SITE_ID,
      connection_id: connectionId,
      challenge: random(32),
      expires_at: Date.now() + CONNECT_MS,
      interval: 1,
      verification_uri: `https://dinkuskit.com/account/connect?connection_id=${encodeURIComponent(connectionId)}`,
    });
  } finally {
    releaseLocalReader(localBody, Boolean(snap.signal?.aborted));
  }
}

/** The business owner's Approve is pretend: the first check after Connect finds it approved. */
async function connectToken(snap: RequestMeta, localBody: LocalBodySnapshot): Promise<Response> {
  try {
    if (snap.signal?.aborted) {
      releaseLocalReader(localBody, true);
      return json({ error: "temporarily_unavailable" }, 503);
    }
    const body = await readJson(snap, localBody);
    if (snap.signal?.aborted) {
      releaseLocalReader(localBody, true);
      return json({ error: "temporarily_unavailable" }, 503);
    }
    if (!isClientId(body.client_id) || typeof body.connection_id !== "string" || typeof body.code_verifier !== "string") {
      return json({ error: "invalid_request" }, 400);
    }
    const clientId = body.client_id;
    const client = SERVICES[clientId];
    await recordConnected(client.service);
    if (snap.signal?.aborted) {
      return json({ error: "temporarily_unavailable" }, 503);
    }
    const accessToken = await token(client.connectAudience, `${client.service}:admin`);
    if (snap.signal?.aborted) {
      return json({ error: "temporarily_unavailable" }, 503);
    }
    return json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: PASS_SECONDS,
      site_id: PLAYGROUND_SITE_ID,
      store_key: standInStoreKeySync(clientId),
    });
  } finally {
    releaseLocalReader(localBody, Boolean(snap.signal?.aborted));
  }
}

/** Seconds a real pass has left, from its own exp claim; 0 when unreadable. */
function passSecondsLeft(pass: string): number {
  try {
    const claims = JSON.parse(atob(pass.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { exp?: unknown };
    return typeof claims.exp === "number" ? Math.max(0, Math.floor(claims.exp - Date.now() / 1000)) : 0;
  } catch {
    return 0;
  }
}

async function storePass(clientId: ClientId, snap: RequestMeta, localBody: LocalBodySnapshot, env: Record<string, unknown>): Promise<Response> {
  try {
    if (snap.signal?.aborted) {
      releaseLocalReader(localBody, true);
      return json({ error: "temporarily_unavailable" }, 503);
    }
    const body = await readJson(snap, localBody);
    if (snap.signal?.aborted) {
      releaseLocalReader(localBody, true);
      return json({ error: "temporarily_unavailable" }, 503);
    }
    if (body.site_id !== PLAYGROUND_SITE_ID) return json({ error: "site_mismatch" }, 403);
    const allowed = SERVICES[clientId].passes.some(([scope, audience]) => scope === body.scope && audience === body.audience);
    if (!allowed) return json({ error: "service_not_enabled" }, 403);
    // Commerce's checkout pass goes to the real Payments service, which accepts only real passes: it is the
    // pass the playground's own checkout key gets from the real DinkusKit.com, as the playground's checkout
    // always used (site "playground", binding "playground", Stripe test mode). Checkout off: no pass.
    if (clientId === "dinkus-commerce-emdash" && body.scope === "payments:checkout") {
      const config = readPaymentsConfig(env);
      if (!playgroundCheckoutConfigured(env) || !config) return json({ error: "service_not_enabled" }, 403);
      const pass = await getStorePass(config);
      if (snap.signal?.aborted || !pass) return json({ error: "temporarily_unavailable" }, 503);
      return json({ access_token: pass, token_type: "Bearer", expires_in: passSecondsLeft(pass) });
    }
    const accessToken = await token(body.audience as string, body.scope as string);
    if (snap.signal?.aborted) return json({ error: "temporarily_unavailable" }, 503);
    return json({ access_token: accessToken, token_type: "Bearer", expires_in: PASS_SECONDS });
  } finally {
    releaseLocalReader(localBody, Boolean(snap.signal?.aborted));
  }
}

// ---------------------------------------------------------------------------
// Set up Commerce at DinkusKit.com: the playground's checkout settings.

/**
 * What a real store's Set up Commerce at DinkusKit.com hands Commerce, for the playground: Stripe TEST checkout
 * through the real Payments service under binding "playground", with the playground's flat-rate shipping. With
 * checkout off (no flag, key, Payments origin, Stripe test account or trusted store origin: the same test the
 * middleware admits checkout by) it is the documented turned-off settings, so Commerce's checkout stays unavailable. The store origin is the one EmDash gives the plugins.
 */
function commerceSettings(env: Record<string, unknown>, origin: string): Response {
  const config = readPaymentsConfig(env), account = readStripeAccount(env);
  if (!playgroundCheckoutConfigured(env) || !config || !account) {
    return json({ schema: "dinkuskit.commerce.registry-checkout/v1", enabled: false });
  }
  return json({
    schema: "dinkuskit.commerce.registry-checkout/v1",
    enabled: true,
    commerceOrigin: origin,
    siteId: PLAYGROUND_SITE_ID,
    paymentsOrigin: config.baseUrl,
    bindingRef: PAYMENTS_PLAYGROUND_BINDING_REF,
    providerId: "stripe",
    stripeAccountId: account,
    mode: "test",
    pricingSchema: CHECKOUT_PRICING_SCHEMA,
    issuer: ISSUER,
    audience: "dinkus-payments",
    shipping: structuredClone(PLAYGROUND_FLAT_RATE_SHIPPING),
  });
}

const MAX_PAYMENTS_REQUEST_BYTES = 128 * 1024;
const MAX_EMPTY_STREAM_CHUNKS = 64;

function hasBearerAuth(authorization: string | null): boolean {
  return authorization !== null && /^Bearer\s+\S+$/iu.test(authorization.trim());
}

/** Checks whether the UTF-8 encoding of `value` exceeds `limit` bytes without allocating the encoded buffer. */
function exceedsUtf8Bytes(value: string, limit: number): boolean {
  if (value.length > limit) return true;
  if (value.length * 3 <= limit) return false;
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > limit) return true;
  }
  return false;
}

function hasOversizedContentLength(headers: Headers, limit: number): boolean {
  const declared = headers.get("content-length");
  if (declared === null) return false;
  const trimmed = declared.trim();
  return !/^\d+$/u.test(trimmed) || Number(trimmed) > limit;
}

/**
 * Reads an already-acquired byte stream reader up to `limit` bytes directly (no tee/clone) so abort
 * or overflow cancels the upstream producer directly. Copies each chunk immediately into a bounded
 * buffer (preventing buffer-reuse corruption or oversized backing-buffer retention), uses a single
 * abort listener, caps zero-length chunks, and decodes strictly as fatal UTF-8.
 */
async function readBoundedReaderText(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  signal: AbortSignal | null | undefined,
): Promise<string | null> {
  if (signal?.aborted) {
    reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // Ignore if reader lock cannot be released while cancellation settles.
    }
    return null;
  }
  let buffer = new Uint8Array(Math.min(limit, 4096));
  let size = 0;
  let emptyChunks = 0;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  try {
    while (true) {
      if (aborted || signal?.aborted) return null;
      const next = await reader.read();
      if (aborted || signal?.aborted) return null;
      if (next.done) break;
      if (!(next.value instanceof Uint8Array)) {
        reader.cancel().catch(() => {});
        return null;
      }
      if (next.value.byteLength === 0) {
        emptyChunks += 1;
        if (emptyChunks > MAX_EMPTY_STREAM_CHUNKS) {
          reader.cancel().catch(() => {});
          return null;
        }
        continue;
      }
      const needed = size + next.value.byteLength;
      if (needed > limit) {
        reader.cancel().catch(() => {});
        return null;
      }
      if (needed > buffer.byteLength) {
        const nextCapacity = Math.min(limit, Math.max(needed, buffer.byteLength * 2));
        const grown = new Uint8Array(nextCapacity);
        grown.set(buffer.subarray(0, size));
        buffer = grown;
      }
      buffer.set(next.value, size);
      size = needed;
    }
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore if reader lock cannot be released while a cancelled read settles.
    }
  }
  try {
    return fatalUtf8.decode(buffer.subarray(0, size));
  } catch {
    return null;
  }
}

function releaseLocalReader(localBody: LocalBodySnapshot, cancel: boolean): void {
  const reader = localBody.lockedReader;
  if (!reader) return;
  if (cancel) reader.cancel().catch(() => {});
  try {
    reader.releaseLock();
  } catch {
    // Ignore if reader lock cannot be released while cancellation settles.
  }
}

function cancelUndisturbedBodyStream(input: RequestInfo | URL, snap: RequestMeta): void {
  if (snap.rawBody instanceof ReadableStream) {
    const reader = lockUndisturbedStream(snap.href, snap.rawBody as ReadableStream<Uint8Array>);
    if (reader) {
      reader.cancel().catch(() => {});
      try {
        reader.releaseLock();
      } catch {
        // Ignore if reader lock cannot be released while cancellation settles.
      }
    }
    return;
  }
  if ((snap.rawBody === undefined || snap.rawBody === null) && input instanceof Request && !input.bodyUsed && input.body) {
    const reader = lockUndisturbedStream(snap.href, input.body);
    if (reader) {
      reader.cancel().catch(() => {});
      try {
        reader.releaseLock();
      } catch {
        // Ignore if reader lock cannot be released while cancellation settles.
      }
    }
  }
}

/**
 * Commerce's own calls to the real Payments service (they carry a real pass) pass through the playground's
 * checkout guard: the playground tenant answers session and lookup only, Commerce's binding check is
 * answered with the fixed playground binding, and each attempt is bound to the visitor that started it.
 * All checkout, origin, auth, method, route, visitor, and Content-Length guards run synchronously before a body is read or copied.
 */
async function guardedPayments(
  realFetch: typeof fetch,
  env: Record<string, unknown>,
  input: RequestInfo | URL,
  snap: RequestMeta,
): Promise<Response> {
  const unavailable = () => json({ error: { code: "UNAVAILABLE", message: "Playground checkout is unavailable." } }, 503);
  if (snap.signal?.aborted) {
    cancelUndisturbedBodyStream(input, snap);
    return unavailable();
  }
  const config = readPaymentsConfig(env);
  const account = readStripeAccount(env);
  if (!isCheckoutEnabled(env) || !config || !account) return unavailable();
  if (snap.url.origin !== config.baseUrl) return unavailable();
  if (!hasBearerAuth(snap.authorization)) return unavailable();

  const isBinding = snap.url.pathname === "/v1/checkout-binding" || snap.url.pathname === "/v1/existing-binding";
  if (isBinding) {
    if (snap.method !== "GET" || snap.url.searchParams.get("bindingRef") !== PAYMENTS_PLAYGROUND_BINDING_REF) return unavailable();
    try {
      return await playgroundPaymentsFetch(env, { fetchImpl: realFetch })(
        snap.href,
        initFromMeta(snap, undefined),
      );
    } catch {
      return unavailable();
    }
  }

  const isSessionOrLookup = snap.url.pathname === "/v1/checkout/session" || snap.url.pathname === "/v1/checkout/lookup";
  if (!isSessionOrLookup || snap.method !== "POST") return unavailable();
  if (!checkoutVisitorReady(snap.url.pathname)) return unavailable();
  if (hasOversizedContentLength(snap.headers, MAX_PAYMENTS_REQUEST_BYTES)) return unavailable();

  // Synchronously validate and read/lock the body before the first async boundary (zero allocation for rejected/FormData bodies).
  let bodyText: string;
  const rawBody = snap.rawBody;
  if (typeof rawBody === "string") {
    if (exceedsUtf8Bytes(rawBody, MAX_PAYMENTS_REQUEST_BYTES)) return unavailable();
    bodyText = rawBody;
  } else if (rawBody instanceof ArrayBuffer || ArrayBuffer.isView(rawBody)) {
    if (rawBody.byteLength > MAX_PAYMENTS_REQUEST_BYTES) return unavailable();
    try {
      bodyText = fatalUtf8.decode(
        rawBody instanceof ArrayBuffer
          ? new Uint8Array(rawBody)
          : new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength),
      );
    } catch {
      return unavailable();
    }
  } else if (rawBody instanceof URLSearchParams) {
    if (urlSearchParamsExceedBytes(rawBody, MAX_PAYMENTS_REQUEST_BYTES)) return unavailable();
    bodyText = rawBody.toString();
  } else if (rawBody instanceof Blob) {
    if (rawBody.size > MAX_PAYMENTS_REQUEST_BYTES) return unavailable();
    const text = await readBoundedReaderText(rawBody.stream().getReader(), MAX_PAYMENTS_REQUEST_BYTES, snap.signal).catch(() => null);
    if (text === null) return unavailable();
    bodyText = text;
  } else if (rawBody instanceof ReadableStream) {
    const reader = lockUndisturbedStream(snap.href, rawBody as ReadableStream<Uint8Array>);
    if (!reader) return unavailable();
    const text = await readBoundedReaderText(reader, MAX_PAYMENTS_REQUEST_BYTES, snap.signal).catch(() => null);
    if (text === null) return unavailable();
    bodyText = text;
  } else if (rawBody === undefined || rawBody === null) {
    if (!(input instanceof Request) || input.bodyUsed) return unavailable();
    if (input.body) {
      const reader = lockUndisturbedStream(snap.href, input.body);
      if (!reader) return unavailable();
      const text = await readBoundedReaderText(reader, MAX_PAYMENTS_REQUEST_BYTES, snap.signal).catch(() => null);
      if (text === null) return unavailable();
      bodyText = text;
    } else {
      bodyText = "";
    }
  } else {
    return unavailable();
  }

  const outboundInit = initFromMeta(snap, bodyText);
  (outboundInit.headers as Headers).delete("content-length");
  delete (outboundInit as RequestInitWithDuplex).duplex;
  try {
    return await playgroundPaymentsFetch(env, { fetchImpl: realFetch })(snap.href, outboundInit);
  } catch {
    return unavailable();
  }
}

// ---------------------------------------------------------------------------
// Payments: a Stripe account in test mode, ready to take TEST orders.

function payments(path: string, method: string, env: Record<string, unknown>): Response {
  const ready = { state: "ready", mode: "test", bindingRef: PLAYGROUND_SITE_ID };
  if (method === "GET" && path === "/v1/status") {
    return json({ ...ready, connectionEvidence: { provider: "stripe", mode: "test", result: "verified", accountRef: readStripeAccount(env) ?? "acct_playground" } });
  }
  // Set up Stripe: the playground's Stripe test account is already set up.
  if (method === "POST" && path === "/v1/connect") return json(ready);
  // Check provider identity: the Stripe account is the playground's own test account.
  if (method === "GET" && path === "/v1/connect/provider-identity") {
    return json({ result: "match", validTestPrefix: true, httpStatus: 200, at: Date.now() });
  }
  return json({ error: "not_found" }, 404);
}

// ---------------------------------------------------------------------------
// Ship: the store's paid orders, with free practice labels.

/** Commerce's orders, under the id the playground installs it with. */
const COMMERCE = PLAYGROUND_INSTALLED_PLUGIN_IDS.commerce;
/** Where the stand-in keeps each playground store's practice labels. */
export const STAND_IN_STORAGE = { pluginId: "dinkuskit-playground", labels: "labels" } as const;
const STAND_IN = STAND_IN_STORAGE.pluginId;

/** The store option that says when a plugin's pretend Connect finished, so the tour can tick it off. */
export const standInConnectedOption = (service: string) => `plugin:${STAND_IN}:connected:${service}`;

async function recordConnected(service: string): Promise<void> {
  const db = getRequestContext()?.db as Db | undefined;
  if (!db) return;
  const options = new OptionsRepository(db as ConstructorParameters<typeof OptionsRepository>[0]);
  if ((await options.get(standInConnectedOption(service))) === null) await options.set(standInConnectedOption(service), new Date().toISOString());
}
const LABEL_WEIGHT_OZ = 8;
export const BOXES = [
  { boxId: "small", name: "Small box", lengthIn: 9, widthIn: 6, heightIn: 3, weightOz: 4 },
  { boxId: "medium", name: "Medium box", lengthIn: 12, widthIn: 10, heightIn: 6, weightOz: 8 },
];
// Practice labels only: TEST orders, and no Pitney Bowes account in the playground.
const SHIP_SETTINGS = { shipFrom: true, boxes: BOXES, postageConnected: false, testSandbox: false };

type Db = ConstructorParameters<typeof PluginStorageRepository>[0];
interface CommerceOrder {
  paidOrder: {
    orderId: string; mode?: string;
    lines: readonly { name: string; quantity: number }[];
    contactSnapshot?: { contact?: { delivery?: Address } };
  };
  number?: number; revision?: number; delivery?: Address;
  completed?: { at: string; carrier?: string; tracking?: string };
}
interface Address { name: string; line1: string; line2?: string; city: string; region?: string; postalCode: string; country: string }
export interface Label {
  labelId: string; orderId: string; version: number; test: boolean; service: "GA" | "PM" | "EM";
  box: (typeof BOXES)[number]; weightOz: number; carrier: string; tracking: string; status: "bought" | "cancelled";
  createdAt: string; cancelledAt: string | null; practice: boolean; priceCents: number | null; refund: string | null; delivery: null;
}

class ShipError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function storage(db: Db) {
  return {
    orders: new PluginStorageRepository<CommerceOrder>(db, COMMERCE, "orders", []),
    labels: new PluginStorageRepository<Label>(db, STAND_IN, "labels", []),
  };
}

async function allOrders(store: ReturnType<typeof storage>): Promise<{ id: string; data: CommerceOrder }[]> {
  const found: { id: string; data: CommerceOrder }[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const result = await store.orders.query({ limit: 100, ...(cursor ? { cursor } : {}) });
    found.push(...result.items);
    cursor = result.cursor;
    if (!cursor) break;
  }
  return found;
}

async function labelsFor(store: ReturnType<typeof storage>, orderId: string): Promise<Label[]> {
  const result = await store.labels.query({ limit: 100 });
  return result.items.map(item => item.data).filter(label => label.orderId === orderId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function shipOrder(record: CommerceOrder, labels: Label[]) {
  const address = record.delivery ?? record.paidOrder.contactSnapshot?.contact?.delivery;
  const lines = record.paidOrder.lines.map(line => ({ name: line.name, quantity: line.quantity, weightOz: LABEL_WEIGHT_OZ }));
  return {
    orderId: record.paidOrder.orderId,
    number: record.number ?? null,
    version: record.revision ?? 1,
    status: record.completed ? "completed" as const : "processing" as const,
    test: record.paidOrder.mode !== "live",
    shipTo: address
      ? { name: address.name, lines: [address.line1, ...(address.line2 ? [address.line2] : [])], city: address.city, region: address.region ?? "", postalCode: address.postalCode }
      : { name: "", lines: [], city: "", region: "", postalCode: "" },
    addressProblem: address ? (address.country === "US" ? null : "Ship labels go to US addresses only.") : "This order has no shipping address.",
    lines,
    itemsWeightOz: lines.reduce((sum, line) => sum + line.quantity * LABEL_WEIGHT_OZ, 0),
    label: labels.find(label => label.status === "bought") ?? null,
    labels,
  };
}

async function findOrder(store: ReturnType<typeof storage>, orderId: string) {
  const entry = (await allOrders(store)).find(item => item.data.paidOrder?.orderId === orderId);
  if (!entry) throw new ShipError(404, "NOT_FOUND", "Ship has no such order for this store.");
  return entry;
}

async function ship(path: string, method: string, snap: RequestMeta, localBody: LocalBodySnapshot, requestOrigin: string): Promise<Response> {
  try {
    if (snap.signal?.aborted) {
      releaseLocalReader(localBody, true);
      return json({ error: { code: "INTERNAL", message: "aborted" } }, 503);
    }
    const db = getRequestContext()?.db as Db | undefined;
    if (!db) return json({ error: { code: "INTERNAL", message: "unavailable" } }, 503);
    const store = storage(db);
    if (method === "GET" && path === "/v1/admin/orders") {
      const orders = await Promise.all((await allOrders(store)).map(async ({ data }) => shipOrder(data, await labelsFor(store, data.paidOrder.orderId))));
      orders.sort((a, b) => (a.status === b.status ? (b.number ?? 0) - (a.number ?? 0) : a.status === "processing" ? -1 : 1));
      return json({
        orders: orders.map(order => ({
          orderId: order.orderId, number: order.number, version: order.version, status: order.status, test: order.test,
          shipTo: order.shipTo, addressProblem: order.addressProblem,
          items: order.lines.map(line => `${line.quantity} × ${line.name}`).join(", "),
          itemCount: order.lines.reduce((sum, line) => sum + line.quantity, 0),
          labelStatus: order.label ? "bought" : order.labels[0]?.status ?? null,
          delivery: null,
        })),
        settings: SHIP_SETTINGS,
        open: null,
      });
    }
    const orderMatch = /^\/v1\/admin\/orders\/([^/]+)(\/prices|\/labels)?$/.exec(path);
    if (orderMatch) {
      const orderId = decodeURIComponent(orderMatch[1]!);
      const { id, data } = await findOrder(store, orderId);
      const current = shipOrder(data, await labelsFor(store, orderId));
      if (method === "GET" && !orderMatch[2]) return json({ order: current, settings: SHIP_SETTINGS });
      // A practice label asks Pitney Bowes nothing, so there are no prices.
      if (method === "POST" && orderMatch[2] === "/prices") return json({ prices: {} });
      if (method === "POST" && orderMatch[2] === "/labels") {
        const request = await readJson(snap, localBody);
        if (snap.signal?.aborted) {
          releaseLocalReader(localBody, true);
          return json({ error: { code: "INTERNAL", message: "aborted" } }, 503);
        }
        if (request.version !== current.version) throw new ShipError(409, "STALE", "This order changed. Open it again.");
        if (current.label) throw new ShipError(409, "LABEL_EXISTS", "This order already has a label. Cancel it to make another.");
        if (current.addressProblem) throw new ShipError(409, "ADDRESS", current.addressProblem);
        const box = BOXES.find(candidate => candidate.boxId === request.boxId);
        const weightOz = Number(request.weightOz);
        if (!box || !Number.isFinite(weightOz) || weightOz < 0.1 || weightOz > 1120) throw new ShipError(400, "INVALID", "Pick a box and a weight from 0.1 to 1120 oz.");
        const service = request.service === "PM" || request.service === "EM" ? request.service : "GA";
        const at = new Date().toISOString();
        const tracking = `TEST${Array.from(crypto.getRandomValues(new Uint8Array(9)), byte => String(byte % 10)).join("")}`;
        const label: Label = {
          labelId: `practice_${random(9)}`, orderId, version: current.version, test: true, service, box, weightOz,
          carrier: "USPS", tracking, status: "bought", createdAt: at, cancelledAt: null, practice: true, priceCents: null, refund: null, delivery: null,
        };
        await store.labels.put(label.labelId, label);
        // As on a real store, a label marks the order Completed (shipped) in Commerce.
        await store.orders.put(id, { ...data, revision: current.version + 1, completed: { at, carrier: "USPS", tracking } });
        return json({ label });
      }
    }
    const labelMatch = /^\/v1\/admin\/labels\/([^/]+)\/(cancel|print-link)$/.exec(path);
    if (method === "POST" && labelMatch) {
      const labelId = decodeURIComponent(labelMatch[1]!);
      const label = await store.labels.get(labelId);
      if (!label) throw new ShipError(404, "NOT_FOUND", "Ship has no such label for this store.");
      if (labelMatch[2] === "print-link") {
        return json({ url: `${requestOrigin}/playground-practice-label.pdf`, expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() });
      }
      if (label.status === "cancelled") return json({ labelId, refund: null });
      await store.labels.put(labelId, { ...label, status: "cancelled", cancelledAt: new Date().toISOString() });
      const { id, data } = await findOrder(store, label.orderId);
      if (data.completed?.tracking === label.tracking) {
        const { completed: _completed, ...reopened } = data;
        await store.orders.put(id, { ...reopened, revision: (data.revision ?? 1) + 1 });
      }
      return json({ labelId, refund: null });
    }
    return json({ error: { code: "NOT_FOUND", message: "Ship has no such page." } }, 404);
  } catch (error) {
    if (error instanceof ShipError) return json({ error: { code: error.code, message: error.message } }, error.status);
    return json({ error: { code: "INTERNAL", message: "unavailable" } }, 500);
  } finally {
    releaseLocalReader(localBody, Boolean(snap.signal?.aborted));
  }
}

// ---------------------------------------------------------------------------

type RequestInitWithDuplex = RequestInit & { duplex?: "half" };

type RequestMeta = Readonly<{
  url: URL;
  origin: string;
  href: string;
  canonicalHref: string;
  method: string;
  headers: Headers;
  authorization: string | null;
  authInfo: AuthClassification;
  signal: AbortSignal | null | undefined;
  redirect: RequestRedirect | undefined;
  credentials: RequestCredentials | undefined;
  mode: RequestMode | undefined;
  integrity: string | undefined;
  referrer: string | undefined;
  referrerPolicy: ReferrerPolicy | undefined;
  keepalive: boolean | undefined;
  cache: RequestCache | undefined;
  duplex: "half" | undefined;
  rawBody: BodyInit | null | undefined;
}>;

type LocalBodySnapshot = Readonly<{
  body: BodyInit | null | undefined;
  oversized: boolean;
  unavailable: boolean;
  lockedReader: ReadableStreamDefaultReader<Uint8Array> | null;
}>;

/** Exact application/x-www-form-urlencoded encoded UTF-8 byte count without allocating a serialized string. */
function encodedFormPartBytes(value: string, remaining: number): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code === 0x20 || code === 0x2a || code === 0x2d || code === 0x2e || code === 0x5f ||
      (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
    ) {
      bytes += 1;
    } else if (code <= 0x7f) {
      bytes += 3;
    } else if (code <= 0x7ff) {
      bytes += 6;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 12;
        index += 1;
      } else {
        bytes += 9;
      }
    } else {
      bytes += 9;
    }
    if (bytes > remaining) return bytes;
  }
  return bytes;
}

function urlSearchParamsExceedBytes(params: URLSearchParams, limit: number): boolean {
  let total = 0;
  let first = true;
  for (const [entryKey, entryValue] of params.entries()) {
    // Each pair contributes '=' (1 byte) plus '&' (1 byte) between pairs.
    total += (first ? 0 : 1) + 1;
    first = false;
    if (total > limit) return true;
    total += encodedFormPartBytes(entryKey, limit - total);
    if (total > limit) return true;
    total += encodedFormPartBytes(entryValue, limit - total);
    if (total > limit) return true;
  }
  return false;
}

/** Verifies a ReadableStream is neither locked nor disturbed (without pulling) and acquires its reader. */
function lockUndisturbedStream(
  href: string,
  stream: ReadableStream<Uint8Array>,
): ReadableStreamDefaultReader<Uint8Array> | null {
  try {
    // Constructing a POST Request throws TypeError synchronously when `stream` is locked or disturbed,
    // without pulling a single byte from an undisturbed stream.
    new Request(href, { method: "POST", body: stream, duplex: "half" } as RequestInit);
    return stream.getReader();
  } catch {
    return null;
  }
}

function canonicalOrigin(url: URL): string {
  if (!url.hostname.endsWith(".")) return url.origin;
  const host = url.hostname.replace(/\.+$/u, "");
  return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`;
}

function extractAuthorization(input: RequestInfo | URL, init: RequestInit | undefined): string | null {
  try {
    return new Headers(init?.headers !== undefined ? init.headers : input instanceof Request ? input.headers : undefined).get("authorization");
  } catch {
    return null;
  }
}

/** Captures immutable request metadata synchronously before routing, with zero body allocation. */
function snapshotMeta(input: RequestInfo | URL, init: RequestInit | undefined): RequestMeta | null {
  const rawHref = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let url: URL;
  try {
    url = new URL(rawHref);
  } catch {
    return null;
  }
  const isRequest = input instanceof Request;
  const origin = canonicalOrigin(url);
  const canonicalHref = url.hostname.endsWith(".") ? `${origin}${url.pathname}${url.search}${url.hash}` : url.href;
  const method = (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
  const headers = new Headers(init?.headers !== undefined ? init.headers : isRequest ? input.headers : undefined);
  const authorization = headers.get("authorization");
  const signal = init?.signal !== undefined ? init.signal : isRequest ? input.signal : undefined;
  const redirect = init?.redirect ?? (isRequest ? input.redirect : undefined);
  const credentials = init?.credentials ?? (isRequest ? input.credentials : undefined);
  const mode = init?.mode ?? (isRequest && input.mode !== "navigate" ? input.mode : undefined);
  const integrity = init?.integrity !== undefined ? init.integrity : isRequest ? (input.integrity || undefined) : undefined;
  const referrer = init?.referrer !== undefined
    ? init.referrer
    : isRequest && input.referrer !== "about:client" ? input.referrer : undefined;
  const referrerPolicy = init?.referrerPolicy !== undefined
    ? init.referrerPolicy
    : isRequest ? (input.referrerPolicy || undefined) : undefined;
  const keepalive = init?.keepalive !== undefined
    ? init.keepalive
    : isRequest && input.keepalive ? true : undefined;
  const cache = init?.cache !== undefined
    ? init.cache
    : isRequest && "cache" in input && input.cache !== undefined && input.cache !== "default" ? input.cache : undefined;
  const duplex = (init as RequestInitWithDuplex | undefined)?.duplex;

  return {
    url,
    origin,
    href: url.href,
    canonicalHref,
    method,
    headers,
    authorization,
    authInfo: classifyAuthorization(authorization),
    signal,
    redirect,
    credentials,
    mode,
    integrity,
    referrer,
    referrerPolicy,
    keepalive,
    cache,
    duplex,
    rawBody: init?.body,
  };
}

/**
 * Synchronously captures a bounded body for a locally-handled route before awaiting auth/async work.
 * Enforces the 128 KiB pre-copy ceiling without copying oversized buffers, FormData, or ignored bodies,
 * and locks undisturbed streams so competing readers cannot steal them and aborts cancel them directly.
 */
function snapshotLocalBody(input: RequestInfo | URL, snap: RequestMeta, needsBody: boolean): LocalBodySnapshot {
  const rawBody = snap.rawBody;
  if (rawBody instanceof ReadableStream) {
    const reader = lockUndisturbedStream(snap.href, rawBody as ReadableStream<Uint8Array>);
    return { body: undefined, oversized: false, unavailable: reader === null, lockedReader: reader };
  }
  if ((rawBody === undefined || rawBody === null) && input instanceof Request) {
    if (input.bodyUsed) return { body: undefined, oversized: false, unavailable: true, lockedReader: null };
    if (input.body) {
      const reader = lockUndisturbedStream(snap.href, input.body);
      return { body: undefined, oversized: false, unavailable: reader === null, lockedReader: reader };
    }
    return { body: undefined, oversized: false, unavailable: false, lockedReader: null };
  }
  if (!needsBody) {
    return { body: undefined, oversized: false, unavailable: false, lockedReader: null };
  }
  if (typeof rawBody === "string") {
    return exceedsUtf8Bytes(rawBody, MAX_PAYMENTS_REQUEST_BYTES)
      ? { body: undefined, oversized: true, unavailable: false, lockedReader: null }
      : { body: rawBody, oversized: false, unavailable: false, lockedReader: null };
  }
  if (rawBody instanceof ArrayBuffer || ArrayBuffer.isView(rawBody)) {
    if (rawBody.byteLength > MAX_PAYMENTS_REQUEST_BYTES) {
      return { body: undefined, oversized: true, unavailable: false, lockedReader: null };
    }
    const copied = rawBody instanceof ArrayBuffer
      ? new Uint8Array(rawBody).slice()
      : new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength).slice();
    return { body: copied, oversized: false, unavailable: false, lockedReader: null };
  }
  if (rawBody instanceof URLSearchParams) {
    if (urlSearchParamsExceedBytes(rawBody, MAX_PAYMENTS_REQUEST_BYTES)) {
      return { body: undefined, oversized: true, unavailable: false, lockedReader: null };
    }
    return { body: new URLSearchParams(rawBody), oversized: false, unavailable: false, lockedReader: null };
  }
  if (rawBody instanceof Blob) {
    return rawBody.size > MAX_PAYMENTS_REQUEST_BYTES
      ? { body: undefined, oversized: true, unavailable: false, lockedReader: null }
      : { body: rawBody, oversized: false, unavailable: false, lockedReader: null };
  }
  return { body: undefined, oversized: false, unavailable: false, lockedReader: null };
}

function initFromMeta(snap: RequestMeta, body: BodyInit | null | undefined): RequestInitWithDuplex {
  return {
    method: snap.method,
    headers: new Headers(snap.headers),
    ...(snap.signal !== undefined ? { signal: snap.signal } : {}),
    ...(snap.redirect !== undefined ? { redirect: snap.redirect } : {}),
    ...(snap.credentials !== undefined ? { credentials: snap.credentials } : {}),
    ...(snap.mode !== undefined ? { mode: snap.mode } : {}),
    ...(snap.integrity !== undefined ? { integrity: snap.integrity } : {}),
    ...(snap.referrer !== undefined ? { referrer: snap.referrer } : {}),
    ...(snap.referrerPolicy !== undefined ? { referrerPolicy: snap.referrerPolicy } : {}),
    ...(snap.keepalive !== undefined ? { keepalive: snap.keepalive } : {}),
    ...(snap.cache !== undefined ? { cache: snap.cache } : {}),
    ...(snap.duplex !== undefined ? { duplex: snap.duplex } : {}),
    ...(body !== undefined ? { body } : {}),
  };
}

function isConfiguredPaymentsOrigin(env: Record<string, unknown>, origin: string): boolean {
  const config = readPaymentsConfig(env);
  if (!config) return false;
  try {
    return canonicalOrigin(new URL(config.baseUrl)) === origin;
  } catch {
    return config.baseUrl === origin;
  }
}

/**
 * Wraps fetch so the plugins' DinkusKit.com, Payments and Ship calls are
 * answered here. Calls this stand-in did not start (the playground's own test
 * checkout, which carries the real Payments key and passes) go out as they are.
 */
/**
 * The key EmDash encrypts plugin secret settings with (Payments and Ship keep
 * their Connect sign-in there). A playground store holds only pretend keys, so
 * the Worker makes its own. Every isolate must make the same key, since a
 * visitor's store outlives the isolate that saved to it: it comes from the
 * Worker's checkout secret, or from a fixed phrase when checkout is off.
 */
export async function playgroundPluginSettingsKey(env: Record<string, unknown>): Promise<string> {
  const secret = typeof env.PAYMENTS_STORE_KEY === "string" && env.PAYMENTS_STORE_KEY ? env.PAYMENTS_STORE_KEY : "checkout-off";
  return `emdash_enc_v1_${base64url(await sha256(`dinkuskit-playground:plugin-settings:${secret}`))}`;
}

const DOH_ORIGIN = "https://cloudflare-dns.com";

/** The store origin EmDash gives the plugins (the Worker sets it from the first request), else this request's. */
function playgroundSiteOrigin(requestOrigin: string): string {
  const configured = typeof process !== "undefined" ? process.env.EMDASH_SITE_URL : undefined;
  try { return configured ? new URL(configured).origin : requestOrigin; } catch { return requestOrigin; }
}
const STAND_IN_HOSTS = new Set(["dinkuskit.com", "payments.dinkuskit.com", "ship.dinkuskit.com"]);

/**
 * EmDash looks up a plugin's host before each call, to refuse private
 * addresses. The playground answers these hosts itself, so it answers that
 * lookup too, with a public address, and needs no network to connect.
 */
function dnsAnswer(name: string | null, type: string | null): Response | null {
  if (!name || !STAND_IN_HOSTS.has(name.toLowerCase().replace(/\.+$/u, ""))) return null;
  const answer = type === "A" ? [{ name, type: 1, TTL: 300, data: "104.16.0.1" }] : [];
  return new Response(JSON.stringify({ Status: 0, Answer: answer }), { headers: { "content-type": "application/dns-json" } });
}

export function playgroundDinkusKitFetch(
  realFetch: typeof fetch,
  options: { env: () => Record<string, unknown>; origin: () => string },
): typeof fetch {
  return async (input, init) => {
    const snap = snapshotMeta(input, init);
    if (!snap) {
      const fallbackAuth = classifyAuthorization(extractAuthorization(input, init));
      if (fallbackAuth.hasStandInJwt || fallbackAuth.hasStandInKey) {
        return json({ error: "invalid_token" }, 401);
      }
      return realFetch(input, init);
    }
    const { url, origin, canonicalHref, method, authInfo } = snap;
    if (origin === DOH_ORIGIN && url.pathname === "/dns-query") {
      if (authInfo.hasStandInJwt || authInfo.hasStandInKey) {
        if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
        return json({ error: "invalid_token" }, 401);
      }
      const answered = dnsAnswer(url.searchParams.get("name"), url.searchParams.get("type"));
      if (answered) return answered;
      return realFetch(input, init);
    }
    if (origin === DINKUSKIT_ORIGIN) {
      if (canonicalHref === CONNECT_URL && method === "POST") {
        return connect(snap, snapshotLocalBody(input, snap, true));
      }
      if (canonicalHref === `${CONNECT_URL}/token` && method === "POST") {
        return connectToken(snap, snapshotLocalBody(input, snap, true));
      }
      if (canonicalHref === JWKS_URL) return json({ keys: [(await key()).jwk] });
      if (canonicalHref === STORE_PASSES_URL) {
        if (authInfo.hasStandInJwt) {
          if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
          return json({ error: "invalid_token" }, 401);
        }
        if (authInfo.hasStandInKey) {
          if (method !== "POST") {
            if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
            return json({ error: "method_not_allowed" }, 405);
          }
          if (authInfo.exactStandInKeyClientId === null) {
            if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
            return json({ error: "invalid_token" }, 401);
          }
          return storePass(authInfo.exactStandInKeyClientId, snap, snapshotLocalBody(input, snap, true), options.env());
        }
        return realFetch(input, init);
      }
      if (url.pathname === COMMERCE_SETTINGS_PATH) {
        if (authInfo.hasStandInKey) {
          if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
          return json({ error: "invalid_token" }, 401);
        }
        if (authInfo.hasStandInJwt) {
          const auth = await verifyStandInBearer(authInfo, COMMERCE_SETTINGS_GATE);
          if (snap.signal?.aborted) {
            cancelUndisturbedBodyStream(input, snap);
            return json({ error: "temporarily_unavailable" }, 503);
          }
          if (auth === "valid") {
            if (method !== "GET") return json({ error: "method_not_allowed" }, 405);
            return commerceSettings(options.env(), playgroundSiteOrigin(options.origin()));
          }
          return json({ error: "invalid_token" }, 401);
        }
        return realFetch(input, init);
      }
      // Never leak a request carrying a stand-in JWT or local store key to real dinkuskit.com on other paths/methods.
      if (authInfo.hasStandInJwt || authInfo.hasStandInKey) {
        if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
        return json({ error: "invalid_token" }, 401);
      }
      return realFetch(input, init);
    }
    if (origin === PAYMENTS_ORIGIN || isConfiguredPaymentsOrigin(options.env(), origin)) {
      if (authInfo.hasStandInKey) {
        if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
        return json({ error: "invalid_token" }, 401);
      }
      if (authInfo.hasStandInJwt) {
        if (origin !== PAYMENTS_ORIGIN) {
          if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
          return json({ error: "invalid_token" }, 401);
        }
        const localBody = snapshotLocalBody(input, snap, false);
        try {
          const auth = await verifyStandInBearer(authInfo, PAYMENTS_GATE);
          if (snap.signal?.aborted) {
            releaseLocalReader(localBody, true);
            return json({ error: { code: "UNAVAILABLE", message: "Playground checkout is unavailable." } }, 503);
          }
          if (auth === "valid") {
            releaseLocalReader(localBody, false);
            return payments(url.pathname, method, options.env());
          }
          releaseLocalReader(localBody, false);
          return json({ error: "invalid_token" }, 401);
        } finally {
          releaseLocalReader(localBody, Boolean(snap.signal?.aborted));
        }
      }
      return guardedPayments(realFetch, options.env(), input, snap);
    }
    if (origin === SHIP_ORIGIN) {
      if (authInfo.hasStandInKey) {
        if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
        return json({ error: "invalid_token" }, 401);
      }
      if (authInfo.hasStandInJwt) {
        const isLabelPost = method === "POST" && /^\/v1\/admin\/orders\/[^/]+\/labels$/u.test(url.pathname);
        const localBody = snapshotLocalBody(input, snap, isLabelPost);
        try {
          const auth = await verifyStandInBearer(authInfo, SHIP_GATE);
          if (snap.signal?.aborted) {
            releaseLocalReader(localBody, true);
            return json({ error: { code: "INTERNAL", message: "aborted" } }, 503);
          }
          if (auth === "valid") return await ship(url.pathname, method, snap, localBody, options.origin());
          releaseLocalReader(localBody, false);
          return json({ error: "invalid_token" }, 401);
        } finally {
          releaseLocalReader(localBody, Boolean(snap.signal?.aborted));
        }
      }
      return realFetch(input, init);
    }
    if (authInfo.hasStandInJwt || authInfo.hasStandInKey) {
      if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
      return json({ error: "invalid_token" }, 401);
    }
    return realFetch(input, init);
  };
}
