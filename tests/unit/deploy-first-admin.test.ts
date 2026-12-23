import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { startPlaygroundWorker as startBuiltWorker } from "../../scripts/lib/playground-worker-proof.mjs";
import { deployCheckout } from "./helpers/deploy-checkout.js";
import { testKey } from "./helpers/deploy-store.js";
import { newPasskey } from "./helpers/passkey.js";

// Who can become a new store's admin, end to end: `pnpm run deploy` with a real build, then the Worker it built, run by
// Wrangler in workerd with the real EmDash on a real D1 database. Only Cloudflare's account API is pretend. The steps
// run in order on one store.
vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });
const KEY = testKey(1);
const SITE = "https://camp-shop.camp.workers.dev";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
type Running = Awaited<ReturnType<typeof startBuiltWorker>>;
let checkout: ReturnType<typeof deployCheckout>;
let running: Running | undefined;
let state: string;
let token: string;
/** The owner's browser. A visitor has none of these cookies. */
const owner = new Map<string, string>();

beforeAll(async () => {
  checkout = deployCheckout();
  state = join(checkout.store.root, "../d1-kv-r2");
  expect(await checkout.store.deploy(["--yes", "--name", "camp-shop"], checkout.real), checkout.store.output.join("\n")).toBeNull();
  token = new URL(checkout.store.shown[0]!.trim()).searchParams.get("setup")!;
});
afterAll(async () => { await running?.stop(); checkout?.store.remove(); });

/** Runs the Worker the deploy built, on this machine, with these secrets. */
async function serve(name: string, { key = KEY, vars = {} }: { key?: string; vars?: Record<string, string> } = {}) {
  await running?.stop();
  const buildDir = join(checkout.store.root, "dist/server");
  // `wrangler dev` reads required secrets from this file and takes the others as variables; the Worker sees no difference.
  writeFileSync(join(buildDir, ".dev.vars"), `EMDASH_ENCRYPTION_KEY=${key}\n`);
  const port = await new Promise<number>((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => { const { port: free } = probe.address() as { port: number }; probe.close(() => done(free)); });
  });
  running = await startBuiltWorker({ name, port, vars, persistTo: state, buildDir });
}

async function ask(method: string, path: string, { body, browser }: { body?: unknown; browser?: Map<string, string> } = {}) {
  const response = await fetch(`${running!.base}${path}`, {
    method, redirect: "manual", ...(body ? { body: JSON.stringify(body) } : {}),
    headers: { "cf-connecting-ip": browser ? "203.0.113.7" : "198.51.100.9", "x-emdash-request": "1", ...(body ? { "content-type": "application/json" } : {}),
      ...(browser?.size ? { cookie: [...browser].map(([name, value]) => `${name}=${value}`).join("; ") } : {}) },
  });
  for (const cookie of browser ? response.headers.getSetCookie() : []) {
    const [, name, value] = cookie.match(/^([^=]+)=([^;]*)/)!;
    if (/max-age=0|expires=Thu, 01 Jan 1970/i.test(cookie)) browser!.delete(name!);
    else browser!.set(name!, value!);
  }
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { /* a page */ }
  return { status: response.status, headers: response.headers, text, json };
}

/** The store's live D1 database, as a file. */
function databaseFile() {
  const directory = join(state, "v3/d1/miniflare-D1DatabaseObject");
  const files = existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite") : [];
  expect(files.length).toBeLessThan(2);
  return files[0] && join(directory, files[0]);
}
function rows(sql: string): Record<string, unknown>[] {
  const file = databaseFile();
  if (!file) return [];
  const database = new DatabaseSync(file, { readOnly: true });
  try { return database.prepare(sql).all(); } finally { database.close(); }
}
/** How many people have an account; none before EmDash has made its tables. */
const users = () => (rows("SELECT 1 FROM sqlite_master WHERE name = 'users'").length === 0 ? 0 : rows("SELECT count(*) AS n FROM users")[0]!.n);

const ADMIN = { email: "stranger@example.test", name: "Stranger" };
const SETUP_REQUESTS = [
  ["GET", "/_emdash/admin"], ["GET", "/_emdash/admin/setup"], ["GET", "/_emdash/api/setup/status"],
  ["POST", "/_emdash/api/setup", { title: "Mine", includeContent: false }], ["POST", "/_emdash/api/setup/admin", ADMIN],
  ["POST", "/_emdash/api/%73etup/admin", ADMIN], ["POST", "/_emdash/api/setup/admin/verify", {}], ["GET", "/_emdash/api/auth/oauth/github"],
] as const;
async function expectStrangerRefused() {
  for (const [method, path, body] of SETUP_REQUESTS) {
    const answer = await ask(method, path, { body });
    expect([path, answer.status, answer.json?.error]).toEqual([path, 403, expect.stringContaining("Bootstrap setup is locked")]);
    expect(answer.headers.get("cache-control")).toBe("no-store");
  }
  expect(users()).toBe(0);
}

