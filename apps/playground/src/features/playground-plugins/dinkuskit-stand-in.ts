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
import { sql } from "kysely";
import { CHECKOUT_PRICING_SCHEMA } from "@dinkuskit/commerce/features/checkout";
import { getStorePass, isCheckoutEnabled, playgroundCheckoutConfigured, readPaymentsConfig, readStripeAccount } from "../playground-checkout/index.js";
import { playgroundNow } from "../playground-checkout/binding-auth.js";
import {
  checkoutVisitorReady,
  PAYMENTS_PLAYGROUND_BINDING_REF,
  playgroundPaymentsFetch,
  reserveCheckoutAttempt,
  type ReservedCheckoutAttempt,
} from "../playground-checkout/payments-port.js";
import { PLAYGROUND_FLAT_RATE_SHIPPING } from "../playground/flat-rate-shipping.js";
import { PLAYGROUND_INSTALLED_PLUGIN_IDS } from "./registry-plugins.mjs";

export const STAND_IN_KID = "dinkuskit-playground-stand-in";
export const PLAYGROUND_SITE_ID = "playground";
const DINKUSKIT_HOST = "dinkuskit.com";
const PAYMENTS_HOST = "payments.dinkuskit.com";
const SHIP_HOST = "ship.dinkuskit.com";
const DINKUSKIT_ORIGIN = `https://${DINKUSKIT_HOST}`;
const ISSUER = "https://dinkuskit.com/account";
const CONNECT_PATH = "/api/store-connections";
const CONNECT_TOKEN_PATH = "/api/store-connections/token";
const STORE_PASSES_PATH = "/api/store-passes";
const COMMERCE_SETTINGS_PATH = "/api/commerce-settings";
const JWKS_PATH = "/account/.well-known/jwks.json";
const PAYMENTS_ORIGIN = `https://${PAYMENTS_HOST}`;
const SHIP_ORIGIN = `https://${SHIP_HOST}`;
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
const nonFatalUtf8 = new TextDecoder("utf-8", { fatal: false });
function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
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

/** Synchronous FIPS 180-4 SHA-256 over bytes for deterministic stand-in key classification and stateless Connect MACs. */
function sha256BytesSync(msg: Uint8Array): Uint8Array {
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

function sha256Sync(value: string): Uint8Array {
  return sha256BytesSync(encoder.encode(value));
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

const STORE_KEY_FORMAT = /^dk_store_[A-Za-z0-9_-]{43}$/u;
const STORE_KEY_TAG_CONTEXT = encoder.encode("dinkuskit-playground-stand-in:key-tag:v2:");
const MAX_ACTIVE_STORE_KEYS_PER_CLIENT = 4;

// Pre-upgrade deterministic stand-in keys: exact 256-bit hashes fenced locally (401) so they never leak
// upstream to real DinkusKit.com and never mint privileged passes without completing Connect.
const LEGACY_STAND_IN_STORE_KEYS: readonly string[] = (Object.keys(SERVICES) as ClientId[]).map(
  (clientId) => `dk_store_${base64url(sha256Sync(`dinkuskit-playground-stand-in:key:${clientId}`))}`,
);

function computeStandInKeyTag(nonce: Uint8Array): Uint8Array {
  const input = new Uint8Array(STORE_KEY_TAG_CONTEXT.byteLength + nonce.byteLength);
  input.set(STORE_KEY_TAG_CONTEXT, 0);
  input.set(nonce, STORE_KEY_TAG_CONTEXT.byteLength);
  return sha256BytesSync(input).subarray(0, 16);
}

/**
 * Mints a 256-bit `dk_store_<43>` key (128-bit CSPRNG nonce + 128-bit domain-separated SHA-256 tag).
 * Matches the plugin `^dk_store_[A-Za-z0-9_-]{43}$` format with zero static prefix (2^-128 collision
 * rate against genuine external keys) while allowing O(1) synchronous fencing across ALL Worker isolates,
 * ALL visitor DBs, checkout-off environments, and secret rotations without relying on shared env secrets.
 * The tag only fences routing (401); authorization strictly requires matching this visitor's active DB keys.
 */
function mintStandInStoreKey(): string {
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const tag = computeStandInKeyTag(nonce);
  const raw = new Uint8Array(32);
  raw.set(nonce, 0);
  raw.set(tag, 16);
  return `dk_store_${base64url(raw)}`;
}

/** Permissive base64url decoder for credential fencing (accepts non-canonical trailing bits and `=` padding). */
function decodeBase64UrlPermissive(value: string): Uint8Array | null {
  const unpadded = value.replace(/={1,2}$/u, "");
  if (!unpadded || !/^[A-Za-z0-9_-]+$/u.test(unpadded) || unpadded.length % 4 === 1) return null;
  const padded = unpadded.replaceAll("-", "+").replaceAll("_", "/").padEnd(unpadded.length + ((4 - (unpadded.length % 4)) % 4), "=");
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

function isSelfTaggedStandInKey(candidate: string): boolean {
  if (!STORE_KEY_FORMAT.test(candidate)) return false;
  const raw = decodeBase64UrlPermissive(candidate.slice("dk_store_".length));
  if (!raw || raw.byteLength !== 32) return false;
  const nonce = raw.subarray(0, 16);
  const presentedTag = raw.subarray(16, 32);
  return constantTimeEqual(presentedTag, computeStandInKeyTag(nonce));
}

type SqlPrefixRange = Readonly<{ start: string; end: string }>;

/**
 * Exact UTF-8 / SQLite BINARY half-open range `[start, end)` for a prefix ending in an ASCII
 * character below 0x7f (e.g. `:` -> `;`). Avoids Cloudflare DO SQLite's 50-byte
 * `SQLITE_MAX_LIKE_PATTERN_LENGTH` limit, wildcard escaping, and ASCII case-folding while
 * staying index-range-scannable on `options.name`.
 */
function sqlPrefixRange(prefix: string): SqlPrefixRange {
  if (prefix.length === 0) {
    throw new RangeError("SQL prefix must be non-empty");
  }
  const lastCode = prefix.charCodeAt(prefix.length - 1);
  if (lastCode >= 0x7f) {
    throw new RangeError("SQL prefix must end with an ASCII character below 0x7f");
  }
  return {
    start: prefix,
    end: `${prefix.slice(0, -1)}${String.fromCharCode(lastCode + 1)}`,
  };
}

function storeKeyDbPrefix(clientId: ClientId): string {
  return `plugin:${STAND_IN}:store-key:${clientId}:`;
}

function storeKeyOptionForSeq(clientId: ClientId, commitSeq: number, keyHash: string): string {
  return `${storeKeyDbPrefix(clientId)}${String(Math.max(0, Math.trunc(commitSeq))).padStart(16, "0")}:${keyHash}`;
}

function storeKeyCandidateOption(clientId: ClientId, keyHash: string): string {
  return `${storeKeyDbPrefix(clientId)}cand:${keyHash}`;
}

/**
 * Generates a strictly monotonic integer-sequenced option name for transactional SQLite commits,
 * sharing the exact same numeric commit-order space as D1's atomic SQL `commitSeq` assignment.
 */
async function nextStoreKeyDbOption(db: Db, clientId: ClientId, nowMs: number, storeKey: string): Promise<string> {
  const prefix = storeKeyDbPrefix(clientId);
  const prefixLen = prefix.length;
  const storeKeyRange = sqlPrefixRange(prefix);
  const pendingRange = sqlPrefixRange(pendingDbPrefix());
  const floorSeq = Math.max(1, Math.trunc(nowMs));
  const latest = await sql<{ next_seq: number | string | null }>`
    SELECT CASE
      WHEN COALESCE(MAX(seq), 0) >= ${floorSeq} THEN COALESCE(MAX(seq), 0) + 1
      ELSE ${floorSeq}
    END AS next_seq FROM (
      SELECT CAST(substr(name, ${prefixLen + 1}, 16) AS INTEGER) AS seq
      FROM options
      WHERE name >= ${storeKeyRange.start}
        AND name < ${storeKeyRange.end}
        AND json_type(value) = 'text'
      UNION ALL
      SELECT CAST(json_extract(value, '$.commitSeq') AS INTEGER) AS seq
      FROM options
      WHERE name >= ${pendingRange.start}
        AND name < ${pendingRange.end}
        AND json_extract(value, '$.status') = 'redeemed'
        AND json_extract(value, '$.clientId') = ${clientId}
        AND json_type(value, '$.commitSeq') IN ('integer', 'real')
    )
  `.execute(db);
  const nextSeq = Math.max(floorSeq, Number(latest.rows[0]?.next_seq ?? floorSeq));
  return storeKeyOptionForSeq(clientId, nextSeq, base64url(sha256Sync(storeKey)));
}

function signingKeyDbOption(): string {
  return `plugin:${STAND_IN}:signing-key`;
}

// ---------------------------------------------------------------------------
// Signing. Each visitor DB atomically persists one CSPRNG P-256 keypair + unique
// `kid` in `options` so every Worker isolate serving that visitor shares the same
// signing key without cross-isolate `kid` collisions or source-literal secrets.
// No-DB wrappers keep an isolated ephemeral CSPRNG keypair + unique `kid` per wrapper.

type SigningKeyMaterial = Readonly<{
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  jwk: JsonWebKey;
  kid: string;
}>;

const dbSigningKeys = new WeakMap<object, Promise<SigningKeyMaterial>>();

function isStoredSigningKey(value: unknown): value is { jwk: JsonWebKey; kid: string } {
  return (
    isPlainObject(value) &&
    typeof value.kid === "string" &&
    value.kid.startsWith(`${STAND_IN_KID}:`) &&
    isPlainObject(value.jwk) &&
    value.jwk.kty === "EC" &&
    value.jwk.crv === "P-256" &&
    typeof value.jwk.x === "string" &&
    typeof value.jwk.y === "string" &&
    typeof value.jwk.d === "string"
  );
}

async function importStoredSigningKey(stored: { jwk: JsonWebKey; kid: string }): Promise<SigningKeyMaterial> {
  const { kty, crv, x, y, d } = stored.jwk;
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty, crv, x, y, d },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    { kty, crv, x, y },
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"],
  );
  return {
    privateKey,
    publicKey,
    kid: stored.kid,
    jwk: { kty, crv, x, y, kid: stored.kid, alg: "ES256", use: "sig" } as JsonWebKey,
  };
}

function resolveSigningKey(localState: LocalStandInState): Promise<SigningKeyMaterial> {
  const db = getRequestContext()?.db as Db | undefined;
  if (db) {
    let pending = dbSigningKeys.get(db);
    if (!pending) {
      pending = (async () => {
        const options = new OptionsRepository(db as ConstructorParameters<typeof OptionsRepository>[0]);
        const optionKey = signingKeyDbOption();
        const existing = await options.get(optionKey);
        if (isStoredSigningKey(existing)) return await importStoredSigningKey(existing);
        const pair = await crypto.subtle.generateKey(
          { name: "ECDSA", namedCurve: "P-256" },
          true,
          ["sign", "verify"],
        );
        const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey) as JsonWebKey;
        const kid = `${STAND_IN_KID}:${random(12)}`;
        const stored = { jwk: privateJwk, kid };
        const inserted = await options.setIfAbsent(optionKey, stored);
        if (inserted) return await importStoredSigningKey(stored);
        const winner = await options.get(optionKey);
        if (!isStoredSigningKey(winner)) throw new Error("Signing key unavailable");
        return await importStoredSigningKey(winner);
      })().catch((error: unknown) => {
        dbSigningKeys.delete(db);
        throw error;
      });
      dbSigningKeys.set(db, pending);
    }
    return pending;
  }
  if (!localState.signingKey) {
    localState.signingKey = (async () => {
      const pair = await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign", "verify"],
      );
      const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey) as JsonWebKey;
      const kid = `${STAND_IN_KID}:${random(12)}`;
      return {
        privateKey: pair.privateKey,
        publicKey: pair.publicKey,
        kid,
        jwk: { kty, crv, x, y, kid, alg: "ES256", use: "sig" } as JsonWebKey,
      };
    })().catch((error: unknown) => {
      localState.signingKey = undefined;
      throw error;
    });
  }
  return localState.signingKey;
}

async function sign(material: SigningKeyMaterial, claims: Record<string, unknown>): Promise<string> {
  const head = base64url(encoder.encode(JSON.stringify({ alg: "ES256", typ: "JWT", kid: material.kid })));
  const body = base64url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, material.privateKey, encoder.encode(`${head}.${body}`));
  return `${head}.${body}.${base64url(new Uint8Array(signature))}`;
}

function token(
  material: SigningKeyMaterial,
  audience: string,
  scope: string,
  extraClaims?: Record<string, unknown>,
  nowSec = Math.floor(Date.now() / 1000),
) {
  return sign(material, {
    ...(extraClaims ?? {}),
    iss: ISSUER,
    aud: audience,
    sub: OWNER,
    site_id: PLAYGROUND_SITE_ID,
    scope,
    iat: nowSec,
    exp: nowSec + PASS_SECONDS,
  });
}

function remainingTokenSeconds(exp: number): number {
  return Math.floor(exp - Date.now() / 1000);
}

async function signFreshAccessToken(
  material: SigningKeyMaterial,
  audience: string,
  scope: string,
  extraClaims?: Record<string, unknown>,
): Promise<{ accessToken: string; exp: number; expiresIn: number } | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const signedAtSec = Math.floor(Date.now() / 1000);
    const exp = signedAtSec + PASS_SECONDS;
    const accessToken = await token(material, audience, scope, extraClaims, signedAtSec);
    const expiresIn = remainingTokenSeconds(exp);
    if (expiresIn > 0) return { accessToken, exp, expiresIn };
  }
  return null;
}

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function bytesFromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(value) || value.length % 4 === 1) return null;
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(value.length + ((4 - (value.length % 4)) % 4), "=");
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    // Reject non-canonical trailing padding bits so bit flips fail deterministically.
    if (base64url(bytes) !== value) return null;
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
  hasLegacyStandInKey: boolean;
  hasStoreKeyPrefix: boolean;
  exactSingleBearer: boolean;
  singleToken: string | null;
}>;

