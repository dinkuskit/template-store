// EmDash gives the first person who completes setup the admin account. On a store that is already public, this keeps
// everyone but the owner out until that account exists: `pnpm run deploy` shows the owner a one-time link, and the
// link's token is the Worker's DINKUS_BOOTSTRAP_TOKEN secret. Once anyone has an account, EmDash's sign-in takes over.

const SETUP_COOKIE = "dinkus_bootstrap";
const COOKIE_MESSAGE = "dinkus-bootstrap-cookie-v1";
const ADMIN_PATH = "/_emdash/admin";
const MIN_TOKEN_LENGTH = 32;
// EmDash matches these as prefixes too. /auth is here because an OAuth callback can also create the first admin.
const FIRST_ADMIN_PATHS = [ADMIN_PATH, "/_emdash/api/setup", "/_emdash/api/auth"];
const LOCKED = "Bootstrap setup is locked. Run pnpm run deploy to generate a one-time owner setup link.";

interface UsersDatabase {
  prepare(sql: string): { first(): Promise<unknown> };
}

/** Whether a path can lead to the first admin account, however it is encoded: Astro decodes it before it routes. */
export function isFirstAdminPath(pathname: string): boolean {
  let path = pathname;
  try {
    for (let pass = 0; path.includes("%"); pass += 1) {
      const next = decodeURIComponent(path);
      if (next === path || pass === 5) return /^\/+(?:_|%)|emdash|\.\./i.test(path);
      path = next;
    }
  } catch {
    return /^\/+(?:_|%)|emdash|\.\./i.test(path);
  }
  const parts: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  const normalized = `/${parts.join("/")}`.toLowerCase();
  return FIRST_ADMIN_PATHS.some((prefix) => normalized.startsWith(prefix));
}

/** Throws unless the answer is clear, so a database problem never reads as "no gate needed". */
async function hasUser(database: unknown): Promise<boolean> {
  let row: unknown;
  try {
    row = await (database as UsersDatabase).prepare("SELECT 1 FROM users LIMIT 1").first();
  } catch (error) {
    // EmDash has not created its tables yet.
    if (/no such table: (?:main\.)?users\b/i.test(error instanceof Error ? error.message : "")) return false;
    throw error;
  }
  if (row === null) return false;
  if (typeof row !== "object") throw new Error("unreadable answer");
  return true;
}

function setupKey(token: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function sign(key: CryptoKey, message: string): Promise<ArrayBuffer> {
  return crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
}

/** Compares in constant time: `verify` checks the HMAC of one against the HMAC of the other. */
async function same(key: CryptoKey, given: string, expected: string): Promise<boolean> {
  return crypto.subtle.verify("HMAC", key, await sign(key, given), new TextEncoder().encode(expected));
}

/** What the cookie holds: it proves its browser had the token without repeating it. */
async function cookieValue(key: CryptoKey): Promise<string> {
  return Array.from(new Uint8Array(await sign(key, COOKIE_MESSAGE)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function setupCookies(request: Request): string[] {
  return (request.headers.get("cookie") ?? "").split(";").map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${SETUP_COOKIE}=`)).map((pair) => pair.slice(SETUP_COOKIE.length + 1));
}

function refuse(status: 403 | 503, error: string): Response {
  return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * The Worker's own answer to a request that could make the first admin account, or null to let EmDash answer.
 * Cloudflare Access stores are left alone: there EmDash itself accepts only identities Access has verified.
 */
export async function bootstrapGate(request: Request, env: Record<string, unknown>): Promise<Response | null> {
  if (env.DINKUS_EMDASH_ADMIN_ENABLED !== "1" || env.DINKUS_REGISTRY_ACCESS_ENABLED === "1" || !env.DB) return null;
  const url = new URL(request.url);
  if (!isFirstAdminPath(url.pathname)) return null;
  try {
    if (await hasUser(env.DB)) return null;
  } catch {
    return refuse(503, "The store's database is unavailable. Try again in a minute.");
  }

  const token = typeof env.DINKUS_BOOTSTRAP_TOKEN === "string" ? env.DINKUS_BOOTSTRAP_TOKEN.trim() : "";
  if (token.length < MIN_TOKEN_LENGTH) return refuse(403, LOCKED);
  const key = await setupKey(token);
  const expected = await cookieValue(key);

  const claims = url.searchParams.getAll("setup");
  if (request.method === "GET" && url.pathname === ADMIN_PATH && claims.length > 0) {
    if (claims.length !== 1 || !(await same(key, claims[0]!, token))) return refuse(403, LOCKED);
    // The redirect drops the token from the address bar and the browser's history.
    return new Response(null, { status: 303, headers: {
      Location: ADMIN_PATH,
      "Set-Cookie": `${SETUP_COOKIE}=${expected}; Path=/_emdash; HttpOnly; Secure; SameSite=Strict; Max-Age=3600`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    } });
  }
  for (const cookie of setupCookies(request)) if (await same(key, cookie, expected)) return null;
  return refuse(403, LOCKED);
}
