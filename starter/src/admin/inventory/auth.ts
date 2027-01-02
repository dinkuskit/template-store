import type { CommandPrincipal } from "@dinkuskit/inventory/store-worker";

/** Minimum EmDash role numeric value required for store inventory administration. */
export const ADMINISTRATOR_ROLE = 50;
export const INVENTORY_CSRF_COOKIE = "dinkus_inv_csrf";
export const INVENTORY_CSRF_HEADER = "x-dinkus-inventory-csrf";

const CSRF_TOKEN_PATTERN = /^[0-9a-f]{64}$/i;

export interface AuthenticatedAdmin {
  id: string;
  email: string | null;
  name: string | null;
  role: number;
}

export type AdminAuthResult =
  | Readonly<{ ok: true; user: AuthenticatedAdmin }>
  | Readonly<{ ok: false; status: 401 | 403; code: "UNAUTHENTICATED" | "FORBIDDEN"; message: string }>;

export type CsrfCheckResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; status: 403; code: "FORBIDDEN"; message: string }>;

interface LocalsWithUser {
  user?: {
    id?: unknown;
    email?: unknown;
    name?: unknown;
    role?: unknown;
  };
}

/** Fail-closed Administrator session and role verification for `/_emdash/admin/inventory` and its API. */
export function requireInventoryAdmin(locals: unknown): AdminAuthResult {
  const user = (locals as LocalsWithUser | null | undefined)?.user;
  if (!user || typeof user !== "object") {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHENTICATED",
      message: "Administrator sign-in is required to access inventory.",
    };
  }
  const id = typeof user.id === "string" ? user.id.trim() : "";
  const role = Number(user.role);
  if (!id) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHENTICATED",
      message: "Administrator sign-in is required to access inventory.",
    };
  }
  if (!Number.isFinite(role) || role < ADMINISTRATOR_ROLE) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "Only an Administrator can manage store inventory.",
    };
  }
  return {
    ok: true,
    user: {
      id,
      email: typeof user.email === "string" ? user.email : null,
      name: typeof user.name === "string" ? user.name : null,
      role,
    },
  };
}

/** Generates a 256-bit hex CSRF token for the authenticated admin workbench session. */
export function createInventoryCsrfToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Reads an existing valid 64-hex CSRF cookie so multiple open admin tabs share one token safely. */
export function readInventoryCsrfCookie(request: Request): string | null {
  const token = readCookie(request.headers.get("cookie"), INVENTORY_CSRF_COOKIE)?.trim() ?? "";
  return CSRF_TOKEN_PATTERN.test(token) ? token : null;
}

/** Serializes the `SameSite=Strict; HttpOnly` double-submit CSRF cookie scoped to `/_emdash`. */
export function serializeInventoryCsrfCookie(token: string, isHttps: boolean): string {
  const secure = isHttps ? "; Secure" : "";
  return `${INVENTORY_CSRF_COOKIE}=${token}; Path=/_emdash; HttpOnly; SameSite=Strict; Max-Age=3600${secure}`;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq).trim() === name) {
      return trimmed.slice(eq + 1).trim();
    }
  }
  return null;
}

function originFromReferer(referer: string | null): string | null {
  if (!referer) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

/**
 * Enforces defense-in-depth CSRF verification on mutating inventory admin API requests:
 * - `Sec-Fetch-Site` (when present) must be `same-origin`
 * - `Origin` (or `Referer` origin) must match the request's own origin
 * - `X-Dinkus-Inventory-Csrf` header must constant-time match the `dinkus_inv_csrf` cookie
 * - `Content-Type` must be `application/json`
 */
export function verifyInventoryAdminCsrf(request: Request, url: URL): CsrfCheckResult {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin") {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "Cross-site inventory mutation rejected." };
  }

  const origin = request.headers.get("origin") ?? originFromReferer(request.headers.get("referer"));
  if (!origin || origin !== url.origin) {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "Origin verification failed." };
  }

  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "Expected application/json content type." };
  }

  const headerToken = request.headers.get(INVENTORY_CSRF_HEADER)?.trim() ?? "";
  const cookieToken = readCookie(request.headers.get("cookie"), INVENTORY_CSRF_COOKIE) ?? "";
  if (
    !CSRF_TOKEN_PATTERN.test(headerToken) ||
    !CSRF_TOKEN_PATTERN.test(cookieToken) ||
    !constantTimeEqual(headerToken.toLowerCase(), cookieToken.toLowerCase())
  ) {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "Missing or invalid CSRF token." };
  }

  return { ok: true };
}

/** Maps an authenticated EmDash Administrator to a Store Worker `CommandPrincipal`. */
export function adminPrincipalOf(user: AuthenticatedAdmin): CommandPrincipal {
  return {
    kind: "human",
    id: user.id,
    displayName: user.name ?? user.email ?? user.id,
    surface: "admin",
  };
}