type StoreKeyAuthState = Readonly<{
  hasStandInKey: boolean;
  exactStandInKey: string | null;
}>;

function isStandInKid(kid: unknown): kid is string {
  return typeof kid === "string" && (kid === STAND_IN_KID || kid.startsWith(`${STAND_IN_KID}:`));
}

function decodeStandInHeader(tokenValue: string): Record<string, unknown> | null {
  const firstSegment = tokenValue.split(".", 1)[0];
  if (!firstSegment) return null;
  const headBytes = bytesFromBase64Url(firstSegment);
  if (!headBytes) return null;
  try {
    const head: unknown = JSON.parse(fatalUtf8.decode(headBytes));
    return isPlainObject(head) && isStandInKid(head.kid) ? head : null;
  } catch {
    return null;
  }
}

/** Permissive JWT header decoder for routing/fencing: catches non-canonical base64url encodings of local JWTs. */
function decodeStandInHeaderPermissive(tokenValue: string): Record<string, unknown> | null {
  const firstSegment = tokenValue.split(".", 1)[0];
  if (!firstSegment) return null;
  const headBytes = decodeBase64UrlPermissive(firstSegment);
  if (!headBytes) return null;
  try {
    const head: unknown = JSON.parse(fatalUtf8.decode(headBytes));
    return isPlainObject(head) && isStandInKid(head.kid) ? head : null;
  } catch {
    return null;
  }
}

/**
 * Linear O(N) 4-phase base64url scanner for a single `[A-Za-z0-9_-]+` segment:
 * Because base64url decodes every 4 characters independently, decoding `part.slice(phase)` for
 * `phase = 0..3` decodes EVERY possible suffix offset in O(N) with zero scheme-length limit and
 * zero boundary blind spots, while never misclassifying raw unencoded `STAND_IN_KID` text.
 */
function segmentContainsStandInJwtHeader(part: string): boolean {
  if (part.length < 44) return false;
  if (decodeStandInHeaderPermissive(part)) return true;
  for (let phase = 0; phase < 4; phase += 1) {
    const sliced = phase === 0 ? part : part.slice(phase);
    if (sliced.length < 44) continue;
    const bytes = decodeBase64UrlPermissive(sliced);
    if (!bytes) continue;
    const decoded = nonFatalUtf8.decode(bytes);
    let matchIdx = decoded.indexOf(STAND_IN_KID);
    if (matchIdx === -1 && decoded.includes("\\u")) {
      const unescaped = decoded.replace(/\\u([0-9a-fA-F]{4})/gu, (_m, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
      if (!unescaped.includes(STAND_IN_KID)) continue;
      matchIdx = decoded.length;
    }
    if (matchIdx === -1) continue;
    // Scan right-to-left over `{` candidates preceding the decoded `STAND_IN_KID` match;
    // for a genuine JSON header following an arbitrary scheme prefix, the first `{` matches.
    let searchFrom = Math.min(matchIdx, decoded.length - 1);
    let probes = 0;
    while (searchFrom >= 0 && probes < 64) {
      const braceIdx = decoded.lastIndexOf("{", searchFrom);
      if (braceIdx === -1) break;
      probes += 1;
      try {
        const head: unknown = JSON.parse(decoded.slice(braceIdx));
        if (isPlainObject(head) && isStandInKid(head.kid)) return true;
      } catch {
        // Continue to earlier `{` if an inner string literal contained `{`.
      }
      searchFrom = braceIdx - 1;
    }
    // Fail closed if a base64url-decoded segment literally embeds `STAND_IN_KID` inside a `{...}` tail.
    if (decoded.trimEnd().endsWith("}") && decoded.lastIndexOf("{", Math.min(matchIdx, decoded.length - 1)) !== -1) {
      return true;
    }
  }
  return false;
}

/**
 * Synchronously inspects `Authorization` in linear O(N) time for base64url-encoded `STAND_IN_KID`
 * JWT headers (including non-canonical encodings and arbitrary-length unspaced scheme prefixes),
 * pre-upgrade exact legacy stand-in keys, and `dk_store_` tokens. Never classifies raw unencoded
 * `STAND_IN_KID` text inside an opaque key as a JWT.
 */
function classifyAuthorization(authorization: string | null): AuthClassification {
  if (!authorization) {
    return {
      hasStandInJwt: false,
      hasLegacyStandInKey: false,
      hasStoreKeyPrefix: false,
      exactSingleBearer: false,
      singleToken: null,
    };
  }
  const hasStoreKeyPrefix = authorization.includes("dk_store_");
  const hasLegacyStandInKey = hasStoreKeyPrefix &&
    LEGACY_STAND_IN_STORE_KEYS.some((legacyKey) => authorization.includes(legacyKey));
  let hasStandInJwt = false;
  // Exclude `=` from token characters so unquoted parameters like `param=eyJ...` split cleanly.
  for (const part of authorization.split(/[^A-Za-z0-9_-]+/u)) {
    if (!part) continue;
    if (segmentContainsStandInJwtHeader(part)) {
      hasStandInJwt = true;
      break;
    }
  }
  const trimmed = authorization.trim();
  const exactMatch = !trimmed.includes(",") ? /^Bearer\s+(\S+)$/iu.exec(trimmed) : null;
  const singleToken = exactMatch ? exactMatch[1]! : null;
  return {
    hasStandInJwt,
    hasLegacyStandInKey,
    hasStoreKeyPrefix,
    exactSingleBearer: exactMatch !== null,
    singleToken,
  };
}

function extractStoreKeyCandidates(authorization: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  let offset = 0;
  while (offset < authorization.length) {
    const idx = authorization.indexOf("dk_store_", offset);
    if (idx === -1) break;
    const slice = authorization.slice(idx, idx + 52);
    if (STORE_KEY_FORMAT.test(slice) && !seen.has(slice)) {
      seen.add(slice);
      candidates.push(slice);
    }
    offset = idx + 1;
  }
  return candidates;
}

async function loadActiveDbStoreKeys(db: Db, clientId: ClientId): Promise<string[]> {
  const prefix = storeKeyDbPrefix(clientId);
  const prefixLen = prefix.length;
  const range = sqlPrefixRange(prefix);
  // Active keys are either plain committed strings (`json_type = 'text'`) or D1 candidate objects
  // whose referenced pending row atomically transitioned to `status = 'redeemed'` with matching `winningKeyHash`,
  // ordered strictly by atomic integer commit sequence (`commitSeq` / padded prefix integer).
  const result = await sql<{ value: unknown }>`
    SELECT o.value FROM options o
    WHERE o.name >= ${range.start}
      AND o.name < ${range.end}
      AND (
        json_type(o.value) = 'text'
        OR EXISTS (
          SELECT 1 FROM options p
          WHERE p.name = json_extract(o.value, '$.pendingKey')
            AND json_extract(p.value, '$.status') = 'redeemed'
            AND json_extract(p.value, '$.winningKeyHash') = json_extract(o.value, '$.keyHash')
            AND NOT EXISTS (
              SELECT 1 FROM options flat
              WHERE flat.name = ${prefix} || printf('%016d', CAST(json_extract(p.value, '$.commitSeq') AS INTEGER)) || ':' || json_extract(p.value, '$.winningKeyHash')
                AND json_type(flat.value) = 'text'
            )
        )
      )
    ORDER BY COALESCE(
      (
        SELECT CAST(json_extract(p.value, '$.commitSeq') AS INTEGER) FROM options p
        WHERE p.name = json_extract(o.value, '$.pendingKey')
          AND json_extract(p.value, '$.status') = 'redeemed'
          AND json_extract(p.value, '$.winningKeyHash') = json_extract(o.value, '$.keyHash')
        LIMIT 1
      ),
      CAST(substr(o.name, ${prefixLen + 1}, 16) AS INTEGER)
    ) DESC, o.name DESC
    LIMIT ${MAX_ACTIVE_STORE_KEYS_PER_CLIENT}
  `.execute(db);
  const keys: string[] = [];
  for (const row of result.rows) {
    if (typeof row.value !== "string") continue;
    try {
      const parsed: unknown = JSON.parse(row.value);
      if (typeof parsed === "string") {
        keys.push(parsed);
      } else if (isPlainObject(parsed) && typeof parsed.key === "string") {
        keys.push(parsed.key);
      }
    } catch {
      // Ignore malformed rows
    }
  }
  return keys;
}

async function pruneDbActiveStoreKeys(db: Db, clientId: ClientId): Promise<void> {
  const prefix = storeKeyDbPrefix(clientId);
  const prefixLen = prefix.length;
  const range = sqlPrefixRange(prefix);
  // Keep the newest MAX_ACTIVE_STORE_KEYS_PER_CLIENT committed keys by atomic commit sequence and never
  // delete still-pending in-flight candidates, while sweeping older committed keys and losing candidate rows.
  await sql`
    DELETE FROM options
    WHERE name >= ${range.start}
      AND name < ${range.end}
      AND (
        json_type(value) = 'text'
        OR NOT EXISTS (
          SELECT 1 FROM options p
          WHERE p.name = json_extract(options.value, '$.pendingKey')
            AND (json_extract(p.value, '$.status') IS NULL OR json_extract(p.value, '$.status') = 'pending')
        )
      )
      AND name NOT IN (
        SELECT o.name FROM options o
        WHERE o.name >= ${range.start}
          AND o.name < ${range.end}
          AND (
            json_type(o.value) = 'text'
            OR EXISTS (
              SELECT 1 FROM options p
              WHERE p.name = json_extract(o.value, '$.pendingKey')
                AND json_extract(p.value, '$.status') = 'redeemed'
                AND json_extract(p.value, '$.winningKeyHash') = json_extract(o.value, '$.keyHash')
                AND NOT EXISTS (
                  SELECT 1 FROM options flat
                  WHERE flat.name = ${prefix} || printf('%016d', CAST(json_extract(p.value, '$.commitSeq') AS INTEGER)) || ':' || json_extract(p.value, '$.winningKeyHash')
                    AND json_type(flat.value) = 'text'
                )
            )
          )
        ORDER BY COALESCE(
          (
            SELECT CAST(json_extract(p.value, '$.commitSeq') AS INTEGER) FROM options p
            WHERE p.name = json_extract(o.value, '$.pendingKey')
              AND json_extract(p.value, '$.status') = 'redeemed'
              AND json_extract(p.value, '$.winningKeyHash') = json_extract(o.value, '$.keyHash')
            LIMIT 1
          ),
          CAST(substr(o.name, ${prefixLen + 1}, 16) AS INTEGER)
        ) DESC, o.name DESC
        LIMIT ${MAX_ACTIVE_STORE_KEYS_PER_CLIENT}
      )
  `.execute(db);
}

/**
 * Fully synchronous O(1) store-key classification (zero DB I/O, zero microtask yields):
 * recognizes exact pre-upgrade deterministic legacy keys and every self-verifying 128-bit
 * hash-tagged stand-in key across all Worker isolates, visitor DBs, and secret rotations,
 * while passing genuine external `dk_store_<43>` keys through synchronously without await windows.
 */
function classifyStoreKeyAuthSync(
  authorization: string | null,
  authInfo: AuthClassification,
): StoreKeyAuthState {
  if (!authorization || !authInfo.hasStoreKeyPrefix) {
    return { hasStandInKey: false, exactStandInKey: null };
  }
  if (authInfo.hasLegacyStandInKey) {
    return { hasStandInKey: true, exactStandInKey: null };
  }
  const candidates = extractStoreKeyCandidates(authorization);
  if (candidates.length === 0) {
    return { hasStandInKey: false, exactStandInKey: null };
  }
  for (const candidate of candidates) {
    if (isSelfTaggedStandInKey(candidate)) {
      const exactStandInKey =
        authInfo.exactSingleBearer &&
        authInfo.singleToken !== null &&
        isSelfTaggedStandInKey(authInfo.singleToken)
          ? authInfo.singleToken
          : null;
      return { hasStandInKey: true, exactStandInKey };
    }
  }
  return { hasStandInKey: false, exactStandInKey: null };
}

/**
 * Verifies a local STAND_IN_KID bearer against this store's CSPRNG P-256 key (`kid` must match exactly)
 * and the target gate's claims. Returns the verified claim object on success or null on rejection.
 */
async function verifyStandInBearer(
  authInfo: AuthClassification,
  hasStandInKey: boolean,
  expected: StandInGateRequirement,
  localState: LocalStandInState,
): Promise<Record<string, unknown> | null> {
  if (!authInfo.exactSingleBearer || !authInfo.singleToken || hasStandInKey) return null;
  const head = decodeStandInHeader(authInfo.singleToken);
  if (!head) return null;
  const parts = authInfo.singleToken.split(".");
  if (parts.length !== 3 || !parts[1] || !parts[2]) return null;
  if (head.alg !== "ES256" || (head.typ !== undefined && head.typ !== "JWT")) return null;
  const payloadBytes = bytesFromBase64Url(parts[1]);
  const signature = bytesFromBase64Url(parts[2]);
  if (!payloadBytes || !signature) return null;
  let verified: boolean;
  try {
    const material = await resolveSigningKey(localState);
    if (head.kid !== material.kid) return null;
    verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      material.publicKey,
      arrayBufferOf(signature),
      arrayBufferOf(encoder.encode(`${parts[0]}.${parts[1]}`)),
    );
  } catch {
    return null;
  }
  if (!verified) return null;
  try {
    const claims: unknown = JSON.parse(fatalUtf8.decode(payloadBytes));
    if (!isPlainObject(claims)) return null;
    const now = Date.now() / 1000;
    if (claims.iss !== ISSUER) return null;
    if (claims.site_id !== PLAYGROUND_SITE_ID) return null;
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= now) return null;
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf) || claims.nbf > now)) {
      return null;
    }
    if (claims.aud !== expected.audience) return null;
    if (typeof claims.scope !== "string" || !expected.scopes.includes(claims.scope)) return null;
    return claims;
  } catch {
    return null;
  }
}