it("without a setup token, nobody can start setup", async () => {
  await serve("no-token");
  expect((await ask("GET", "/robots.txt")).status).toBe(200);
  await expectStrangerRefused();
});

it("with the deploy's token, a stranger and a wrong token are refused and no user is made", async () => {
  expect(checkout.store.account().workers["camp-shop"].secrets).toEqual({ EMDASH_ENCRYPTION_KEY: sha256(KEY), DINKUS_BOOTSTRAP_TOKEN: sha256(token) });
  await serve("token", { vars: { DINKUS_BOOTSTRAP_TOKEN: token } });
  // The storefront runs, and EmDash has made its tables: what is refused below is refused by the gate.
  expect((await ask("GET", "/")).status).toBe(200);
  expect(rows("SELECT 1 FROM sqlite_master WHERE name = 'users'")).toHaveLength(1);
  await expectStrangerRefused();
  const wrong = await ask("GET", `/_emdash/admin?setup=${"f".repeat(64)}`);
  expect([wrong.status, wrong.headers.get("set-cookie"), users()]).toEqual([403, null, 0]);
});

it("replacing the setup token during unfinished setup revokes the old link and cookie before any user is made", async () => {
  const stale = new Map<string, string>();
  const oldLink = new URL(checkout.store.shown[0]!.trim());
  const claimed = await ask("GET", oldLink.pathname + oldLink.search, { browser: stale });
  expect(claimed.status).toBe(303);
  expect((await ask("GET", "/_emdash/api/setup/status", { browser: stale })).json.data.needsSetup).toBe(true);
  expect(users()).toBe(0);

  // Before any admin is persisted, redeploying rotates DINKUS_BOOTSTRAP_TOKEN while keeping the encryption key.
  await running!.stop();
  const oldToken = token;
  checkout.store.changeAccount((account) => { account.database = databaseFile(); });
  checkout.store.shown.length = 0;
  checkout.store.forgetCalls();
  expect(await checkout.store.deploy([], checkout.real), checkout.store.output.join("\n")).toBeNull();
  token = new URL(checkout.store.shown[0]!.trim()).searchParams.get("setup")!;
  expect(token).not.toBe(oldToken);
  expect(checkout.store.account().workers["camp-shop"].secrets).toEqual({
    EMDASH_ENCRYPTION_KEY: sha256(KEY),
    DINKUS_BOOTSTRAP_TOKEN: sha256(token),
  });

  await serve("token-replaced", { vars: { DINKUS_BOOTSTRAP_TOKEN: token } });
  const replayLink = await ask("GET", `/_emdash/admin?setup=${oldToken}`);
  expect([replayLink.status, replayLink.headers.get("set-cookie"), users()]).toEqual([403, null, 0]);
  for (const [method, path, body] of [
    ["GET", "/_emdash/admin"], ["GET", "/_emdash/api/setup/status"],
    ["POST", "/_emdash/api/setup/admin", ADMIN], ["POST", "/_emdash/api/setup/admin/verify", {}],
  ] as const) {
    const answer = await ask(method, path, { body, browser: stale });
    expect([path, answer.status, answer.json?.error]).toEqual([path, 403, expect.stringContaining("Bootstrap setup is locked")]);
  }
  expect(users()).toBe(0);
});

it("the owner's link opens setup, and finishing it makes the one admin", async () => {
  const link = new URL(checkout.store.shown[0]!.trim());
  expect(link.origin).toBe(SITE);
  const claimed = await ask("GET", link.pathname + link.search, { browser: owner });
  expect(claimed.status).toBe(303);
  expect(claimed.headers.get("location")).toBe("/_emdash/admin");
  expect(claimed.headers.get("cache-control")).toBe("no-store");
  expect(claimed.headers.get("referrer-policy")).toBe("no-referrer");
  expect(claimed.headers.get("set-cookie")).toMatch(/^dinkus_bootstrap=[0-9a-f]{64}; Path=\/_emdash; HttpOnly; Secure; SameSite=Strict; Max-Age=3600$/);
  expect(claimed.headers.get("set-cookie")).not.toContain(token);

  // EmDash itself answers now, with its setup page.
  expect((await ask("GET", "/_emdash/admin", { browser: owner })).headers.get("location")).toBe("/_emdash/admin/setup");
  expect((await ask("GET", "/_emdash/admin/setup", { browser: owner })).status).toBe(200);
  expect((await ask("GET", "/_emdash/api/setup/status", { browser: owner })).json.data.needsSetup).toBe(true);
  for (let step = 0; ; step += 1) {
    const site = await ask("POST", "/_emdash/api/setup", { browser: owner, body: { title: "Camp Shop", includeContent: true } });
    expect(site.status, site.text).toBe(200);
    if (site.json.data.seedComplete) break;
    expect(step).toBeLessThan(20);
  }
  const started = await ask("POST", "/_emdash/api/setup/admin", { browser: owner, body: { email: "owner@example.test", name: "Owner" } });
  expect(started.status, started.text).toBe(200);
  expect(users()).toBe(0);
  const { challenge, rp } = started.json.data.options;
  const credential = newPasskey({ challenge, rpId: rp.id, origin: SITE });
  // Half-way through, a stranger with the owner's own passkey answer is still kept out.
  expect((await ask("POST", "/_emdash/api/setup/admin/verify", { body: { credential } })).status).toBe(403);
  expect(users()).toBe(0);
  const finished = await ask("POST", "/_emdash/api/setup/admin/verify", { browser: owner, body: { credential } });
  expect(finished.status, finished.text).toBe(200);
  expect(rows("SELECT email, role FROM users")).toEqual([{ email: "owner@example.test", role: 50 }]);
});

