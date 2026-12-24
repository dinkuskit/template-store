import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

const astro = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("@emdash-cms/cloudflare/worker", () => ({ PluginBridge: class {}, createScheduledHandler: () => () => {} }));
vi.mock("@astrojs/cloudflare/entrypoints/server", () => ({ default: { fetch: async (request: Request) => {
  astro.paths.push(new URL(request.url).pathname);
  return new Response("EmDash", { headers: { "Set-Cookie": "session=1" } });
} } }));

import { isFirstAdminPath } from "../../starter/src/features/security/bootstrap-gate.js";
import worker from "../../starter/src/worker.js";

// The Worker in front of a pretend EmDash. tests/unit/deploy-build.test.ts runs the built Worker with the real one.
const TOKEN = "0123456789abcdef".repeat(4);
const LOCKED = "Bootstrap setup is locked. Run pnpm run deploy to generate a one-time owner setup link.";
const SITE = "https://camp-shop.camp.workers.dev";
let sqlite: DatabaseSync;
let queries: number;
let env: Record<string, unknown>;

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  queries = 0;
  astro.paths.length = 0;
  env = {
    DINKUS_EMDASH_ADMIN_ENABLED: "1", DINKUS_REGISTRY_ACCESS_ENABLED: "0", DINKUS_BOOTSTRAP_TOKEN: TOKEN,
    RATE_LIMITER: { limit: async () => ({ success: true }) },
    // D1's own shape and error text, over a real SQLite database.
    DB: { prepare: (sql: string) => ({ first: async () => {
      queries += 1;
      try { return sqlite.prepare(sql).get() ?? null; } catch (error) { throw new Error(`D1_ERROR: ${(error as Error).message}: SQLITE_ERROR`); }
    } }) },
  };
});

const ask = (path: string, { cookie, ...init }: RequestInit & { cookie?: string } = {}) => worker.fetch(
  new Request(`${SITE}${path}`, { ...init, headers: { "cf-connecting-ip": "203.0.113.7", ...(cookie ? { cookie } : {}) } }),
  env as never, { waitUntil() {}, passThroughOnException() {} });
const claim = (token = TOKEN) => ask(`/_emdash/admin?setup=${token}`);
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;

async function expectLocked(response: Response, status = 403) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(astro.paths).toEqual([]);
  return ((await response.json()) as { error: string }).error;
}

const FIRST_ADMIN_REQUESTS = [
  ["GET", "/_emdash/admin"], ["HEAD", "/_emdash/admin"], ["GET", "/_emdash/admin/"], ["GET", "/_emdash/admin/setup"], ["GET", "/_emdash/admin/login"],
  ["GET", "/_emdash/api/setup/status"], ["POST", "/_emdash/api/setup"], ["POST", "/_emdash/api/setup/"],
  ["POST", "/_emdash/api/setup/admin"], ["POST", "/_emdash/api/setup/admin/verify"], ["PUT", "/_emdash/api/setup/admin"], ["OPTIONS", "/_emdash/api/setup/admin"],
  // EmDash makes whoever signs in here first the admin, too.
  ["GET", "/_emdash/api/auth/oauth/github"], ["GET", "/_emdash/api/auth/oauth/github/callback?code=x&state=y"],
  ["POST", "/_emdash/api/auth/signup/complete"], ["POST", "/_emdash/api/auth/invite/complete"],
  // Astro decodes the path before it routes.
  ["POST", "/_emdash/api/%73etup/admin"], ["POST", "/_emdash/api/%2573etup/admin"], ["POST", "/_emdash/api/%252573etup/admin"], ["POST", "/_emdash/api/setup%2Fadmin"],
  ["POST", "/_emdash/api/SETUP/admin"], ["GET", "/_emdash/api/%61uth/oauth/github"],
] as const;