async function resolveConnectedClientIdForStoreKey(
  presentedKey: string,
  localState: LocalStandInState,
): Promise<ClientId | null> {
  const presentedBytes = encoder.encode(presentedKey);
  const clientIds = Object.keys(SERVICES) as ClientId[];
  const db = getRequestContext()?.db as Db | undefined;
  if (db) {
    for (const clientId of clientIds) {
      const activeKeys = await loadActiveDbStoreKeys(db, clientId);
      for (const candidate of activeKeys) {
        if (constantTimeEqual(encoder.encode(candidate), presentedBytes)) {
          return clientId;
        }
      }
    }
    return null;
  }
  for (const [clientId, issuedKeys] of localState.issuedStoreKeys) {
    for (const issuedKey of issuedKeys) {
      if (constantTimeEqual(encoder.encode(issuedKey), presentedBytes)) {
        return clientId;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// DinkusKit.com: Connect, the store keys' passes, and the key that signs them.

type ReadTextResult =
  | Readonly<{ ok: true; text: string }>
  | Readonly<{ ok: false; aborted: boolean }>;

type ReadJsonResult =
  | Readonly<{ ok: true; value: Record<string, unknown> }>
  | Readonly<{ ok: false; aborted: boolean }>;

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && (error as { name?: unknown }).name === "AbortError";
}

async function readJson(snap: RequestMeta, localBody: LocalBodySnapshot): Promise<ReadJsonResult> {
  if (snap.signal?.aborted) {
    releaseLocalReader(localBody, true);
    return { ok: false, aborted: true };
  }
  if (localBody.oversized || localBody.unavailable || hasOversizedContentLength(snap.headers, MAX_PAYMENTS_REQUEST_BYTES)) {
    releaseLocalReader(localBody, false);
    return { ok: false, aborted: false };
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
      text = serializeBoundedSearchParams(localBody.body, MAX_PAYMENTS_REQUEST_BYTES);
    } else if (localBody.body instanceof Blob) {
      releaseLocalReader(localBody, false);
      if (readBlobSize(localBody.body) <= MAX_PAYMENTS_REQUEST_BYTES) {
        const read = await readBoundedReaderText(openBlobReader(localBody.body), MAX_PAYMENTS_REQUEST_BYTES, snap.signal);
        if (!read.ok) return { ok: false, aborted: read.aborted };
        text = read.text;
      }
    } else if (localBody.lockedReader) {
      const read = await readBoundedReaderText(localBody.lockedReader, MAX_PAYMENTS_REQUEST_BYTES, snap.signal);
      if (!read.ok) return { ok: false, aborted: read.aborted };
      text = read.text;
    }
    if (snap.signal?.aborted) return { ok: false, aborted: true };
    if (!text) return { ok: false, aborted: false };
    const value: unknown = JSON.parse(text);
    return isPlainObject(value) ? { ok: true, value } : { ok: false, aborted: false };
  } catch (error) {
    return { ok: false, aborted: Boolean(snap.signal?.aborted) || isAbortError(error) };
  }
}

const PKCE_S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/u;
const PKCE_CODE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/u;
const PENDING_CONNECTION_ID = /^([0-9]{16})_[A-Za-z0-9_-]{43}$/u;

function pendingDbPrefix(): string {
  return `plugin:${STAND_IN}:connect-pending:`;
}

type PendingConnection = Readonly<{
  status?: "pending";
  clientId: ClientId;
  challenge: string;
  expiresAt: number;
}>;

type RedeemedConnection = Readonly<{
  status: "redeemed";
  delivered: boolean;
  deliveryOwner: string | null;
  clientId: ClientId;
  challenge: string;
  expiresAt: number;
  winningKeyHash: string;
  commitSeq: number;
  candidateOption: string;
}>;

type LocalStandInState = {
  pendingConnections: Map<string, PendingConnection>;
  issuedStoreKeys: Map<ClientId, string[]>;
  signingKey: Promise<SigningKeyMaterial> | undefined;
};

function isPendingConnection(value: unknown): value is PendingConnection {
  return (
    isPlainObject(value) &&
    (value.status === undefined || value.status === "pending") &&
    isClientId(value.clientId) &&
    typeof value.challenge === "string" &&
    PKCE_S256_CHALLENGE.test(value.challenge) &&
    typeof value.expiresAt === "number" &&
    Number.isFinite(value.expiresAt)
  );
}

function isRedeemedConnection(value: unknown): value is RedeemedConnection {
  return (
    isPlainObject(value) &&
    value.status === "redeemed" &&
    typeof value.delivered === "boolean" &&
    (value.deliveryOwner === null || typeof value.deliveryOwner === "string") &&
    isClientId(value.clientId) &&
    typeof value.challenge === "string" &&
    PKCE_S256_CHALLENGE.test(value.challenge) &&
    typeof value.expiresAt === "number" &&
    Number.isFinite(value.expiresAt) &&
    typeof value.winningKeyHash === "string" &&
    value.winningKeyHash.length > 0 &&
    typeof value.commitSeq === "number" &&
    Number.isInteger(value.commitSeq) &&
    value.commitSeq > 0 &&
    typeof value.candidateOption === "string" &&
    value.candidateOption.startsWith(storeKeyDbPrefix(value.clientId))
  );
}

function pendingDbOptionKey(expiresAt: number, connectionId: string): string {
  return `${pendingDbPrefix()}${String(Math.max(0, Math.trunc(expiresAt))).padStart(16, "0")}:${base64url(sha256Sync(connectionId))}`;
}

function mintPendingConnectionId(expiresAt: number): string {
  return `${String(Math.max(0, Math.trunc(expiresAt))).padStart(16, "0")}_${random(32)}`;
}

const MAX_LOCAL_PENDING_CONNECTIONS = 1024;
const MAX_DB_PENDING_CONNECTIONS = 128;

function pruneLocalPendingConnections(
  pendingConnections: Map<string, PendingConnection>,
  now: number,
  fullScan = false,
): void {
  // Fast amortized O(1) head prune when clocks are monotonic; fullScan fallback reclaims
  // expired entries stranded behind a live entry by a backward wall-clock step.
  for (const [id, record] of pendingConnections) {
    if (record.expiresAt > now) {
      if (!fullScan) break;
      continue;
    }
    pendingConnections.delete(id);
  }
}

/**
 * Deletes expired unredeemed DB pending-connection rows, plus redeemed markers that are no
 * longer referenced by a live unflattened store-key candidate row. Redeemed markers whose
 * candidate row still depends on them are NEVER deleted on expiry.
 */
async function pruneDbPendingConnections(db: Db, now: number): Promise<void> {
  const pendingRange = sqlPrefixRange(pendingDbPrefix());
  const storeKeyRange = sqlPrefixRange(`plugin:${STAND_IN}:store-key:`);
  await sql`
    DELETE FROM options
    WHERE name >= ${pendingRange.start}
      AND name < ${pendingRange.end}
      AND (
        (
          (json_extract(value, '$.status') IS NULL OR json_extract(value, '$.status') != 'redeemed')
          AND (
            json_type(value, '$.expiresAt') NOT IN ('integer', 'real')
            OR json_extract(value, '$.expiresAt') <= ${now}
          )
        )
        OR (
          json_extract(value, '$.status') = 'redeemed'
          AND NOT EXISTS (
            SELECT 1 FROM options k
            WHERE k.name >= ${storeKeyRange.start}
              AND k.name < ${storeKeyRange.end}
              AND json_type(k.value) = 'object'
              AND json_extract(k.value, '$.pendingKey') = options.name
          )
        )
      )
  `.execute(db);
}

/**
 * Atomically inserts a pending Connect row into `options` ONLY while fewer than `cap` unredeemed
 * pending rows exist, eliminating the TOCTOU window between separate count and insert statements.
 */
async function insertPendingConnectionCapped(
  db: Db,
  pendingKey: string,
  record: PendingConnection,
  prefix: string,
  cap: number,
): Promise<boolean> {
  const revision = crypto.randomUUID();
  const serialized = JSON.stringify(record);
  const range = sqlPrefixRange(prefix);
  const result = await sql`
    INSERT INTO options (name, value, revision)
    SELECT ${pendingKey}, ${serialized}, ${revision}
    WHERE (
      SELECT COUNT(*) FROM options
      WHERE name >= ${range.start}
        AND name < ${range.end}
        AND (json_extract(value, '$.status') IS NULL OR json_extract(value, '$.status') != 'redeemed')
    ) < ${cap}
    ON CONFLICT (name) DO NOTHING
  `.execute(db);
  return Number(result.numAffectedRows ?? 0n) > 0;
}

async function connect(
  snap: RequestMeta,
  localBody: LocalBodySnapshot,
  localState: LocalStandInState,
): Promise<Response> {
  try {
    if (snap.signal?.aborted) {
      releaseLocalReader(localBody, true);
      return json({ error: "temporarily_unavailable" }, 503);
    }
    const parsed = await readJson(snap, localBody);
    if (snap.signal?.aborted || (!parsed.ok && parsed.aborted)) {
      releaseLocalReader(localBody, true);
      return json({ error: "temporarily_unavailable" }, 503);
    }
    if (!parsed.ok) return json({ error: "invalid_request" }, 400);
    const body = parsed.value;
    if (!isClientId(body.client_id)) return json({ error: "invalid_request" }, 400);
    const client = SERVICES[body.client_id];
    if (body.service !== client.service || body.protocol_version !== 2) return json({ error: "invalid_request" }, 400);
    if (typeof body.code_challenge !== "string" || !PKCE_S256_CHALLENGE.test(body.code_challenge)) {
      return json({ error: "invalid_request" }, 400);
    }
    if (body.code_challenge_method !== undefined && body.code_challenge_method !== "S256") {
      return json({ error: "invalid_request" }, 400);
    }
    const challengeBytes = bytesFromBase64Url(body.code_challenge);
    if (!challengeBytes || challengeBytes.byteLength !== 32) return json({ error: "invalid_request" }, 400);

    const db = getRequestContext()?.db as Db | undefined;
    if (db) {
      const options = new OptionsRepository(db as ConstructorParameters<typeof OptionsRepository>[0]);
      await pruneDbPendingConnections(db, Date.now()).catch(() => {});
      await pruneDbActiveStoreKeys(db, body.client_id).catch(() => {});
      if (snap.signal?.aborted) {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      const expiresAt = Date.now() + CONNECT_MS;
      const connectionId = mintPendingConnectionId(expiresAt);
      const pendingKey = pendingDbOptionKey(expiresAt, connectionId);
      const record: PendingConnection = {
        status: "pending",
        clientId: body.client_id,
        challenge: body.code_challenge,
        expiresAt,
      };
      let stored: boolean;
      try {
        stored = await insertPendingConnectionCapped(db, pendingKey, record, pendingDbPrefix(), MAX_DB_PENDING_CONNECTIONS);
      } catch {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      if (!stored) return json({ error: "temporarily_unavailable" }, 503);
      if (snap.signal?.aborted || Date.now() >= expiresAt) {
        await options.delete(pendingKey).catch(() => {});
        return json({ error: "temporarily_unavailable" }, 503);
      }
      return json({
        protocol_version: 2,
        site_id: PLAYGROUND_SITE_ID,
        connection_id: connectionId,
        challenge: random(32),
        expires_at: expiresAt,
        interval: 1,
        verification_uri: `https://dinkuskit.com/account/connect?connection_id=${encodeURIComponent(connectionId)}`,
      });
    }

    const now = Date.now();
    pruneLocalPendingConnections(localState.pendingConnections, now, false);
    if (localState.pendingConnections.size >= MAX_LOCAL_PENDING_CONNECTIONS) {
      pruneLocalPendingConnections(localState.pendingConnections, now, true);
      if (localState.pendingConnections.size >= MAX_LOCAL_PENDING_CONNECTIONS) {
        return json({ error: "temporarily_unavailable" }, 503);
      }
    }
    const expiresAt = now + CONNECT_MS;
    const connectionId = mintPendingConnectionId(expiresAt);
    localState.pendingConnections.set(connectionId, {
      clientId: body.client_id,
      challenge: body.code_challenge,
      expiresAt,
    });
    return json({
      protocol_version: 2,
      site_id: PLAYGROUND_SITE_ID,
      connection_id: connectionId,
      challenge: random(32),
      expires_at: expiresAt,
      interval: 1,
      verification_uri: `https://dinkuskit.com/account/connect?connection_id=${encodeURIComponent(connectionId)}`,
    });
  } finally {
    releaseLocalReader(localBody, Boolean(snap.signal?.aborted));
  }
}

class RollbackRedemptionError extends Error {
  readonly reason: "expired" | "invalid" | "retry";
  constructor(reason: "expired" | "invalid" | "retry") {
    super(reason);
    this.reason = reason;
  }
}

type CommitRedemptionOutcome =
  | Readonly<{ status: "ok"; storeKey: string }>
  | Readonly<{ status: "conflict" }>
  | Readonly<{ status: "expired" }>;

type DeliveryClaimOutcome =
  | Readonly<{ status: "claimed"; revision: string; record: RedeemedConnection }>
  | Readonly<{ status: "conflict" }>;

/**
 * Exclusive, idempotent delivery-claim CAS shared by both the normal commit winner and
 * PKCE-verified recovery retries. Exactly one caller can transition `delivered: false -> true`
 * with its unique `deliveryOwner` token; on ambiguous ack throw, readback recovers if and only
 * if THIS caller's `deliveryOwner` won the claim.
 */
async function claimDbConnectDelivery(
  opts: OptionsRepository,
  pendingKey: string,
  expectedRevision: string,
  redeemed: RedeemedConnection,
): Promise<DeliveryClaimOutcome> {
  const deliveryOwner = crypto.randomUUID();
  const nextValue: RedeemedConnection = {
    ...redeemed,
    delivered: true,
    deliveryOwner,
  };
  try {
    const claimed = await opts.compareAndSet(pendingKey, expectedRevision, nextValue);
    if (claimed.applied) {
      return { status: "claimed", revision: claimed.revision, record: nextValue };
    }
    return { status: "conflict" };
  } catch (error) {
    const after = await opts.getVersioned(pendingKey).catch(() => "unknown" as const);
    if (after === "unknown") {
      throw error;
    }
    if (
      after &&
      isRedeemedConnection(after.value) &&
      after.value.delivered &&
      after.value.deliveryOwner === deliveryOwner
    ) {
      return { status: "claimed", revision: after.revision, record: after.value };
    }
    if (!after || (isRedeemedConnection(after.value) && after.value.delivered)) {
      return { status: "conflict" };
    }
    throw error;
  }
}

async function finalizeDbConnectMaterialization(
  execDb: Db,
  opts: OptionsRepository,
  params: Readonly<{
    clientId: ClientId;
    service: string;
    pendingKey: string;
    claimedRevision: string;
    record: RedeemedConnection;
    storeKey: string;
  }>,
): Promise<void> {
  const flatOption = storeKeyOptionForSeq(params.clientId, params.record.commitSeq, params.record.winningKeyHash);
  const flattened = await opts.setIfAbsent(flatOption, params.storeKey).then(
    async () => {
      await opts.delete(params.record.candidateOption).catch(() => {});
      return true;
    },
    () => false,
  );
  if (flattened) {
    await opts.compareAndDelete(params.pendingKey, params.claimedRevision).catch(() => {});
  }
  await opts.setIfAbsent(standInConnectedOption(params.service), new Date().toISOString()).catch(() => {});
  await pruneDbActiveStoreKeys(execDb, params.clientId).catch(() => {});
}

async function commitConnectRedemption(
  db: Db,
  params: Readonly<{
    clientId: ClientId;
    pendingKey: string;
    record: PendingConnection;
    expectedRevision: string;
    service: string;
    storeKey: string;
    signedExp: number;
    signal: AbortSignal | null | undefined;
  }>,
): Promise<CommitRedemptionOutcome> {
  const runTransactional = async (execDb: Db): Promise<CommitRedemptionOutcome> => {
    const opts = new OptionsRepository(execDb as ConstructorParameters<typeof OptionsRepository>[0]);
    const deleted = await opts.compareAndDelete(params.pendingKey, params.expectedRevision);
    if (!deleted.applied) return { status: "conflict" };
    if (params.signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const midNow = Date.now();
    if (midNow >= params.record.expiresAt) return { status: "expired" };
    if (params.record.expiresAt > midNow + CONNECT_MS) throw new RollbackRedemptionError("invalid");
    if (remainingTokenSeconds(params.signedExp) <= 0) throw new RollbackRedemptionError("retry");
    // Monotonic per-key option row prevents concurrent redemptions from overwriting each other
    // while pruning immediately enforces the 4-key active window.
    const storeKeyOption = await nextStoreKeyDbOption(execDb, params.clientId, midNow, params.storeKey);
    await opts.setIfAbsent(storeKeyOption, params.storeKey);
    await pruneDbActiveStoreKeys(execDb, params.clientId);
    await opts.setIfAbsent(standInConnectedOption(params.service), new Date().toISOString());
    if (params.signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const endNow = Date.now();
    if (endNow >= params.record.expiresAt) throw new RollbackRedemptionError("expired");
    if (params.record.expiresAt > endNow + CONNECT_MS) throw new RollbackRedemptionError("invalid");
    if (remainingTokenSeconds(params.signedExp) <= 0) throw new RollbackRedemptionError("retry");
    return { status: "ok", storeKey: params.storeKey };
  };

  const runNonTransactional = async (execDb: Db): Promise<CommitRedemptionOutcome> => {
    const opts = new OptionsRepository(execDb as ConstructorParameters<typeof OptionsRepository>[0]);
    if (params.signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const startNow = Date.now();
    if (startNow >= params.record.expiresAt) {
      await opts.compareAndDelete(params.pendingKey, params.expectedRevision).catch(() => {});
      return { status: "expired" };
    }
    if (params.record.expiresAt > startNow + CONNECT_MS) throw new RollbackRedemptionError("invalid");
    if (remainingTokenSeconds(params.signedExp) <= 0) throw new RollbackRedemptionError("retry");
    // Non-transactional single-atomic-commit protocol (e.g. D1):
    // 1) Write an uncommitted candidate object `{ key, pendingKey, keyHash }` under `cand:<hash>`.
    //    Because `pendingKey` still has `status = 'pending'`, this row is invisible to active-key
    //    lookup and pruning, so failed writes or losing retries can NEVER displace an active key.
    const keyHash = base64url(sha256Sync(params.storeKey));
    const candidateOption = storeKeyCandidateOption(params.clientId, keyHash);
    await opts.setIfAbsent(candidateOption, {
      key: params.storeKey,
      pendingKey: params.pendingKey,
      keyHash,
    });
    // 2) Re-check abort, connection expiry, and JWT freshness immediately before the atomic commit SQL
    //    (zero awaits between these checks and the atomic commit UPDATE).
    if (params.signal?.aborted) {
      await opts.delete(candidateOption).catch(() => {});
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const midNow = Date.now();
    if (midNow >= params.record.expiresAt) {
      await opts.delete(candidateOption).catch(() => {});
      await opts.compareAndDelete(params.pendingKey, params.expectedRevision).catch(() => {});
      return { status: "expired" };
    }
    if (params.record.expiresAt > midNow + CONNECT_MS) {
      await opts.delete(candidateOption).catch(() => {});
      throw new RollbackRedemptionError("invalid");
    }
    if (remainingTokenSeconds(params.signedExp) <= 0) {
      await opts.delete(candidateOption).catch(() => {});
      throw new RollbackRedemptionError("retry");
    }
    // 3) Single atomic SQL commit point: atomically compute `commitSeq = MAX(seq) + 1` INSIDE SQLite
    //    while transitioning `pending -> redeemed` (`delivered: false`), so delayed winners ALWAYS
    //    receive a strictly newer sequence than prior commits and enter the active 4 keys.
    const prefix = storeKeyDbPrefix(params.clientId);
    const prefixLen = prefix.length;
    const storeKeyRange = sqlPrefixRange(prefix);
    const pendingRange = sqlPrefixRange(pendingDbPrefix());
    const commitRevision = crypto.randomUUID();
    const floorSeq = Math.max(1, Math.trunc(midNow));
    try {
      const updated = await execDb
        .updateTable("options")
        .set({
          value: sql<string>`json_object(
            'status', 'redeemed',
            'delivered', json('false'),
            'deliveryOwner', NULL,
            'clientId', ${params.record.clientId},
            'challenge', ${params.record.challenge},
            'expiresAt', ${params.record.expiresAt},
            'winningKeyHash', ${keyHash},
            'candidateOption', ${candidateOption},
            'commitSeq', (
              SELECT CASE
                WHEN COALESCE(MAX(seq), 0) >= ${floorSeq} THEN COALESCE(MAX(seq), 0) + 1
                ELSE ${floorSeq}
              END FROM (
                SELECT CAST(json_extract(value, '$.commitSeq') AS INTEGER) AS seq
                FROM options
                WHERE name >= ${pendingRange.start}
                  AND name < ${pendingRange.end}
                  AND json_extract(value, '$.status') = 'redeemed'
                  AND json_extract(value, '$.clientId') = ${params.clientId}
                  AND json_type(value, '$.commitSeq') IN ('integer', 'real')
                UNION ALL
                SELECT CAST(substr(name, ${prefixLen + 1}, 16) AS INTEGER) AS seq
                FROM options
                WHERE name >= ${storeKeyRange.start}
                  AND name < ${storeKeyRange.end}
                  AND json_type(value) = 'text'
              )
            )
          )`,
          revision: commitRevision,
        })
        .where("name", "=", params.pendingKey)
        .where("revision", "=", params.expectedRevision)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows ?? 0n) === 0) {
        await opts.delete(candidateOption).catch(() => {});
        return { status: "conflict" };
      }
    } catch (error) {
      // Ambiguous commit ack: verify whether THIS exact caller's unique `keyHash` won the commit.
      const after = await opts.getVersioned(params.pendingKey).catch(() => "unknown" as const);
      if (after === "unknown") {
        // Readback also failed: keep `candidateOption` and `delivered: false` intact so one
        // PKCE-verified retry can recover the winning key after this caller receives 503.
        throw error;
      }
      if (!after) {
        await opts.delete(candidateOption).catch(() => {});
        return { status: "conflict" };
      }
      if (!isRedeemedConnection(after.value) || after.value.winningKeyHash !== keyHash) {
        await opts.delete(candidateOption).catch(() => {});
        if (isPlainObject(after.value) && after.value.status === "redeemed") {
          return { status: "conflict" };
        }
        throw error;
      }
    }
    // 4) Exclusive delivery claim: read back the committed record (with its SQL-assigned `commitSeq`)
    //    and atomically claim `delivered: false -> true` with a unique `deliveryOwner`. If a concurrent
    //    recovery already claimed or deleted the marker, return conflict (zero duplicate delivery).
    const committedRow = await opts.getVersioned(params.pendingKey);
    if (
      !committedRow ||
      !isRedeemedConnection(committedRow.value) ||
      committedRow.value.winningKeyHash !== keyHash ||
      committedRow.value.delivered
    ) {
      return { status: "conflict" };
    }
    const claim = await claimDbConnectDelivery(opts, params.pendingKey, committedRow.revision, committedRow.value);
    if (claim.status === "conflict") {
      return { status: "conflict" };
    }
    // 5) Best-effort post-claim materialization & cleanup: write plain string under `commitSeq`
    //    BEFORE deleting the candidate and redeemed marker.
    await finalizeDbConnectMaterialization(execDb, opts, {
      clientId: params.clientId,
      service: params.service,
      pendingKey: params.pendingKey,
      claimedRevision: claim.revision,
      record: claim.record,
      storeKey: params.storeKey,
    });
    return { status: "ok", storeKey: params.storeKey };
  };

  try {
    return await db.transaction().execute((trx) => runTransactional(trx as unknown as Db));
  } catch (error) {
    if (error instanceof Error && /transactions are not supported/iu.test(error.message)) {
      return await runNonTransactional(db);
    }
    throw error;
  }
}

/** The business owner's Approve is pretend: the first check after Connect finds it approved. */
async function connectToken(
  snap: RequestMeta,
  localBody: LocalBodySnapshot,
  localState: LocalStandInState,
): Promise<Response> {
  try {
    if (snap.signal?.aborted) {
      releaseLocalReader(localBody, true);
      return json({ error: "temporarily_unavailable" }, 503);
    }
    const parsed = await readJson(snap, localBody);
    if (snap.signal?.aborted || (!parsed.ok && parsed.aborted)) {
      releaseLocalReader(localBody, true);
      return json({ error: "temporarily_unavailable" }, 503);
    }
    if (!parsed.ok) return json({ error: "invalid_request" }, 400);
    const body = parsed.value;
    if (
      !isClientId(body.client_id) ||
      typeof body.connection_id !== "string" ||
      typeof body.code_verifier !== "string" ||
      !PKCE_CODE_VERIFIER.test(body.code_verifier)
    ) {
      return json({ error: "invalid_request" }, 400);
    }
    const connectionId = body.connection_id;
    const clientId = body.client_id;
    const idMatch = PENDING_CONNECTION_ID.exec(connectionId);
    if (!idMatch) return json({ error: "invalid_request" }, 400);
    const parsedExpiresAt = Number(idMatch[1]);
    if (!Number.isFinite(parsedExpiresAt)) return json({ error: "invalid_request" }, 400);
    const verifierChallengeBytes = encoder.encode(base64url(sha256Sync(body.code_verifier)));

    const client = SERVICES[clientId];
    const db = getRequestContext()?.db as Db | undefined;
    let signed: { accessToken: string; exp: number; expiresIn: number } | null;
    if (db) {
      const options = new OptionsRepository(db as ConstructorParameters<typeof OptionsRepository>[0]);
      const pendingKey = pendingDbOptionKey(parsedExpiresAt, connectionId);
      let found: { value: unknown; revision: string } | null;
      try {
        found = await options.getVersioned(pendingKey);
      } catch {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      if (snap.signal?.aborted) {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      if (!found) {
        return json({ error: "invalid_request" }, 400);
      }
      if (isRedeemedConnection(found.value)) {
        const redeemed = found.value;
        if (
          redeemed.delivered ||
          redeemed.clientId !== clientId ||
          redeemed.expiresAt !== parsedExpiresAt ||
          !constantTimeEqual(encoder.encode(redeemed.challenge), verifierChallengeBytes)
        ) {
          return json({ error: "invalid_request" }, 400);
        }
        const now = Date.now();
        if (now >= redeemed.expiresAt) {
          await options.compareAndSet(pendingKey, found.revision, { ...redeemed, delivered: true }).catch(() => {});
          return json({ error: "expired_token" }, 400);
        }
        if (redeemed.expiresAt > now + CONNECT_MS) {
          return json({ error: "invalid_request" }, 400);
        }
        // Read and hash-verify the committed store key BEFORE atomically claiming single-use delivery.
        let recoveredKey: string | null = null;
        try {
          const candRaw = await options.get(redeemed.candidateOption);
          if (typeof candRaw === "string") {
            recoveredKey = candRaw;
          } else if (isPlainObject(candRaw) && typeof candRaw.key === "string") {
            recoveredKey = candRaw.key;
          }
          if (!recoveredKey) {
            const flatOption = storeKeyOptionForSeq(clientId, redeemed.commitSeq, redeemed.winningKeyHash);
            const ordRaw = await options.get(flatOption);
            if (typeof ordRaw === "string") recoveredKey = ordRaw;
          }
        } catch {
          return json({ error: "temporarily_unavailable" }, 503);
        }
        if (!recoveredKey || base64url(sha256Sync(recoveredKey)) !== redeemed.winningKeyHash) {
          return json({ error: "invalid_request" }, 400);
        }
        let keyMaterial: SigningKeyMaterial;
        try {
          keyMaterial = await resolveSigningKey(localState);
          signed = await signFreshAccessToken(keyMaterial, client.connectAudience, `${client.service}:admin`);
        } catch {
          return json({ error: "temporarily_unavailable" }, 503);
        }
        if (!signed || snap.signal?.aborted) {
          return json({ error: "temporarily_unavailable" }, 503);
        }
        const beforeClaim = Date.now();
        if (beforeClaim >= redeemed.expiresAt) {
          await options.compareAndSet(pendingKey, found.revision, { ...redeemed, delivered: true }).catch(() => {});
          return json({ error: "expired_token" }, 400);
        }
        if (redeemed.expiresAt > beforeClaim + CONNECT_MS) {
          return json({ error: "invalid_request" }, 400);
        }
        if (remainingTokenSeconds(signed.exp) < 60) {
          return json({ error: "temporarily_unavailable" }, 503);
        }
        let claim: DeliveryClaimOutcome;
        try {
          claim = await claimDbConnectDelivery(options, pendingKey, found.revision, redeemed);
        } catch {
          return json({ error: "temporarily_unavailable" }, 503);
        }
        if (claim.status === "conflict") {
          return json({ error: "invalid_request" }, 400);
        }
        // Best-effort post-recovery materialization & cleanup.
        await finalizeDbConnectMaterialization(db, options, {
          clientId,
          service: client.service,
          pendingKey,
          claimedRevision: claim.revision,
          record: claim.record,
          storeKey: recoveredKey,
        });
        return json({
          access_token: signed.accessToken,
          token_type: "Bearer",
          expires_in: Math.max(0, remainingTokenSeconds(signed.exp)),
          site_id: PLAYGROUND_SITE_ID,
          store_key: recoveredKey,
        });
      }
      if (!isPendingConnection(found.value)) {
        return json({ error: "invalid_request" }, 400);
      }
      const record = found.value;
      if (
        record.clientId !== clientId ||
        record.expiresAt !== parsedExpiresAt ||
        !constantTimeEqual(encoder.encode(record.challenge), verifierChallengeBytes)
      ) {
        return json({ error: "invalid_request" }, 400);
      }
      const now = Date.now();
      if (now >= record.expiresAt) {
        await options.compareAndDelete(pendingKey, found.revision).catch(() => {});
        return json({ error: "expired_token" }, 400);
      }
      if (record.expiresAt > now + CONNECT_MS) {
        return json({ error: "invalid_request" }, 400);
      }
      // Sign BEFORE committing redemption so signing failure or pre-commit abort leaves the pending
      // record intact and retryable, and never writes store_key or tour progress.
      let keyMaterial: SigningKeyMaterial;
      try {
        keyMaterial = await resolveSigningKey(localState);
        signed = await signFreshAccessToken(keyMaterial, client.connectAudience, `${client.service}:admin`);
      } catch {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      if (!signed || snap.signal?.aborted) {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      const beforeConsume = Date.now();
      if (beforeConsume >= record.expiresAt) {
        await options.compareAndDelete(pendingKey, found.revision).catch(() => {});
        return json({ error: "expired_token" }, 400);
      }
      if (record.expiresAt > beforeConsume + CONNECT_MS) {
        return json({ error: "invalid_request" }, 400);
      }
      if (remainingTokenSeconds(signed.exp) < 60) {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      const storeKey = mintStandInStoreKey();
      let outcome: CommitRedemptionOutcome;
      try {
        outcome = await commitConnectRedemption(db, {
          clientId,
          pendingKey,
          record,
          expectedRevision: found.revision,
          service: client.service,
          storeKey,
          signedExp: signed.exp,
          signal: snap.signal,
        });
      } catch (error) {
        if (isAbortError(error)) return json({ error: "temporarily_unavailable" }, 503);
        if (error instanceof RollbackRedemptionError) {
          if (error.reason === "expired") {
            await options.compareAndDelete(pendingKey, found.revision).catch(() => {});
            return json({ error: "expired_token" }, 400);
          }
          if (error.reason === "invalid") return json({ error: "invalid_request" }, 400);
          return json({ error: "temporarily_unavailable" }, 503);
        }
        return json({ error: "temporarily_unavailable" }, 503);
      }
      if (outcome.status === "conflict") return json({ error: "invalid_request" }, 400);
      if (outcome.status === "expired") return json({ error: "expired_token" }, 400);
      // Never return 400/503 or discard the response after commitConnectRedemption already consumed
      // the pending ID and persisted store_key; sample expires_in AFTER commit.
      return json({
        access_token: signed.accessToken,
        token_type: "Bearer",
        expires_in: Math.max(0, remainingTokenSeconds(signed.exp)),
        site_id: PLAYGROUND_SITE_ID,
        store_key: outcome.storeKey,
      });
    } else {
      const record = localState.pendingConnections.get(connectionId);
      if (!record) return json({ error: "invalid_request" }, 400);
      if (
        record.clientId !== clientId ||
        record.expiresAt !== parsedExpiresAt ||
        !constantTimeEqual(encoder.encode(record.challenge), verifierChallengeBytes)
      ) {
        return json({ error: "invalid_request" }, 400);
      }
      const now = Date.now();
      if (now >= record.expiresAt) {
        localState.pendingConnections.delete(connectionId);
        return json({ error: "expired_token" }, 400);
      }
      if (record.expiresAt > now + CONNECT_MS) {
        return json({ error: "invalid_request" }, 400);
      }
      if (snap.signal?.aborted) {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      // Sign BEFORE deleting the pending ID so a signing error or abort leaves the ID retryable.
      let keyMaterial: SigningKeyMaterial;
      try {
        keyMaterial = await resolveSigningKey(localState);
        signed = await signFreshAccessToken(keyMaterial, client.connectAudience, `${client.service}:admin`);
      } catch {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      if (!signed || snap.signal?.aborted) {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      const beforeConsume = Date.now();
      if (beforeConsume >= record.expiresAt) {
        localState.pendingConnections.delete(connectionId);
        return json({ error: "expired_token" }, 400);
      }
      if (record.expiresAt > beforeConsume + CONNECT_MS) {
        return json({ error: "invalid_request" }, 400);
      }
      const expiresIn = remainingTokenSeconds(signed.exp);
      if (expiresIn <= 0) {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      // Map.delete is synchronous and atomic across concurrent calls that raced across `await signFreshAccessToken`.
      if (!localState.pendingConnections.delete(connectionId)) {
        return json({ error: "invalid_request" }, 400);
      }
      pruneLocalPendingConnections(localState.pendingConnections, beforeConsume, false);
      const storeKey = mintStandInStoreKey();
      const activeKeys = localState.issuedStoreKeys.get(clientId) ?? [];
      activeKeys.push(storeKey);
      while (activeKeys.length > MAX_ACTIVE_STORE_KEYS_PER_CLIENT) activeKeys.shift();
      localState.issuedStoreKeys.set(clientId, activeKeys);
      return json({
        access_token: signed.accessToken,
        token_type: "Bearer",
        expires_in: Math.max(0, remainingTokenSeconds(signed.exp)),
        site_id: PLAYGROUND_SITE_ID,
        store_key: storeKey,
      });
    }
  } finally {
    releaseLocalReader(localBody, Boolean(snap.signal?.aborted));
  }
}

async function storePass(
  presentedStoreKey: string,
  clientId: ClientId,
  snap: RequestMeta,
  localBody: LocalBodySnapshot,
  env: Record<string, unknown>,
  localState: LocalStandInState,
): Promise<Response> {
  try {
    if (snap.signal?.aborted) {
      releaseLocalReader(localBody, true);
      return json({ error: "temporarily_unavailable" }, 503);
    }
    const parsed = await readJson(snap, localBody);
    if (snap.signal?.aborted || (!parsed.ok && parsed.aborted)) {
      releaseLocalReader(localBody, true);
      return json({ error: "temporarily_unavailable" }, 503);
    }
    if (!parsed.ok) return json({ error: "site_mismatch" }, 403);
    // Re-verify the presented store_key AFTER reading a potentially stalled body stream so a key
    // rotated out during the read cannot mint a fresh pass.
    let recheckedClientId: ClientId | null;
    try {
      recheckedClientId = await resolveConnectedClientIdForStoreKey(presentedStoreKey, localState);
    } catch {
      return json({ error: "temporarily_unavailable" }, 503);
    }
    if (snap.signal?.aborted) return json({ error: "temporarily_unavailable" }, 503);
    if (recheckedClientId !== clientId) return json({ error: "invalid_token" }, 401);
    const body = parsed.value;
    if (body.site_id !== PLAYGROUND_SITE_ID) return json({ error: "site_mismatch" }, 403);
    const allowed = SERVICES[clientId].passes.some(([scope, audience]) => scope === body.scope && audience === body.audience);
    if (!allowed) return json({ error: "service_not_enabled" }, 403);
    // Commerce's checkout pass stays a local stand-in JWT here so no caller can extract the real
    // playground Payments pass directly; guardedPayments exchanges PAYMENTS_STORE_KEY only after
    // verifying the stand-in checkout pass, active visitor session, route, method, attemptId, and bounded body.
    if (clientId === "dinkus-commerce-emdash" && body.scope === "payments:checkout") {
      const config = readPaymentsConfig(env);
      if (!playgroundCheckoutConfigured(env) || !config) return json({ error: "service_not_enabled" }, 403);
      let signed: { accessToken: string; exp: number; expiresIn: number } | null;
      try {
        const keyMaterial = await resolveSigningKey(localState);
        signed = await signFreshAccessToken(keyMaterial, "dinkus-payments", "payments:checkout", { playground_checkout: true });
      } catch {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      if (!signed || snap.signal?.aborted) return json({ error: "temporarily_unavailable" }, 503);
      const expiresIn = remainingTokenSeconds(signed.exp);
      if (expiresIn <= 0) return json({ error: "temporarily_unavailable" }, 503);
      return json({ access_token: signed.accessToken, token_type: "Bearer", expires_in: expiresIn });
    }
    let signed: { accessToken: string; exp: number; expiresIn: number } | null;
    try {
      const keyMaterial = await resolveSigningKey(localState);
      signed = await signFreshAccessToken(keyMaterial, body.audience as string, body.scope as string);
    } catch {
      return json({ error: "temporarily_unavailable" }, 503);
    }
    if (!signed || snap.signal?.aborted) return json({ error: "temporarily_unavailable" }, 503);
    const expiresIn = remainingTokenSeconds(signed.exp);
    if (expiresIn <= 0) return json({ error: "temporarily_unavailable" }, 503);
    return json({ access_token: signed.accessToken, token_type: "Bearer", expires_in: expiresIn });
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
): Promise<ReadTextResult> {
  if (signal?.aborted) {
    reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // Ignore if reader lock cannot be released while cancellation settles.
    }
    return { ok: false, aborted: true };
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
      if (aborted || signal?.aborted) return { ok: false, aborted: true };
      const next = await reader.read();
      if (aborted || signal?.aborted) return { ok: false, aborted: true };
      if (next.done) break;
      const isUint8Chunk =
        next.value instanceof Uint8Array ||
        (ArrayBuffer.isView(next.value) && Object.prototype.toString.call(next.value) === "[object Uint8Array]");
      if (!isUint8Chunk) {
        reader.cancel().catch(() => {});
        return { ok: false, aborted: false };
      }
      const chunkSlice = readTypedArraySlice(next.value);
      if (!chunkSlice || chunkSlice.byteOffset < 0 || chunkSlice.byteLength < 0 ||
          chunkSlice.byteOffset + chunkSlice.byteLength > backingBufferByteLength(chunkSlice.buffer)) {
        reader.cancel().catch(() => {});
        return { ok: false, aborted: false };
      }
      const chunkLen = chunkSlice.byteLength;
      if (chunkLen === 0) {
        emptyChunks += 1;
        if (emptyChunks > MAX_EMPTY_STREAM_CHUNKS) {
          reader.cancel().catch(() => {});
          return { ok: false, aborted: false };
        }
        continue;
      }
      const needed = size + chunkLen;
      if (needed > limit) {
        reader.cancel().catch(() => {});
        return { ok: false, aborted: false };
      }
      if (needed > buffer.byteLength) {
        const nextCapacity = Math.min(limit, Math.max(needed, buffer.byteLength * 2));
        const grown = new Uint8Array(nextCapacity);
        grown.set(buffer.subarray(0, size));
        buffer = grown;
      }
      buffer.set(new Uint8Array(chunkSlice.buffer, chunkSlice.byteOffset, chunkLen), size);
      size = needed;
    }
  } catch (error) {
    return { ok: false, aborted: aborted || Boolean(signal?.aborted) || isAbortError(error) };
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore if reader lock cannot be released while a cancelled read settles.
    }
  }
  try {
    return { ok: true, text: fatalUtf8.decode(buffer.subarray(0, size)) };
  } catch {
    return { ok: false, aborted: false };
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
  if ((snap.rawBody === undefined || snap.rawBody === null) && snap.isRequest && !readRequestBodyUsed(input as Request)) {
    const reqBody = readRequestBody(input as Request);
    if (!reqBody) return;
    const reader = lockUndisturbedStream(snap.href, reqBody);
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
  options: {
    swapRealPass?: boolean;
    standInExp?: number;
    lockedLocalBody?: LocalBodySnapshot;
    resolveRealPass?: typeof getStorePass;
  } = {},
): Promise<Response> {
  const unavailable = () => json({ error: { code: "UNAVAILABLE", message: "Playground checkout is unavailable." } }, 503);
  if (snap.signal?.aborted) {
    if (options.lockedLocalBody) {
      releaseLocalReader(options.lockedLocalBody, true);
    } else {
      cancelUndisturbedBodyStream(input, snap);
    }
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

  // Validate and read/lock the body within the 128 KiB ceiling before exchanging a real pass or dispatching.
  let bodyText: string;
  if (options.lockedLocalBody) {
    const localBody = options.lockedLocalBody;
    if (localBody.oversized || localBody.unavailable) return unavailable();
    if (typeof localBody.body === "string") {
      if (exceedsUtf8Bytes(localBody.body, MAX_PAYMENTS_REQUEST_BYTES)) return unavailable();
      bodyText = localBody.body;
    } else if (localBody.body instanceof Uint8Array) {
      if (localBody.body.byteLength > MAX_PAYMENTS_REQUEST_BYTES) return unavailable();
      try {
        bodyText = fatalUtf8.decode(localBody.body);
      } catch {
        return unavailable();
      }
    } else if (localBody.body instanceof URLSearchParams) {
      const serialized = serializeBoundedSearchParams(localBody.body, MAX_PAYMENTS_REQUEST_BYTES);
      if (serialized === null) return unavailable();
      bodyText = serialized;
    } else if (localBody.body instanceof Blob) {
      if (readBlobSize(localBody.body) > MAX_PAYMENTS_REQUEST_BYTES) return unavailable();
      const read = await readBoundedReaderText(openBlobReader(localBody.body), MAX_PAYMENTS_REQUEST_BYTES, snap.signal);
      if (!read.ok) return unavailable();
      bodyText = read.text;
    } else if (localBody.lockedReader) {
      const read = await readBoundedReaderText(localBody.lockedReader, MAX_PAYMENTS_REQUEST_BYTES, snap.signal);
      if (!read.ok) return unavailable();
      bodyText = read.text;
    } else if (snap.rawBody === undefined || snap.rawBody === null) {
      if (!snap.isRequest || readRequestBodyUsed(input as Request)) return unavailable();
      bodyText = "";
    } else {
      return unavailable();
    }
  } else {
    const rawBody = snap.rawBody;
    if (typeof rawBody === "string") {
      if (exceedsUtf8Bytes(rawBody, MAX_PAYMENTS_REQUEST_BYTES)) return unavailable();
      bodyText = rawBody;
    } else if (isNativeArrayBuffer(rawBody) || ArrayBuffer.isView(rawBody)) {
      const copied = copyBoundedBinaryView(rawBody, MAX_PAYMENTS_REQUEST_BYTES);
      if (!copied) return unavailable();
      try {
        bodyText = fatalUtf8.decode(copied);
      } catch {
        return unavailable();
      }
    } else if (rawBody instanceof URLSearchParams) {
      const serialized = serializeBoundedSearchParams(rawBody, MAX_PAYMENTS_REQUEST_BYTES);
      if (serialized === null) return unavailable();
      bodyText = serialized;
    } else if (rawBody instanceof Blob) {
      if (readBlobSize(rawBody) > MAX_PAYMENTS_REQUEST_BYTES) return unavailable();
      const read = await readBoundedReaderText(openBlobReader(rawBody), MAX_PAYMENTS_REQUEST_BYTES, snap.signal);
      if (!read.ok) return unavailable();
      bodyText = read.text;
    } else if (rawBody instanceof ReadableStream) {
      const reader = lockUndisturbedStream(snap.href, rawBody as ReadableStream<Uint8Array>);
      if (!reader) return unavailable();
      const read = await readBoundedReaderText(reader, MAX_PAYMENTS_REQUEST_BYTES, snap.signal);
      if (!read.ok) return unavailable();
      bodyText = read.text;
    } else if (rawBody === undefined || rawBody === null) {
      if (!snap.isRequest || readRequestBodyUsed(input as Request)) return unavailable();
      const reqBody = readRequestBody(input as Request);
      if (reqBody) {
        const reader = lockUndisturbedStream(snap.href, reqBody);
        if (!reader) return unavailable();
        const read = await readBoundedReaderText(reader, MAX_PAYMENTS_REQUEST_BYTES, snap.signal);
        if (!read.ok) return unavailable();
        bodyText = read.text;
      } else {
        bodyText = "";
      }
    } else {
      return unavailable();
    }
  }

  const outboundInit = initFromMeta(snap, bodyText);
  const outboundHeaders = outboundInit.headers as Headers;
  outboundHeaders.delete("content-length");
  delete (outboundInit as RequestInitWithDuplex).duplex;
  let attemptLease: ReservedCheckoutAttempt | null = null;
  try {
    if (snap.signal?.aborted) return unavailable();
    if (options.swapRealPass && options.standInExp !== undefined && Date.now() / 1000 >= options.standInExp) {
      return json({ error: "invalid_token" }, 401);
    }
    // Validate attemptId, visitor attempt binding, and atomically reserve new session creation
    // for ALL checkout calls (both pass swaps and direct real-bearer calls) BEFORE broker/Payments I/O.
    attemptLease = await reserveCheckoutAttempt(env, snap.url.pathname, bodyText);
    if (!attemptLease) {
      return unavailable();
    }
    if (options.swapRealPass) {
      if (snap.signal?.aborted) return unavailable();
      if (options.standInExp !== undefined && Date.now() / 1000 >= options.standInExp) {
        return json({ error: "invalid_token" }, 401);
      }
      const realPass = await (options.resolveRealPass ?? getStorePass)(config);
      if (snap.signal?.aborted || !realPass) return unavailable();
      if (options.standInExp !== undefined && Date.now() / 1000 >= options.standInExp) {
        return json({ error: "invalid_token" }, 401);
      }
      if (!(await attemptLease.verify(() => playgroundNow(env)))) return unavailable();
      if (snap.signal?.aborted) return unavailable();
      if (options.standInExp !== undefined && Date.now() / 1000 >= options.standInExp) {
        return json({ error: "invalid_token" }, 401);
      }
      outboundHeaders.set("authorization", `Bearer ${realPass}`);
    } else {
      if (snap.signal?.aborted) return unavailable();
      if (!(await attemptLease.verify(() => playgroundNow(env)))) return unavailable();
      if (snap.signal?.aborted) return unavailable();
    }
    // Pass `attemptLease` and synchronous `assertReadyBeforeFetch` into `playgroundPaymentsFetch`
    // so there are ZERO awaits between the final JWT expiry/abort check and actual Payments dispatch.
    return await playgroundPaymentsFetch(env, {
      fetchImpl: realFetch,
      attemptLease,
      assertReadyBeforeFetch: () => assertGuardReadyBeforeFetch(snap, Boolean(options.swapRealPass), options.standInExp),
    })(snap.href, outboundInit);
  } catch (error) {
    if (error instanceof StandInTokenExpiredError) return json({ error: "invalid_token" }, 401);
    return unavailable();
  } finally {
    if (attemptLease) await attemptLease.release().catch(() => {});
  }
}

class StandInTokenExpiredError extends Error {}

function assertGuardReadyBeforeFetch(
  snap: RequestMeta,
  swapRealPass: boolean,
  standInExp: number | undefined,
): void {
  if (snap.signal?.aborted) throw new Error("Checkout aborted");
  if (swapRealPass && standInExp !== undefined && Date.now() / 1000 >= standInExp) {
    throw new StandInTokenExpiredError("Stand-in token expired");
  }
}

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
  shippedKey?: string;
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
        const parsed = await readJson(snap, localBody);
        if (snap.signal?.aborted || (!parsed.ok && parsed.aborted)) {
          releaseLocalReader(localBody, true);
          return json({ error: { code: "INTERNAL", message: "aborted" } }, 503);
        }
        const request = parsed.ok ? parsed.value : {};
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
        await store.orders.put(id, { ...data, revision: current.version + 1, completed: { at, carrier: "USPS", tracking }, shippedKey: `${at} ${orderId}` });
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
        const { completed: _completed, shippedKey: _shippedKey, ...reopened } = data;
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

type RequestInitWithDuplex = RequestInit & { duplex?: "half"; cf?: unknown };

type RequestInitSnapshot = Readonly<{
  hasHeaders: boolean;
  method: string | undefined;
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
  cf: unknown;
  hasCf: boolean;
  body: BodyInit | null | undefined;
}>;

type RequestMeta = Readonly<{
  url: URL;
  hostname: string;
  origin: string;
  href: string;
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
  rawInit: RequestInitSnapshot;
  hasEffectiveInit: boolean;
  isRequest: boolean;
}>;

type LocalBodySnapshot = Readonly<{
  body: BodyInit | null | undefined;
  oversized: boolean;
  unavailable: boolean;
  lockedReader: ReadableStreamDefaultReader<Uint8Array> | null;
}>;

function nativeGetter<T, R>(proto: object, prop: string): ((target: T) => R) | null {
  const getter = Object.getOwnPropertyDescriptor(proto, prop)?.get;
  return typeof getter === "function" ? (target: T) => getter.call(target) as R : null;
}

const requestUrlGetter = nativeGetter<Request, string>(Request.prototype, "url");
const requestMethodGetter = nativeGetter<Request, string>(Request.prototype, "method");
const requestHeadersGetter = nativeGetter<Request, Headers>(Request.prototype, "headers");
const requestSignalGetter = nativeGetter<Request, AbortSignal>(Request.prototype, "signal");
const requestRedirectGetter = nativeGetter<Request, RequestRedirect>(Request.prototype, "redirect");
const requestCredentialsGetter = nativeGetter<Request, RequestCredentials>(Request.prototype, "credentials");
const requestModeGetter = nativeGetter<Request, RequestMode>(Request.prototype, "mode");
const requestIntegrityGetter = nativeGetter<Request, string>(Request.prototype, "integrity");
const requestReferrerGetter = nativeGetter<Request, string>(Request.prototype, "referrer");
const requestReferrerPolicyGetter = nativeGetter<Request, ReferrerPolicy>(Request.prototype, "referrerPolicy");
const requestKeepaliveGetter = nativeGetter<Request, boolean>(Request.prototype, "keepalive");
const requestCacheGetter = nativeGetter<Request, RequestCache>(Request.prototype, "cache");
const requestBodyUsedGetter = nativeGetter<Request, boolean>(Request.prototype, "bodyUsed");
const requestBodyGetter = nativeGetter<Request, ReadableStream<Uint8Array> | null>(Request.prototype, "body");
const urlHrefGetter = nativeGetter<URL, string>(URL.prototype, "href");
const headersEntries = Headers.prototype.entries;
const urlSearchParamsEntries = URLSearchParams.prototype.entries;
const urlSearchParamsToString = URLSearchParams.prototype.toString;
const readableStreamGetReader = ReadableStream.prototype.getReader;
const blobSizeGetter = nativeGetter<Blob, number>(Blob.prototype, "size");
const blobStreamMethod = Blob.prototype.stream;
const arrayBufferByteLengthGetter = nativeGetter<ArrayBuffer, number>(ArrayBuffer.prototype, "byteLength");
const sharedArrayBufferByteLengthGetter = typeof SharedArrayBuffer === "function"
  ? nativeGetter<SharedArrayBuffer, number>(SharedArrayBuffer.prototype, "byteLength")
  : null;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayBufferGetter = nativeGetter<ArrayBufferView, ArrayBufferLike>(typedArrayProto, "buffer");
const typedArrayByteOffsetGetter = nativeGetter<ArrayBufferView, number>(typedArrayProto, "byteOffset");
const typedArrayByteLengthGetter = nativeGetter<ArrayBufferView, number>(typedArrayProto, "byteLength");
const dataViewBufferGetter = nativeGetter<DataView, ArrayBufferLike>(DataView.prototype, "buffer");
const dataViewByteOffsetGetter = nativeGetter<DataView, number>(DataView.prototype, "byteOffset");
const dataViewByteLengthGetter = nativeGetter<DataView, number>(DataView.prototype, "byteLength");

function readNativeGetter<T extends object, R>(
  target: T,
  localGetter: ((t: T) => R) | null,
): R | undefined {
  if (!localGetter) return undefined;
  try {
    return localGetter(target);
  } catch {
    return undefined;
  }
}

function tryReadNativeUrlHref(value: unknown): string | null {
  if (typeof value !== "object" || value === null || !urlHrefGetter) return null;
  try {
    const href = urlHrefGetter(value as URL);
    return typeof href === "string" ? href : null;
  } catch {
    return null;
  }
}

/**
 * Genuine `Request` (including subclasses) brand check via the captured native `Request.prototype.url`
 * descriptor ONLY — never trusts caller-controlled `Symbol.toStringTag` or prototype lookups.
 */
function isNativeRequest(value: unknown): value is Request {
  if (typeof value !== "object" || value === null) return false;
  if (requestUrlGetter) {
    try {
      return typeof requestUrlGetter(value as Request) === "string";
    } catch {
      return false;
    }
  }
  return value instanceof Request;
}

const readRequestUrl = (req: Request): string => readNativeGetter(req, requestUrlGetter) ?? "";
const readRequestMethod = (req: Request): string => readNativeGetter(req, requestMethodGetter) ?? "GET";
const readRequestHeaders = (req: Request): Headers | undefined => readNativeGetter(req, requestHeadersGetter);
const readRequestSignal = (req: Request): AbortSignal | undefined => readNativeGetter(req, requestSignalGetter);
const readRequestRedirect = (req: Request): RequestRedirect | undefined => readNativeGetter(req, requestRedirectGetter);
const readRequestCredentials = (req: Request): RequestCredentials | undefined => readNativeGetter(req, requestCredentialsGetter);
const readRequestMode = (req: Request): RequestMode | undefined => readNativeGetter(req, requestModeGetter);
const readRequestIntegrity = (req: Request): string | undefined => readNativeGetter(req, requestIntegrityGetter);
const readRequestReferrer = (req: Request): string | undefined => readNativeGetter(req, requestReferrerGetter);
const readRequestReferrerPolicy = (req: Request): ReferrerPolicy | undefined => readNativeGetter(req, requestReferrerPolicyGetter);
const readRequestKeepalive = (req: Request): boolean | undefined => readNativeGetter(req, requestKeepaliveGetter);
const readRequestCache = (req: Request): RequestCache | undefined => readNativeGetter(req, requestCacheGetter);
const readRequestBodyUsed = (req: Request): boolean => readNativeGetter(req, requestBodyUsedGetter) ?? false;
const readRequestBody = (req: Request): ReadableStream<Uint8Array> | null => readNativeGetter(req, requestBodyGetter) ?? null;
const readBlobSize = (blob: Blob): number => (blobSizeGetter ? blobSizeGetter(blob) : blob.size);
const openBlobReader = (blob: Blob): ReadableStreamDefaultReader<Uint8Array> =>
  readableStreamGetReader.call(blobStreamMethod.call(blob)) as ReadableStreamDefaultReader<Uint8Array>;

function isNativeArrayBuffer(value: unknown): value is ArrayBuffer {
  if (!arrayBufferByteLengthGetter) return value instanceof ArrayBuffer;
  try {
    arrayBufferByteLengthGetter(value as ArrayBuffer);
    return true;
  } catch {
    return false;
  }
}

function readDataViewSlice(
  value: ArrayBufferView,
): { buffer: ArrayBufferLike; byteOffset: number; byteLength: number } | null {
  if (!dataViewBufferGetter || !dataViewByteOffsetGetter || !dataViewByteLengthGetter) {
    return value instanceof DataView
      ? { buffer: value.buffer, byteOffset: value.byteOffset, byteLength: value.byteLength }
      : null;
  }
  try {
    return {
      buffer: dataViewBufferGetter(value as DataView),
      byteOffset: dataViewByteOffsetGetter(value as DataView),
      byteLength: dataViewByteLengthGetter(value as DataView),
    };
  } catch {
    return null;
  }
}

function readTypedArraySlice(
  value: ArrayBufferView,
): { buffer: ArrayBufferLike; byteOffset: number; byteLength: number } | null {
  if (!typedArrayBufferGetter || !typedArrayByteOffsetGetter || !typedArrayByteLengthGetter) {
    return { buffer: value.buffer, byteOffset: value.byteOffset, byteLength: value.byteLength };
  }
  try {
    return {
      buffer: typedArrayBufferGetter(value),
      byteOffset: typedArrayByteOffsetGetter(value),
      byteLength: typedArrayByteLengthGetter(value),
    };
  } catch {
    return null;
  }
}

function backingBufferByteLength(buffer: ArrayBufferLike): number {
  if (arrayBufferByteLengthGetter) {
    try {
      return arrayBufferByteLengthGetter(buffer as ArrayBuffer);
    } catch {
      // Not a standard ArrayBuffer; try SharedArrayBuffer below.
    }
  }
  if (sharedArrayBufferByteLengthGetter) {
    try {
      return sharedArrayBufferByteLengthGetter(buffer as SharedArrayBuffer);
    } catch {
      // Fall through to own property when neither native getter applies.
    }
  }
  return buffer.byteLength;
}

/**
 * Copies a same-realm or cross-realm ArrayBuffer, TypedArray, or DataView using native prototype getters
 * so a shadowed `byteLength`/`byteOffset`/`buffer` accessor cannot smuggle >limit bytes or force an oversized allocation.
 */
function copyBoundedBinaryView(raw: ArrayBuffer | ArrayBufferView, limit: number): Uint8Array<ArrayBuffer> | null {
  if (isNativeArrayBuffer(raw)) {
    const byteLength = backingBufferByteLength(raw);
    if (byteLength < 0 || byteLength > limit) return null;
    const out = new Uint8Array(byteLength);
    out.set(new Uint8Array(raw, 0, byteLength));
    return out;
  }
  const slice = readDataViewSlice(raw) ?? readTypedArraySlice(raw);
  if (!slice) return null;
  const { buffer, byteOffset, byteLength } = slice;
  if (byteLength < 0 || byteLength > limit || byteOffset < 0 || byteOffset + byteLength > backingBufferByteLength(buffer)) {
    return null;
  }
  const out = new Uint8Array(byteLength);
  out.set(new Uint8Array(buffer, byteOffset, byteLength));
  return out;
}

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
  for (const [entryKey, entryValue] of urlSearchParamsEntries.call(params)) {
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

/**
 * Serializes URLSearchParams through native prototype methods so an overridden `toString()`
 * or `entries()` cannot smuggle an oversized payload past the 128 KiB limit.
 */
function serializeBoundedSearchParams(params: URLSearchParams, limit: number): string | null {
  if (urlSearchParamsExceedBytes(params, limit)) return null;
  const serialized = urlSearchParamsToString.call(params);
  return exceedsUtf8Bytes(serialized, limit) ? null : serialized;
}

/** Verifies a ReadableStream is neither locked nor disturbed (without pulling) and acquires its native reader. */
function lockUndisturbedStream(
  href: string,
  stream: ReadableStream<Uint8Array>,
): ReadableStreamDefaultReader<Uint8Array> | null {
  try {
    // Constructing a POST Request throws TypeError synchronously when `stream` is locked or disturbed,
    // without pulling a single byte from an undisturbed stream.
    new Request(href, { method: "POST", body: stream, duplex: "half" } as RequestInit);
    return readableStreamGetReader.call(stream) as ReadableStreamDefaultReader<Uint8Array>;
  } catch {
    return null;
  }
}

function canonicalHostname(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.+$/u, "");
}

function canonicalOrigin(url: URL): string {
  if (!url.hostname.endsWith(".")) return url.origin;
  const host = url.hostname.replace(/\.+$/u, "");
  return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`;
}

function captureRawInit(init: RequestInit | undefined, hasHeaders: boolean): RequestInitSnapshot {
  const extras = init as RequestInitWithDuplex | undefined;
  // Read `cf` ONCE (never twice) so one-shot getters forward their value intact.
  const cf = extras?.cf;
  const hasCf = cf !== undefined;
  return {
    hasHeaders,
    method: init?.method,
    signal: init?.signal,
    redirect: init?.redirect,
    credentials: init?.credentials,
    mode: init?.mode,
    integrity: init?.integrity,
    referrer: init?.referrer,
    referrerPolicy: init?.referrerPolicy,
    keepalive: init?.keepalive,
    cache: init?.cache,
    duplex: extras?.duplex,
    cf,
    hasCf,
    body: init?.body,
  };
}

function hasEffectiveInitFields(rawInit: RequestInitSnapshot): boolean {
  return (
    rawInit.hasHeaders ||
    rawInit.method !== undefined ||
    rawInit.signal !== undefined ||
    rawInit.redirect !== undefined ||
    rawInit.credentials !== undefined ||
    rawInit.mode !== undefined ||
    rawInit.integrity !== undefined ||
    rawInit.referrer !== undefined ||
    rawInit.referrerPolicy !== undefined ||
    rawInit.keepalive !== undefined ||
    rawInit.cache !== undefined ||
    rawInit.duplex !== undefined ||
    rawInit.hasCf ||
    rawInit.body !== undefined
  );
}

function passThroughInitFrom(rawInit: RequestInitSnapshot, headers: Headers, forceHeaders: boolean): RequestInitWithDuplex {
  return {
    ...(rawInit.method !== undefined ? { method: rawInit.method } : {}),
    ...(rawInit.hasHeaders || forceHeaders ? { headers } : {}),
    ...(rawInit.signal !== undefined ? { signal: rawInit.signal } : {}),
    ...(rawInit.redirect !== undefined ? { redirect: rawInit.redirect } : {}),
    ...(rawInit.credentials !== undefined ? { credentials: rawInit.credentials } : {}),
    ...(rawInit.mode !== undefined ? { mode: rawInit.mode } : {}),
    ...(rawInit.integrity !== undefined ? { integrity: rawInit.integrity } : {}),
    ...(rawInit.referrer !== undefined ? { referrer: rawInit.referrer } : {}),
    ...(rawInit.referrerPolicy !== undefined ? { referrerPolicy: rawInit.referrerPolicy } : {}),
    ...(rawInit.keepalive !== undefined ? { keepalive: rawInit.keepalive } : {}),
    ...(rawInit.cache !== undefined ? { cache: rawInit.cache } : {}),
    ...(rawInit.duplex !== undefined ? { duplex: rawInit.duplex } : {}),
    ...(rawInit.hasCf ? { cf: rawInit.cf } : {}),
    ...(rawInit.body !== undefined ? { body: rawInit.body } : {}),
  };
}

function hasNonCfInitFields(rawInit: RequestInitSnapshot): boolean {
  return (
    rawInit.hasHeaders ||
    rawInit.method !== undefined ||
    rawInit.signal !== undefined ||
    rawInit.redirect !== undefined ||
    rawInit.credentials !== undefined ||
    rawInit.mode !== undefined ||
    rawInit.integrity !== undefined ||
    rawInit.referrer !== undefined ||
    rawInit.referrerPolicy !== undefined ||
    rawInit.keepalive !== undefined ||
    rawInit.cache !== undefined ||
    rawInit.duplex !== undefined ||
    rawInit.body !== undefined
  );
}

/**
 * Produces a clean plain `Request` with isolated headers, preserved navigation mode + referrer/referrerPolicy
 * (including `referrer: ""`), zero subclass/shadowed own properties, and native Fetch body semantics.
 */
function buildCleanForwardedRequest(
  req: Request,
  rawInit: RequestInitSnapshot,
  headers: Headers,
  hasEffectiveInit: boolean,
): Request {
  const reqReferrer = readRequestReferrer(req);
  const reqReferrerPolicy = readRequestReferrerPolicy(req);
  const reqMode = readRequestMode(req);
  if (!hasEffectiveInit || (!hasNonCfInitFields(rawInit) && reqMode === "navigate")) {
    // Classification and forwarding are strictly synchronous (zero awaits), so `req` is untouched:
    // 1-arg `new Request(req)` preserves genuine `mode: "navigate"` and `referrerPolicy` verbatim.
    if (reqMode === "navigate") {
      return new Request(req);
    }
    return new Request(req, {
      headers: new Headers(headers),
      ...(reqReferrer !== undefined ? { referrer: reqReferrer } : {}),
      ...(reqReferrerPolicy ? { referrerPolicy: reqReferrerPolicy } : {}),
    });
  }
  const mergedInit = passThroughInitFrom(rawInit, headers, true);
  if (mergedInit.referrer === undefined && reqReferrer !== undefined) mergedInit.referrer = reqReferrer;
  if (mergedInit.referrerPolicy === undefined && reqReferrerPolicy) mergedInit.referrerPolicy = reqReferrerPolicy;
  const { cf: _cf, ...requestInit } = mergedInit;
  return new Request(req, requestInit);
}

function forwardCleanRequest(
  realFetch: typeof fetch,
  req: Request,
  rawInit: RequestInitSnapshot,
  headers: Headers,
  hasEffectiveInit: boolean,
): Promise<Response> {
  const cleanReq = buildCleanForwardedRequest(req, rawInit, headers, hasEffectiveInit);
  return rawInit.hasCf ? realFetch(cleanReq, { cf: rawInit.cf } as RequestInit) : realFetch(cleanReq);
}

function passThroughToRealFetch(realFetch: typeof fetch, input: RequestInfo | URL, snap: RequestMeta): Promise<Response> {
  if (snap.isRequest) {
    return forwardCleanRequest(realFetch, input as Request, snap.rawInit, snap.headers, snap.hasEffectiveInit);
  }
  if (!snap.hasEffectiveInit) {
    return realFetch(snap.href);
  }
  return realFetch(snap.href, passThroughInitFrom(snap.rawInit, snap.headers, false));
}

type CapturedRequest =
  | Readonly<{ kind: "parsed"; snap: RequestMeta }>
  | Readonly<{ kind: "unparsed"; rawHref: string; headers: Headers; authInfo: AuthClassification; rawInit: RequestInitSnapshot; hasEffectiveInit: boolean; isRequest: boolean; isStringInput: boolean }>;

function extractHeadersEntries(candidate: Headers): Array<[string, string]> | null {
  try {
    return Array.from(headersEntries.call(candidate));
  } catch {
    return null;
  }
}

function cloneHeadersFrom(inputHeaders: HeadersInit | undefined, req: Request | null): Headers {
  if (inputHeaders !== undefined) {
    if (typeof inputHeaders === "object" && inputHeaders !== null) {
      const nativeEntries = extractHeadersEntries(inputHeaders as Headers);
      if (nativeEntries !== null) return new Headers(nativeEntries);
    }
    return new Headers(inputHeaders);
  }
  if (req) {
    const reqHeaders = readRequestHeaders(req);
    if (reqHeaders) {
      const nativeEntries = extractHeadersEntries(reqHeaders);
      if (nativeEntries !== null) return new Headers(nativeEntries);
    }
  }
  return new Headers();
}

/**
 * Reads EVERY caller-owned `init` property ONCE FIRST (before inspecting `input`'s native URL and headers!)
 * so an `init` getter cannot mutate `Request.headers` between classification and `realFetch`, uses strictly
 * native brand checks for `URL` and `Request` (including subclasses), stringifies non-native inputs once so
 * spoofed objects never forward raw to `realFetch`, and prevents shadowed-accessor bypasses and getter TOCTOU.
 */
function resolveBaseOrigin(requestOrigin: string): string | null {
  try {
    return new URL(playgroundSiteOrigin(requestOrigin)).origin;
  } catch {
    return null;
  }
}

/** Strips WHATWG-ignored embedded ASCII tabs/CR/LF and leading/trailing C0 controls/spaces. */
function normalizeUrlPrefix(raw: string): string {
  return raw.replace(/[\t\r\n]/gu, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/gu, "");
}

const SCHEME_RELATIVE_PREFIX = /^[/\\]{2}/u;
const SINGLE_SLASH_HTTP_SCHEME = /^https?:(?:[^/\\]|[/\\](?![/\\]))/iu;

function captureRequest(input: RequestInfo | URL, init: RequestInit | undefined, baseOrigin: string | null): CapturedRequest {
  const rawHeaders = init?.headers;
  const rawInit = captureRawInit(init, rawHeaders !== undefined);
  const hasEffectiveInit = hasEffectiveInitFields(rawInit);
  let req: Request | null = null;
  let isNativeUrl = false;
  let rawHref: string;
  if (typeof input === "string") {
    rawHref = input;
  } else {
    const urlHref = tryReadNativeUrlHref(input);
    if (urlHref !== null) {
      isNativeUrl = true;
      rawHref = urlHref;
    } else if (isNativeRequest(input)) {
      req = input;
      rawHref = readRequestUrl(req);
    } else {
      rawHref = String(input);
    }
  }
  const isStringInput = typeof input === "string";
  const isRequest = req !== null;
  const headers = cloneHeadersFrom(rawHeaders, req);
  const authorization = headers.get("authorization");
  const authInfo = classifyAuthorization(authorization);
  let url: URL;
  try {
    if (isRequest || isNativeUrl) {
      url = new URL(rawHref);
    } else if (isStringInput) {
      const normalized = normalizeUrlPrefix(rawHref);
      if (baseOrigin !== null) {
        url = new URL(rawHref, baseOrigin);
      } else if (SCHEME_RELATIVE_PREFIX.test(normalized) || SINGLE_SLASH_HTTP_SCHEME.test(normalized)) {
        return { kind: "unparsed", rawHref, headers, authInfo, rawInit, hasEffectiveInit, isRequest, isStringInput };
      } else {
        url = new URL(rawHref);
      }
    } else {
      const normalized = normalizeUrlPrefix(rawHref);
      if (SCHEME_RELATIVE_PREFIX.test(normalized) || SINGLE_SLASH_HTTP_SCHEME.test(normalized)) {
        if (baseOrigin === null) {
          return { kind: "unparsed", rawHref, headers, authInfo, rawInit, hasEffectiveInit, isRequest, isStringInput };
        }
        url = new URL(rawHref, baseOrigin);
      } else {
        url = new URL(rawHref);
      }
    }
  } catch {
    return { kind: "unparsed", rawHref, headers, authInfo, rawInit, hasEffectiveInit, isRequest, isStringInput };
  }
  const hostname = canonicalHostname(url);
  const origin = canonicalOrigin(url);
  const method = (rawInit.method ?? (req ? readRequestMethod(req) : "GET")).toUpperCase();
  const signal = rawInit.signal !== undefined ? rawInit.signal : req ? readRequestSignal(req) : undefined;
  const redirect = rawInit.redirect ?? (req ? readRequestRedirect(req) : undefined);
  const credentials = rawInit.credentials ?? (req ? readRequestCredentials(req) : undefined);
  const reqMode = req ? readRequestMode(req) : undefined;
  const mode = rawInit.mode ?? (reqMode !== undefined && reqMode !== "navigate" ? reqMode : undefined);
  const integrity = rawInit.integrity !== undefined ? rawInit.integrity : req ? (readRequestIntegrity(req) || undefined) : undefined;
  const reqReferrer = req ? readRequestReferrer(req) : undefined;
  const referrer = rawInit.referrer !== undefined
    ? rawInit.referrer
    : reqReferrer !== undefined && reqReferrer !== "about:client" ? reqReferrer : undefined;
  const referrerPolicy = rawInit.referrerPolicy !== undefined
    ? rawInit.referrerPolicy
    : req ? (readRequestReferrerPolicy(req) || undefined) : undefined;
  const keepalive = rawInit.keepalive !== undefined
    ? rawInit.keepalive
    : req && readRequestKeepalive(req) ? true : undefined;
  const reqCache = req ? readRequestCache(req) : undefined;
  const cache = rawInit.cache !== undefined
    ? rawInit.cache
    : reqCache !== undefined && reqCache !== "default" ? reqCache : undefined;

  return {
    kind: "parsed",
    snap: {
      url,
      hostname,
      origin,
      href: url.href,
      method,
      headers,
      authorization,
      authInfo,
      signal,
      redirect,
      credentials,
      mode,
      integrity,
      referrer,
      referrerPolicy,
      keepalive,
      cache,
      duplex: rawInit.duplex,
      rawBody: rawInit.body,
      rawInit,
      hasEffectiveInit,
      isRequest,
    },
  };
}

/**
 * Synchronously captures a bounded body for a locally-handled route before awaiting auth/async work.
 * Enforces the 128 KiB pre-copy ceiling without copying oversized buffers, FormData, or ignored bodies,
 * and locks undisturbed streams (and native Blob streams) so competing readers or overridden accessors
 * cannot alter or steal them across async verification boundaries.
 */
function snapshotLocalBody(input: RequestInfo | URL, snap: RequestMeta, needsBody: boolean): LocalBodySnapshot {
  const rawBody = snap.rawBody;
  if (rawBody instanceof ReadableStream) {
    const reader = lockUndisturbedStream(snap.href, rawBody as ReadableStream<Uint8Array>);
    return { body: undefined, oversized: false, unavailable: reader === null, lockedReader: reader };
  }
  if ((rawBody === undefined || rawBody === null) && snap.isRequest) {
    if (readRequestBodyUsed(input as Request)) return { body: undefined, oversized: false, unavailable: true, lockedReader: null };
    const reqBody = readRequestBody(input as Request);
    if (reqBody) {
      const reader = lockUndisturbedStream(snap.href, reqBody);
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
  if (isNativeArrayBuffer(rawBody) || ArrayBuffer.isView(rawBody)) {
    const copied = copyBoundedBinaryView(rawBody, MAX_PAYMENTS_REQUEST_BYTES);
    return copied === null
      ? { body: undefined, oversized: true, unavailable: false, lockedReader: null }
      : { body: copied, oversized: false, unavailable: false, lockedReader: null };
  }
  if (rawBody instanceof URLSearchParams) {
    if (urlSearchParamsExceedBytes(rawBody, MAX_PAYMENTS_REQUEST_BYTES)) {
      return { body: undefined, oversized: true, unavailable: false, lockedReader: null };
    }
    return {
      body: new URLSearchParams(Array.from(urlSearchParamsEntries.call(rawBody))),
      oversized: false,
      unavailable: false,
      lockedReader: null,
    };
  }
  if (rawBody instanceof Blob) {
    if (readBlobSize(rawBody) > MAX_PAYMENTS_REQUEST_BYTES) {
      return { body: undefined, oversized: true, unavailable: false, lockedReader: null };
    }
    return { body: undefined, oversized: false, unavailable: false, lockedReader: openBlobReader(rawBody) };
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

function isConfiguredPaymentsHost(env: Record<string, unknown>, hostname: string): boolean {
  const config = readPaymentsConfig(env);
  if (!config) return false;
  try {
    return canonicalHostname(new URL(config.baseUrl)) === hostname;
  } catch {
    return false;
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
const STAND_IN_HOSTS = new Set([DINKUSKIT_HOST, PAYMENTS_HOST, SHIP_HOST]);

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
  options: { env: () => Record<string, unknown>; origin: () => string; resolveRealPass?: typeof getStorePass },
): typeof fetch {
  const localState: LocalStandInState = {
    pendingConnections: new Map<string, PendingConnection>(),
    issuedStoreKeys: new Map<ClientId, string[]>(),
    signingKey: undefined,
  };
  return async (input, init) => {
    const captured = captureRequest(input, init, resolveBaseOrigin(options.origin()));
    const env = options.env();
    if (captured.kind === "unparsed") {
      if (captured.authInfo.hasStandInJwt) {
        return json({ error: "invalid_token" }, 401);
      }
      const unparsedKey = classifyStoreKeyAuthSync(captured.headers.get("authorization"), captured.authInfo);
      if (unparsedKey.hasStandInKey) {
        return json({ error: "invalid_token" }, 401);
      }
      // Fail closed on every unparseable fetch input (including foreign "[object Request]" or
      // relative/single-slash URLs without a valid baseOrigin) rather than forwarding raw strings.
      throw new TypeError("Failed to parse URL from fetch input");
    }
    const { snap } = captured;
    const { url, hostname, origin, method, authInfo } = snap;
    // Strictly synchronous O(1) store-key classification (zero awaits before pass-through or body lock).
    const storeKeyAuth = classifyStoreKeyAuthSync(snap.authorization, authInfo);
    if (origin === DOH_ORIGIN && url.pathname === "/dns-query") {
      if (authInfo.hasStandInJwt || storeKeyAuth.hasStandInKey) {
        if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
        return json({ error: "invalid_token" }, 401);
      }
      const answered = dnsAnswer(url.searchParams.get("name"), url.searchParams.get("type"));
      if (answered) return answered;
      return passThroughToRealFetch(realFetch, input, snap);
    }
    if (hostname === DINKUSKIT_HOST) {
      if (origin !== DINKUSKIT_ORIGIN) {
        if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
        if (authInfo.hasStandInJwt || storeKeyAuth.hasStandInKey) return json({ error: "invalid_token" }, 401);
        return json({ error: "https_required" }, 403);
      }
      if (url.pathname === CONNECT_PATH && method === "POST") {
        return connect(snap, snapshotLocalBody(input, snap, true), localState);
      }
      if (url.pathname === CONNECT_TOKEN_PATH && method === "POST") {
        return connectToken(snap, snapshotLocalBody(input, snap, true), localState);
      }
      if (url.pathname === JWKS_PATH) {
        try {
          return json({ keys: [(await resolveSigningKey(localState)).jwk] });
        } catch {
          return json({ error: "temporarily_unavailable" }, 503);
        }
      }
      if (url.pathname === STORE_PASSES_PATH) {
        if (authInfo.hasStandInJwt) {
          if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
          return json({ error: "invalid_token" }, 401);
        }
        if (storeKeyAuth.hasStandInKey) {
          if (method !== "POST") {
            if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
            return json({ error: "method_not_allowed" }, 405);
          }
          if (storeKeyAuth.exactStandInKey === null) {
            if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
            return json({ error: "invalid_token" }, 401);
          }
          const localBody = snapshotLocalBody(input, snap, true);
          try {
            let clientId: ClientId | null;
            try {
              clientId = await resolveConnectedClientIdForStoreKey(storeKeyAuth.exactStandInKey, localState);
            } catch {
              releaseLocalReader(localBody, false);
              return json({ error: "temporarily_unavailable" }, 503);
            }
            if (snap.signal?.aborted) {
              releaseLocalReader(localBody, true);
              return json({ error: "temporarily_unavailable" }, 503);
            }
            if (clientId === null) {
              releaseLocalReader(localBody, false);
              return json({ error: "invalid_token" }, 401);
            }
            return await storePass(storeKeyAuth.exactStandInKey, clientId, snap, localBody, env, localState);
          } finally {
            releaseLocalReader(localBody, Boolean(snap.signal?.aborted));
          }
        }
        return passThroughToRealFetch(realFetch, input, snap);
      }
      if (url.pathname === COMMERCE_SETTINGS_PATH) {
        if (storeKeyAuth.hasStandInKey) {
          if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
          return json({ error: "invalid_token" }, 401);
        }
        if (authInfo.hasStandInJwt) {
          const claims = await verifyStandInBearer(authInfo, storeKeyAuth.hasStandInKey, COMMERCE_SETTINGS_GATE, localState);
          if (snap.signal?.aborted) {
            cancelUndisturbedBodyStream(input, snap);
            return json({ error: "temporarily_unavailable" }, 503);
          }
          if (claims !== null) {
            if (method !== "GET") return json({ error: "method_not_allowed" }, 405);
            return commerceSettings(env, playgroundSiteOrigin(options.origin()));
          }
          return json({ error: "invalid_token" }, 401);
        }
        return passThroughToRealFetch(realFetch, input, snap);
      }
      // Never leak a request carrying a stand-in JWT or local store key to real dinkuskit.com on other paths/methods.
      if (authInfo.hasStandInJwt || storeKeyAuth.hasStandInKey) {
        if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
        return json({ error: "invalid_token" }, 401);
      }
      return passThroughToRealFetch(realFetch, input, snap);
    }
    if (hostname === PAYMENTS_HOST || isConfiguredPaymentsHost(env, hostname)) {
      if (storeKeyAuth.hasStandInKey) {
        if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
        return json({ error: "invalid_token" }, 401);
      }
      if (origin !== PAYMENTS_ORIGIN && !isConfiguredPaymentsOrigin(env, origin)) {
        if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
        if (authInfo.hasStandInJwt) return json({ error: "invalid_token" }, 401);
        return json({ error: { code: "UNAVAILABLE", message: "Playground checkout is unavailable." } }, 503);
      }
      if (authInfo.hasStandInJwt) {
        const isCheckoutPost =
          method === "POST" &&
          (url.pathname === "/v1/checkout/session" || url.pathname === "/v1/checkout/lookup") &&
          isCheckoutEnabled(env) &&
          checkoutVisitorReady(url.pathname) &&
          !hasOversizedContentLength(snap.headers, MAX_PAYMENTS_REQUEST_BYTES);
        const localBody = snapshotLocalBody(input, snap, isCheckoutPost);
        try {
          const claims = await verifyStandInBearer(authInfo, storeKeyAuth.hasStandInKey, PAYMENTS_GATE, localState);
          if (snap.signal?.aborted) {
            releaseLocalReader(localBody, true);
            return json({ error: { code: "UNAVAILABLE", message: "Playground checkout is unavailable." } }, 503);
          }
          if (!claims) {
            releaseLocalReader(localBody, false);
            return json({ error: "invalid_token" }, 401);
          }
          if (claims.playground_checkout === true) {
            if (claims.scope !== "payments:checkout") {
              releaseLocalReader(localBody, false);
              return json({ error: "invalid_token" }, 401);
            }
            return await guardedPayments(realFetch, env, input, snap, {
              swapRealPass: true,
              standInExp: claims.exp as number,
              lockedLocalBody: localBody,
              resolveRealPass: options.resolveRealPass,
            });
          }
          if (origin !== PAYMENTS_ORIGIN) {
            releaseLocalReader(localBody, false);
            return json({ error: "invalid_token" }, 401);
          }
          releaseLocalReader(localBody, false);
          return payments(url.pathname, method, env);
        } finally {
          releaseLocalReader(localBody, Boolean(snap.signal?.aborted));
        }
      }
      return guardedPayments(realFetch, env, input, snap);
    }
    if (hostname === SHIP_HOST) {
      if (origin !== SHIP_ORIGIN) {
        if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
        if (authInfo.hasStandInJwt || storeKeyAuth.hasStandInKey) return json({ error: "invalid_token" }, 401);
        return json({ error: "https_required" }, 403);
      }
      if (storeKeyAuth.hasStandInKey) {
        if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
        return json({ error: "invalid_token" }, 401);
      }
      if (authInfo.hasStandInJwt) {
        const isLabelPost = method === "POST" && /^\/v1\/admin\/orders\/[^/]+\/labels$/u.test(url.pathname);
        const localBody = snapshotLocalBody(input, snap, isLabelPost);
        try {
          const claims = await verifyStandInBearer(authInfo, storeKeyAuth.hasStandInKey, SHIP_GATE, localState);
          if (snap.signal?.aborted) {
            releaseLocalReader(localBody, true);
            return json({ error: { code: "INTERNAL", message: "aborted" } }, 503);
          }
          if (claims !== null) return await ship(url.pathname, method, snap, localBody, options.origin());
          releaseLocalReader(localBody, false);
          return json({ error: "invalid_token" }, 401);
        } finally {
          releaseLocalReader(localBody, Boolean(snap.signal?.aborted));
        }
      }
      return passThroughToRealFetch(realFetch, input, snap);
    }
    if (authInfo.hasStandInJwt || storeKeyAuth.hasStandInKey) {
      if (snap.signal?.aborted) cancelUndisturbedBodyStream(input, snap);
      return json({ error: "invalid_token" }, 401);
    }
    return passThroughToRealFetch(realFetch, input, snap);
  };
}