it("afterwards EmDash's own rules apply: no second admin, and the link is spent", async () => {
  const second = await ask("POST", "/_emdash/api/setup/admin", { body: ADMIN });
  expect([second.status, second.json.error.code]).toEqual([400, "SETUP_COMPLETE"]);
  expect((await ask("GET", "/_emdash/admin")).headers.get("location")).toContain("/_emdash/admin/login");
  expect((await ask("GET", `/_emdash/admin?setup=${token}`)).headers.get("set-cookie") ?? "").not.toContain("dinkus_bootstrap");
  owner.delete("dinkus_bootstrap");
  expect((await ask("GET", "/_emdash/api/auth/me", { browser: owner })).json.data.email).toBe("owner@example.test");
  expect(users()).toBe(1);
});

it("another deploy of that store keeps its data, its key and its readable settings, and makes no link", async () => {
  const smtp = { host: "smtp.example.test", port: 587, secure: "starttls", user: "orders@example.test" };
  const saved = await ask("PUT", "/_emdash/api/settings/email", { browser: owner, body: { provider: "smtp", smtp: { ...smtp, pass: "synthetic-password" } } });
  expect(saved.status, saved.text).toBe(200);
  await running!.stop();
  const encrypted = () => rows("SELECT value FROM options WHERE value LIKE '%\"plugin-setting\"%'").map(({ value }) => JSON.parse(String(value)).kid);
  // The mail password, and the proof key the store's own code gives the Commerce and Payments built into it.
  expect(encrypted().length).toBeGreaterThan(0);
  expect([...new Set(encrypted())]).toEqual([sha256Kid(KEY)]);
  expect(JSON.stringify(rows("SELECT value FROM options"))).not.toContain("synthetic-password");
  const content = () => rows("SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM options) AS options, (SELECT count(*) FROM ec_products) AS products");
  const before = { config: readFileSync(join(checkout.store.root, "wrangler.jsonc"), "utf8"), worker: checkout.store.account().workers["camp-shop"], content: content() };
  expect(before.content[0]!.products).toBeGreaterThan(0);

  // The deploy asks its questions of the store's own live database. This machine's .env has since lost the key.
  checkout.store.changeAccount((account) => { account.database = databaseFile(); });
  checkout.store.setKey("");
  checkout.store.forgetCalls();
  expect(await checkout.store.deploy([], checkout.real), checkout.store.output.join("\n")).toBeNull();
  expect(checkout.store.commands().filter((command: string) => / create /.test(command))).toEqual([]);
  expect(checkout.store.commands().filter((command: string) => command.startsWith("deploy"))).toEqual(["deploy --no-experimental-provision"]);
  expect(checkout.store.shown).toEqual([]);
  expect(readFileSync(join(checkout.store.root, "wrangler.jsonc"), "utf8")).toBe(before.config);
  expect(checkout.store.account().workers["camp-shop"]).toEqual(before.worker);
  expect(content()).toEqual(before.content);

  // The new build on the old data. An older store has no setup token at all, and needs none.
  const settings = async () => (await ask("GET", "/_emdash/api/settings/email", { browser: owner })).json.data.smtp;
  await serve("redeployed");
  expect(await settings()).toMatchObject({ configured: true, source: "db", ...smtp });
  expect((await ask("POST", "/_emdash/api/setup/admin", { body: ADMIN })).json.error.code).toBe("SETUP_COMPLETE");
  expect(users()).toBe(1);
  // With another key the same settings are unreadable, so the answer above depends on the kept key.
  await serve("other-key", { key: testKey(2) });
  expect(await settings()).toMatchObject({ configured: false });
});

/** EmDash's id for a key: the start of the SHA-256 of its bytes. */
function sha256Kid(key: string) {
  return createHash("sha256").update(Buffer.from(key.slice("emdash_enc_v1_".length), "base64url")).digest("hex").slice(0, 8);
}