describe("a store nobody has an account on", () => {
  it.each(FIRST_ADMIN_REQUESTS)("keeps an anonymous %s %s away from EmDash", async (method, path) => {
    // Before EmDash has made its tables, and after.
    for (const tables of ["", "CREATE TABLE users (id TEXT)"]) {
      sqlite.exec(tables);
      const response = await ask(path, { method });
      if (method === "HEAD") expect([response.status, astro.paths]).toEqual([403, []]);
      else await expectLocked(response);
    }
  });

  it("lets the storefront and media through without asking the database", async () => {
    for (const path of ["/", "/products/tent", "/_emdash/api/media/file/tent.webp", "/_emdash/api/search?q=tent"]) expect((await ask(path)).status).toBe(200);
    expect(queries).toBe(0);
  });

  it("turns the owner's link into a cookie, once, and takes the token out of the address", async () => {
    const response = await claim();
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/_emdash/admin");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("set-cookie")).toMatch(/^dinkus_bootstrap=[0-9a-f]{64}; Path=\/_emdash; HttpOnly; Secure; SameSite=Strict; Max-Age=3600$/);
    expect(JSON.stringify([...response.headers])).not.toContain(TOKEN);
    expect(astro.paths).toEqual([]);

    const cookie = `other=1; ${cookieOf(response)}`;
    for (const [method, path] of FIRST_ADMIN_REQUESTS) expect((await ask(path, { method, cookie })).status, path).toBe(200);
    expect(astro.paths).toHaveLength(FIRST_ADMIN_REQUESTS.length);
  });

  it("refuses every other token, and a token anywhere but the link", async () => {
    for (const query of [`setup=${"f".repeat(64)}`, "setup=", "setup", `setup=${TOKEN.slice(1)}`, `setup=${TOKEN}0`, `setup=${TOKEN.toUpperCase()}`, `setup=${TOKEN}&setup=${TOKEN}`, `SETUP=${TOKEN}`]) {
      await expectLocked(await ask(`/_emdash/admin?${query}`));
    }
    for (const [method, path] of [["POST", "/_emdash/admin"], ["GET", "/_emdash/admin/setup"], ["POST", "/_emdash/api/setup/admin"]]) await expectLocked(await ask(`${path}?setup=${TOKEN}`, { method }));
  });

  it("refuses the raw token, another store's cookie and a stale cookie", async () => {
    const good = cookieOf(await claim());
    for (const cookie of [`dinkus_bootstrap=${TOKEN}`, "dinkus_bootstrap=", "dinkus_bootstrap", good.slice(0, -1), `${good}0`, good.replace("dinkus_bootstrap", "x_dinkus_bootstrap")]) {
      await expectLocked(await ask("/_emdash/api/setup/admin", { method: "POST", cookie }));
    }
    // The next deploy made a new link.
    env.DINKUS_BOOTSTRAP_TOKEN = "f".repeat(64);
    await expectLocked(await ask("/_emdash/api/setup/admin", { method: "POST", cookie: good }));
  });

  it("stays locked without a usable token, and never opens", async () => {
    const cookie = cookieOf(await claim());
    for (const token of [undefined, "", "   ", "short", TOKEN.slice(0, 31), 1, null]) {
      env.DINKUS_BOOTSTRAP_TOKEN = token;
      expect(await expectLocked(await ask("/_emdash/admin"))).toBe(LOCKED);
      await expectLocked(await ask("/_emdash/api/setup/admin", { method: "POST", cookie }));
      await expectLocked(await ask(`/_emdash/admin?setup=${encodeURIComponent(String(token ?? ""))}`));
    }
  });
});

describe("a store with an account", () => {
  it("leaves everything to EmDash, with or without a token", async () => {
    sqlite.exec("CREATE TABLE users (id TEXT); INSERT INTO users VALUES ('owner')");
    for (const token of [TOKEN, undefined]) {
      env.DINKUS_BOOTSTRAP_TOKEN = token;
      for (const [method, path] of FIRST_ADMIN_REQUESTS) expect((await ask(path, { method })).status, path).toBe(200);
    }
    // The link is spent: it gives no cookie any more.
    expect((await claim()).headers.get("set-cookie")).toBe("session=1");
  });
});

describe("a database that does not answer clearly", () => {
  it.each([
    ["an outage", { prepare: () => ({ first: async () => { throw new Error("D1_ERROR: Network connection lost."); } }) }],
    ["another missing table", { prepare: () => ({ first: async () => { throw new Error("D1_ERROR: no such table: users_old: SQLITE_ERROR"); } }) }],
    ["an answer that is not a row", { prepare: () => ({ first: async () => undefined }) }],
    ["something that is not a database", {}],
    ["a binding that is a string", "DB"],
  ])("answers 503 for %s, even to the owner", async (_what, DB) => {
    const cookie = cookieOf(await claim());
    env.DB = DB;
    for (const init of [{}, { cookie }]) await expectLocked(await ask("/_emdash/api/setup/admin", { method: "POST", ...init }), 503);
    await expectLocked(await claim(), 503);
  });
});

describe("where the gate does not apply", () => {
  it("leaves Access stores, stores without the D1 binding, and a closed admin as they were", async () => {
    const before = { ...env };
    for (const change of [{ DINKUS_REGISTRY_ACCESS_ENABLED: "1" }, { DB: undefined }]) {
      env = { ...before, ...change };
      expect((await ask("/_emdash/admin")).status).toBe(200);
    }
    env = { ...before, DINKUS_EMDASH_ADMIN_ENABLED: "0" };
    const closed = await ask(`/_emdash/admin?setup=${TOKEN}`);
    expect([closed.status, closed.headers.get("set-cookie")]).toEqual([403, null]);
    expect(queries).toBe(0);
  });

  it("knows a first-admin path however it is written", () => {
    for (const path of [
      "/_emdash/administrator", "/_emdash/api/authors", "/_emdash/api/%", `/_emdash/api/${"%25".repeat(1)}${"25".repeat(9)}73etup`,
      "/%5femdash/api/setup/admin", "/%5Femdash/admin", "/%255femdash/api/setup/admin", "//_emdash/admin", "/_emdash//api/setup/admin", "/a/%2e%2e/_emdash/api/setup/admin", "/%2f_emdash/admin",
    ]) expect(isFirstAdminPath(path), path).toBe(true);
    for (const path of ["/", "/setup", "/admin", "/_emdash/api/media/file/a%20b.png", "/_emdash/api/plugins/x/checkout/guest/cart", "/products/100%25", "/products/hello%20world", "/products/bad%ZZ"]) expect(isFirstAdminPath(path), path).toBe(false);
  });
});
