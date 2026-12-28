/** Public contract for the disposable TemplateStore playground. */
export const PLAYGROUND_COOKIE_NAME = "emdash_playground";
export const HOST_PLAYGROUND_COOKIE = `__Host-${PLAYGROUND_COOKIE_NAME}`;
const sessionNames = [HOST_PLAYGROUND_COOKIE, PLAYGROUND_COOKIE_NAME];

/** The session EmDash opens: the host-only cookie first, on plain http too, then the older one. An empty one is none. */
export function playgroundSession({ cookies }: { cookies: { get(name: string): { value: string } | undefined } }) {
  return cookies.get(HOST_PLAYGROUND_COOKIE)?.value || cookies.get(PLAYGROUND_COOKIE_NAME)?.value || undefined;
}
/** Matches PLAYGROUND_STORE_META in src/features/guest-cart/storage.ts. */
export const PLAYGROUND_STORE_META = "dinkus-playground-store";
export const PLAYGROUND_TTL_SECONDS = 60 * 60;
export const PLAYGROUND_WARNING_SECONDS = 10 * 60;
export const PLAYGROUND_ADMIN_ID = "playground-admin";
export const PLAYGROUND_CREATION_LIMITER_BINDING = "PLAYGROUND_CREATION_LIMITER";
export const PLAYGROUND_GLOBAL_LIMITER_BINDING = "PLAYGROUND_GLOBAL_LIMITER";

export type PlaygroundLimiters = {
  perIp?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  global?: { limit(options: { key: string }): Promise<{ success: boolean }> };
};

export async function checkPlaygroundCreationLimit(
  request: Request,
  limiters: PlaygroundLimiters,
): Promise<Response | undefined> {
  const clientIp =
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown";

  if (
    limiters.perIp &&
    !(await limiters.perIp.limit({
      key: `template-store:playground:create:ip:${clientIp}`,
    })).success
  ) {
    return new Response(
      "Too many playground databases requested from this IP. Please try again later.",
      {
        status: 429,
        headers: {
          "Retry-After": "60",
          "Content-Type": "text/plain; charset=utf-8",
        },
      },
    );
  }

  if (
    limiters.global &&
    !(await limiters.global.limit({
      key: "template-store:playground:create:global",
    })).success
  ) {
    return new Response(
      "The playground is busy creating databases. Please try again shortly.",
      {
        status: 429,
        headers: {
          "Retry-After": "60",
          "Content-Type": "text/plain; charset=utf-8",
        },
      },
    );
  }

  return undefined;
}

/**
 * The cookie is an opaque visitor session, never an identity or an authority.
 * The DO namespace hashes this value into a private SQLite instance.
 */
export function playgroundDatabaseKey(sessionToken: string): string {
  return `template-store:${sessionToken}`;
}

export function applyPlaygroundNoIndex(headers: Headers): void {
  headers.set("X-Robots-Tag", "noindex, nofollow");
}

/** A rewritten HTML body no longer matches the upstream length or validator. */
export function dropRewrittenBodyHeaders(headers: Headers): void {
  headers.delete("Content-Length");
  headers.delete("ETag");
}

export function injectPlaygroundNoIndex(html: string): string {
  if (/<meta\s+name=["']robots["']/i.test(html)) return html;
  return html.replace(
    /<head(\s[^>]*)?>/i,
    (head) => `${head}<meta name="robots" content="noindex, nofollow" />`,
  );
}

/** Where a prospect goes to start a real DinkusKit store: the onboarding page on DinkusKit.com. */
export const START_REAL_STORE_URL = "https://dinkuskit.com/start";
const EMDASH_DEPLOY_LINK =
  /(<a class="ec-pg-btn ec-pg-btn--deploy" href=")https:\/\/github\.com\/emdash-cms\/emdash("[^>]*>\s*)Deploy your own/;

/**
 * EmDash's playground toolbar ends with "Deploy your own", which opens the
 * plain EmDash repository. On our playground that button is the next step to
 * a real DinkusKit store (GrillTrack playground-prospect-demo-20261022).
 */
export function retargetPlaygroundDeployLink(html: string): string {
  return html.replace(EMDASH_DEPLOY_LINK, `$1${START_REAL_STORE_URL}$2Start your real store`);
}

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Tolerated clock skew between isolates for a just-minted session token. */
const SESSION_CLOCK_SKEW_MS = 60_000;

/** Milliseconds encoded in a ULID session token, or undefined when it is not one. */
export function playgroundSessionCreatedAt(token: string): number | undefined {
  if (!ULID_PATTERN.test(token)) return undefined;
  let time = 0;
  for (const char of token.slice(0, 10).toUpperCase()) {
    time = time * 32 + ULID_ALPHABET.indexOf(char);
  }
  return time;
}

/**
 * Expiry timestamp (ms) for a usable ULID session token, or undefined when the
 * token is not a ULID, lies beyond tolerated future skew, or has already expired.
 */
export function playgroundSessionExpiresAt(token: string, now = Date.now()): number | undefined {
  const createdAt = playgroundSessionCreatedAt(token);
  if (createdAt === undefined) return undefined;
  const expiresAt = createdAt + PLAYGROUND_TTL_SECONDS * 1000;
  return createdAt <= now + SESSION_CLOCK_SKEW_MS && now < expiresAt ? expiresAt : undefined;
}

/**
 * Minutes remaining in a usable ULID session when inside the early-warning
 * window, or undefined when invalid, expired, or beyond the warning threshold.
 */
export function playgroundSessionWarningMinutes(token: string, now = Date.now()): number | undefined {
  const expiresAt = playgroundSessionExpiresAt(token, now);
  if (expiresAt === undefined) return undefined;
  const remainingMs = expiresAt - now;
  if (remainingMs > PLAYGROUND_WARNING_SECONDS * 1000) return undefined;
  return Math.max(1, Math.ceil(remainingMs / 60_000));
}

/**
 * EmDash mints the session as a ULID and its Durable Object drops every table
 * when the TTL alarm fires. A token that is not a ULID, or whose store has
 * outlived the TTL, cannot point at a usable store, so it must start over.
 */
export function isUsablePlaygroundSession(token: string, now = Date.now()): boolean {
  return playgroundSessionExpiresAt(token, now) !== undefined;
}

export function readPlaygroundSession(request: Request): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  const parts = header.split(";").map((part) => part.trim());
  return playgroundSession({
    cookies: {
      get(name) {
        const part = parts.find((value) => value.startsWith(`${name}=`));
        return part ? { value: part.slice(name.length + 1) } : undefined;
      },
    },
  });
}

/** The playground session a response starts, from its Set-Cookie, or undefined. */
export function startedPlaygroundSession(headers: Headers): string | undefined {
  for (const name of sessionNames) {
    const cookie = headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
    if (cookie) return cookie.split(";")[0]?.slice(name.length + 1) || undefined;
  }
  return undefined;
}

/**
 * Names the visitor's playground store without revealing its session token,
 * so the browser can tell when its cart belongs to a store that has ended.
 */
export async function playgroundStoreTag(sessionToken: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`playground-store:${sessionToken}`));
  return [...new Uint8Array(digest).slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Tags the page with its store and session start/expiry, so the cart can tell newer from older. */
export function injectPlaygroundStoreTag(
  html: string,
  tag: string,
  started: number,
  expiresAt = started + PLAYGROUND_TTL_SECONDS * 1000,
): string {
  return html.replace(
    /<head(\s[^>]*)?>/i,
    (head) =>
      `${head}<meta name="${PLAYGROUND_STORE_META}" content="${tag}" data-started="${started}" data-expires="${expiresAt}" />`,
  );
}

/** Injects an accessible status notice when a guest playground session nears its TTL. */
export function injectPlaygroundExpiryNotice(html: string, token: string, now = Date.now()): string {
  const minutes = playgroundSessionWarningMinutes(token, now);
  if (minutes === undefined || html.includes("data-playground-expiry-warning")) return html;
  return html.replace(
    /<body(\s[^>]*)?>/i,
    (body) =>
      `${body}<div class="ec-pg-expiry-warning" role="status" data-playground-expiry-warning="${minutes}">This guest playground resets in ${minutes} min. Save or download your work before the session ends.</div>`,
  );
}

const EXPIRY_SCRIPT_ATTR = "data-playground-expiry-script";
const EXPIRY_WARNING_SCRIPT = `(function(){var m=document.querySelector('meta[name="${PLAYGROUND_STORE_META}"]');var e=m?Number(m.getAttribute('data-expires')):NaN;if(!isFinite(e)||e<=0||!document.body)return;var W=${PLAYGROUND_WARNING_SECONDS * 1000},t=0;function clear(){if(t){clearTimeout(t);t=0;}}function ensure(){var el=document.querySelector('[data-playground-expiry-warning]');if(!el){el=document.createElement('div');el.className='ec-pg-expiry-warning';el.setAttribute('role','status');document.body.insertBefore(el,document.body.firstChild);}return el;}function update(){clear();var r=e-Date.now();if(r<=0){var end=ensure();if(end.getAttribute('data-playground-expiry-warning')!=='0'){end.setAttribute('data-playground-expiry-warning','0');end.textContent='This guest playground session has ended. Refresh to start a new playground.';}return;}if(r>W){t=setTimeout(update,Math.min(r-W,2147483647));return;}var min=Math.max(1,Math.ceil(r/60000));var el=ensure();if(el.getAttribute('data-playground-expiry-warning')!==String(min)){el.setAttribute('data-playground-expiry-warning',String(min));el.textContent='This guest playground resets in '+min+' min. Save or download your work before the session ends.';}var next=r-(min-1)*60000;t=setTimeout(update,Math.max(250,Math.min(next,2147483647)));}document.addEventListener('visibilitychange',function(){if(document.visibilityState==='visible')update();});update();})();`;

function inlineScriptAllowedByCsp(csp: string | null | undefined): boolean {
  if (!csp) return true;
  const directive =
    csp.match(/(?:^|;)\s*script-src\s+([^;]*)/i)?.[1] ??
    csp.match(/(?:^|;)\s*default-src\s+([^;]*)/i)?.[1];
  if (!directive) return true;
  return /'unsafe-inline'/i.test(directive) && !/'(?:nonce|sha(?:256|384|512))-/i.test(directive);
}

/**
 * Schedules the expiry warning on already-open documents using the existing
 * meta[data-expires] deadline so pages loaded before the 10-minute window
 * still display and update the notice without a reload.
 */
export function injectPlaygroundExpiryScript(
  html: string,
  options: { csp?: string | null } = {},
): string {
  if (
    !inlineScriptAllowedByCsp(options.csp) ||
    html.includes(EXPIRY_SCRIPT_ATTR) ||
    !html.includes("data-expires=")
  ) {
    return html;
  }
  return html.replace(
    /<\/body>/i,
    (close) => `<script ${EXPIRY_SCRIPT_ATTR}>${EXPIRY_WARNING_SCRIPT}</script>${close}`,
  );
}

/** The same request without the playground session cookie. */
export function withoutPlaygroundSession(request: Request): Request {
  const header = request.headers.get("cookie") ?? "";
  const kept = header
    .split(";")
    .filter((part) => !sessionNames.includes(part.split("=")[0]?.trim() ?? ""))
    .join(";")
    .trim();
  const headers = new Headers(request.headers);
  if (kept) headers.set("cookie", kept);
  else headers.delete("cookie");
  return new Request(request, { headers });
}

export const CLEAR_PLAYGROUND_COOKIE =
  `${PLAYGROUND_COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`;

export async function isPlaygroundInitFailure(response: Response): Promise<boolean> {
  if (response.status !== 500) return false;
  if (!response.headers.get("content-type")?.includes("application/json")) return false;
  try {
    const body = (await response.clone().json()) as { error?: { code?: unknown } };
    return body?.error?.code === "PLAYGROUND_INIT_ERROR";
  } catch {
    return false;
  }
}

const PLAYGROUND_INIT_FAILED_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="robots" content="noindex, nofollow" /><title>Playground unavailable</title></head>
<body><h1>The playground couldn't start</h1><p><a href="/playground">Try again</a></p></body></html>`;

/**
 * A session whose store failed to initialize (for example an init cut off
 * part-way through its migrations) fails again on every request. Drop the
 * cookie so the visitor gets a fresh store instead of a permanent 500.
 */
export function recoverFromPlaygroundInitFailure(
  request: Request,
  failure: Response,
): Response {
  if (request.method === "GET" || request.method === "HEAD") {
    // One retry only: a fresh session that fails init again would loop.
    if (new URL(request.url).searchParams.get("retry") === "1") {
      return new Response(PLAYGROUND_INIT_FAILED_HTML, {
        status: 503,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": CLEAR_PLAYGROUND_COOKIE,
          "Cache-Control": "no-store",
          "X-Robots-Tag": "noindex, nofollow",
        },
      });
    }
    return new Response(null, {
      status: 302,
      headers: {
        Location: "/playground?retry=1",
        "Set-Cookie": CLEAR_PLAYGROUND_COOKIE,
        "Cache-Control": "no-store",
      },
    });
  }
  const headers = new Headers(failure.headers);
  headers.append("Set-Cookie", CLEAR_PLAYGROUND_COOKIE);
  headers.set("Cache-Control", "no-store");
  return new Response(failure.body, { status: failure.status, headers });
}
