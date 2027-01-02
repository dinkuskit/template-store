import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encryptPluginSetting, resolvePluginEncryptionKeys } from "emdash";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registryConfig, starterBuildConfig, upgradeInventoryConfig } from "../../starter/scripts/build-registry.mjs";
import { rateLimitNamespace } from "../../starter/scripts/deploy.mjs";
import { ACCOUNT_ID, API_TOKEN, COMMERCE, deployStore, testKey } from "./helpers/deploy-store.js";

// `pnpm run deploy` against a pretend Cloudflare account. Nothing here reaches the network.
const ONE = testKey(1);
const TWO = testKey(2);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
vi.setConfig({ testTimeout: 60_000 });
let store: ReturnType<typeof deployStore>;
beforeEach(() => { store = deployStore(); });
afterEach(() => { store.remove(); });

const said = () => store.output.join("\n");
const created = () => store.commands().filter((command: string) => command.includes(" create "));
const deploys = () => store.commands().filter((command: string) => command.startsWith("deploy"));
const lose = (worker: string) => store.changeAccount((state) => { delete state.workers[worker]; });

/** Saves a plugin secret the way a running store does. */
async function saveSecret(key: string, name = "apiKey") {
  const keys = await resolvePluginEncryptionKeys({ EMDASH_ENCRYPTION_KEY: key });
  store.live("CREATE TABLE IF NOT EXISTS options (name TEXT PRIMARY KEY, value TEXT NOT NULL)");
  store.live("INSERT INTO options VALUES (?, ?)", `plugin:r_3brsc2on3bu673rn:settings:${name}`,
    JSON.stringify(await encryptPluginSetting("r_3brsc2on3bu673rn", name, "synthetic", keys)));
}

describe("a first deploy", () => {
  it("creates, records, builds, uploads the key once and shows it nowhere", async () => {
    expect(await store.deploy(["--yes"], { spawn })).toBeNull();
    const account = store.account();
    expect(created()).toEqual(["d1 create camp-shop-db", "r2 bucket create camp-shop-media", "kv namespace create camp-shop-session"]);
    expect(store.config()).toMatchObject({
      name: "camp-shop", account_id: ACCOUNT_ID, workers_dev: true,
      vars: { EMDASH_SITE_URL: "https://camp-shop.camp.workers.dev", DINKUS_EMDASH_ADMIN_ENABLED: "1" },
      d1_databases: [{ binding: "DB", database_name: "camp-shop-db", database_id: account.d1[0].uuid }],
      r2_buckets: [{ binding: "MEDIA", bucket_name: "camp-shop-media" }],
      kv_namespaces: [{ binding: "SESSION", id: account.kv[0].id }],
      ratelimits: [{ name: "RATE_LIMITER", namespace_id: rateLimitNamespace("camp-shop"), simple: { limit: 120, period: 60 } }],
      secrets: { required: ["EMDASH_ENCRYPTION_KEY"] },
    });
    // The owner's comments survive the edits.
    expect(readFileSync(join(store.root, "wrangler.jsonc"), "utf8")).toContain("// Every deploy keeps the Worker's saved key");

    expect(account.workers["camp-shop"].secrets.EMDASH_ENCRYPTION_KEY).toBe(sha256(ONE));
    expect(account.secretsFile).toMatchObject({ mode: 0o600, directoryMode: 0o700, hashed: { EMDASH_ENCRYPTION_KEY: sha256(ONE), DINKUS_BOOTSTRAP_TOKEN: expect.any(String) } });
    expect(account.secretsFile.path.startsWith(store.root)).toBe(false);
    expect(existsSync(account.secretsFile.path)).toBe(false);
    expect(account.devVarsAtDeploy).toBe(false);
    expect(store.devVars()).toBe(false);

    // The fake Wrangler prints the key it is given; the owner sees it hidden.
    expect(said()).toContain("debug: [hidden]");
    expect(said()).not.toContain(ONE);
    expect(said()).not.toContain(API_TOKEN);
    for (const path of store.projectFiles()) expect(readFileSync(path, "utf8"), path).not.toContain(ONE);
    expect(JSON.stringify(account.calls)).not.toContain(ONE);
    expect(account.calls.some(({ keyInEnv }: { keyInEnv: boolean }) => keyInEnv)).toBe(false);
    expect(JSON.parse(readFileSync(join(store.root, "built.json"), "utf8"))).toEqual({ keyInEnv: false, profile: "cloudflare" });

    expect(said()).toContain("Your store is live: https://camp-shop.camp.workers.dev");
    expect(said()).toContain("Workers Paid");
    expect(said()).toContain("cannot send order email");
    expect(said()).toMatch(/Back up EMDASH_ENCRYPTION_KEY/);
  });

  it("hides a key and login that arrive in the environment, and keeps the key from every child", async () => {
    expect(await store.deploy(["--yes"], { env: { EMDASH_ENCRYPTION_KEY: ONE, CLOUDFLARE_ENV: "production" } })).toBeNull();
    expect(said()).not.toContain(ONE);
    expect(store.account().calls.some(({ keyInEnv }: { keyInEnv: boolean }) => keyInEnv)).toBe(false);
  });

  it("asks before creating, and without a terminal needs --yes", async () => {
    expect((await store.deploy([]))?.message).toContain("pass --yes");
    expect((await store.deploy([], { ask: async () => false }))?.message).toBe("Nothing was changed.");
    expect(created()).toEqual([]);
    expect(store.config().account_id).toBeUndefined();
    expect(await store.deploy([], { ask: async () => true })).toBeNull();
    expect(created()).toHaveLength(3);
  });

  it("--dry-run reads and changes nothing", async () => {
    const before = readFileSync(join(store.root, "wrangler.jsonc"), "utf8");
    expect(await store.deploy(["--dry-run"])).toBeNull();
    expect(readFileSync(join(store.root, "wrangler.jsonc"), "utf8")).toBe(before);
    expect(created()).toEqual([]);
    expect(deploys()).toEqual([]);
    expect(existsSync(join(store.root, "dist"))).toBe(false);
    expect(said()).toContain("Create   D1 database camp-shop-db");
    expect(said()).toContain("Dry run: nothing was created, built or deployed.");
  });

  it("stops before creating anything when the key is missing or wrangler.jsonc is broken", async () => {
    writeFileSync(join(store.root, ".env"), "");
    expect((await store.deploy())?.message).toContain("No EMDASH_ENCRYPTION_KEY in .env");
    store.setKey(ONE);
    const good = readFileSync(join(store.root, "wrangler.jsonc"), "utf8");
    for (const [from, to, problem] of [
      ["\"DINKUS_EMDASH_ADMIN_ENABLED\": \"1\"", `"EMDASH_ENCRYPTION_KEY": "${ONE}"`, "must not be in vars"],
      ["\"DINKUS_EMDASH_ADMIN_ENABLED\": \"1\"", "\"DINKUS_BOOTSTRAP_TOKEN\": \"x\"", "must not be in vars"],
      ["[\"EMDASH_ENCRYPTION_KEY\"]", "[]", "secrets.required"],
      ["\"LOADER\"", "\"OTHER\"", "LOADER"],
      ["[\"nodejs_compat\"]", "[]", "nodejs_compat"],
      ["\"2026-10-07\"", "\"2024-01-01\"", "compatibility_date"],
      ["\"preview_urls\": false,", "\"d1_databases\": {},", "must be a list of bindings"],
      ["\"preview_urls\": false,", "\"ratelimits\": [{ \"name\": \"RATE_LIMITER\", \"namespace_id\": \"1\" }],", "RATE_LIMITER"],
    ] as const) {
      writeFileSync(join(store.root, "wrangler.jsonc"), good.replace(from, to));
      const stop = await store.deploy();
      expect(stop?.message).toContain(problem);
      expect(stop?.message).not.toContain(ONE);
    }
    expect(created()).toEqual([]);
  });

  it("stops without a workers.dev subdomain, but not when the store has its own address", async () => {
    const subdomain = (code: number) => ({ fetch: async (url: string, init: RequestInit) => (url.endsWith("/subdomain")
      ? Response.json({ success: false, errors: [{ code, message: "No subdomain" }] }, { status: 404 }) : store.api(url, init)) });
    const none = subdomain(10007);
    expect((await store.deploy(["--yes"], none))?.message).toContain("no workers.dev subdomain yet");
    expect((await store.deploy(["--yes"], subdomain(10000)))?.message).toContain("Could not read your workers.dev subdomain. Cloudflare said: No subdomain [code: 10000]");
    expect(created()).toEqual([]);
    const path = join(store.root, "wrangler.jsonc");
    writeFileSync(path, readFileSync(path, "utf8").replace("\"vars\": {", "\"vars\": {\n\"EMDASH_SITE_URL\": \"https://shop.example.test/\","));
    expect(await store.deploy(["--yes"], none)).toBeNull();
    expect(store.shown.join()).toContain("https://shop.example.test/_emdash/admin?setup=");
  });
});

describe("a store that is not on workers.dev", () => {
  it("stops until it has its own address, so the setup link never points nowhere", async () => {
    const path = join(store.root, "wrangler.jsonc");
    const good = readFileSync(path, "utf8");
    const routes = "\"routes\": [{ \"pattern\": \"shop.example.test\", \"custom_domain\": true }],";
    for (const change of ["\"workers_dev\": false,", routes]) {
      writeFileSync(path, good.replace("\"workers_dev\": true,", change));
      expect((await store.deploy())?.message).toContain("add its own address");
    }
    expect(created()).toEqual([]);
    writeFileSync(path, good.replace("\"workers_dev\": true,", routes).replace("\"vars\": {", "\"vars\": {\n\"EMDASH_SITE_URL\": \"https://shop.example.test\","));
    expect(await store.deploy(), said()).toBeNull();
    expect(store.shown.join()).toContain("https://shop.example.test/_emdash/admin?setup=");
  });
});

describe("the one-time setup link", () => {
  const LINK = /^ {2}https:\/\/camp-shop\.camp\.workers\.dev\/_emdash\/admin\?setup=([0-9a-f]{64})$/;
  const token = () => store.shown.join("\n").match(LINK)?.[1] ?? "none";
  const saved = () => store.account().workers["camp-shop"].secrets;

  it("is the Worker's own secret, shown only to the person at the terminal", async () => {
    expect(await store.deploy()).toBeNull();
    expect(store.shown).toHaveLength(1);
    expect(saved().DINKUS_BOOTSTRAP_TOKEN).toBe(sha256(token()));
    expect(store.account().secretsFile.mode).toBe(0o600);
    expect(existsSync(store.account().secretsFile.path)).toBe(false);
    // Not in anything the command logs, though the fake Wrangler prints it, nor in a file or a command line.
    expect(said()).not.toContain(token());
    expect(JSON.stringify(store.account())).not.toContain(token());
    for (const path of store.projectFiles()) expect(readFileSync(path, "utf8"), path).not.toContain(token());
  });

  it("is replaced by the next deploy while there is no user, without uploading the key again", async () => {
    // EmDash makes its tables on the first visit, long before anyone has an account.
    await store.deploy();
    const first = token();
    store.live("CREATE TABLE users (id TEXT PRIMARY KEY)");
    store.forgetCalls();
    store.setKey(TWO);
    expect(await store.deploy([])).toBeNull();
    expect(token()).not.toBe(first);
    expect(Object.keys(store.account().secretsFile.hashed)).toEqual(["DINKUS_BOOTSTRAP_TOKEN"]);
    expect(saved()).toEqual({ EMDASH_ENCRYPTION_KEY: sha256(ONE), DINKUS_BOOTSTRAP_TOKEN: sha256(token()) });
  });

  it("is not made for a store that has a user", async () => {
    await store.deploy();
    store.live("CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users VALUES ('owner')");
    const before = saved();
    store.forgetCalls();
    expect(await store.deploy([])).toBeNull();
    expect(deploys()).toEqual(["deploy --no-experimental-provision"]);
    expect(store.shown).toEqual([]);
    expect(saved()).toEqual(before);
    expect(said()).toContain("Your admin: https://camp-shop.camp.workers.dev/_emdash/admin");
  });

  it("is not made where a log would keep it: the store stays locked and says how to get one", async () => {
    expect(await store.deploy(["--yes"], { showSecret: null })).toBeNull();
    expect(saved()).toEqual({ EMDASH_ENCRYPTION_KEY: sha256(ONE) });
    expect(said()).toContain("The admin has no account yet, and opens only with a one-time setup link");
    // The default: the tests have no terminal.
    store.forgetCalls();
    expect(await store.deploy([], { showSecret: undefined })).toBeNull();
    expect(saved()).toEqual({ EMDASH_ENCRYPTION_KEY: sha256(ONE) });
    // A deploy without a terminal leaves the link the owner already has.
    await store.deploy();
    const { DINKUS_BOOTSTRAP_TOKEN } = saved();
    await store.deploy([], { showSecret: null });
    expect(saved().DINKUS_BOOTSTRAP_TOKEN).toBe(DINKUS_BOOTSTRAP_TOKEN);
  });

  it("is not made behind Cloudflare Access or with the admin off", async () => {
    const path = join(store.root, "wrangler.jsonc");
    const good = readFileSync(path, "utf8");
    const on = "\"DINKUS_EMDASH_ADMIN_ENABLED\": \"1\"";
    for (const vars of [`${on}, "DINKUS_REGISTRY_ACCESS_ENABLED": "1", "DINKUS_REGISTRY_ACCESS_TEAM_DOMAIN": "camp.cloudflareaccess.com"`, on.replace("\"1\"", "\"0\"")]) {
      store.remove();
      store = deployStore();
      writeFileSync(join(store.root, "wrangler.jsonc"), good.replace(on, vars));
      expect(await store.deploy(), said()).toBeNull();
      expect(store.shown).toEqual([]);
      expect(saved()).toEqual({ EMDASH_ENCRYPTION_KEY: sha256(ONE) });
    }
  });

  it("stops the deploy when it is unclear whether there is a user", async () => {
    await store.deploy();
    store.live("CREATE VIEW users AS SELECT * FROM missing");
    store.forgetCalls();
    expect((await store.deploy())?.message).toContain("Could not read the store's database");
    expect(deploys()).toEqual([]);
  });

  it("is not shown when the upload fails", async () => {
    store.changeAccount((state) => { state.deployError = "Something else [code: 1]"; });
    expect((await store.deploy())?.message).toContain("Wrangler could not deploy");
    expect(store.shown).toEqual([]);
  });
});

describe("login and account", () => {
  it("stops with the login command when logged out", async () => {
    store.changeAccount((state) => { state.loggedIn = false; });
    expect((await store.deploy())?.message).toContain("wrangler login");
    expect(store.commands()).toEqual(["whoami --json"]);
  });

  it("never guesses between accounts", async () => {
    const other = "b".repeat(32);
    store.changeAccount((state) => { state.accounts.push({ id: other, name: "Client" }); });
    const stop = await store.deploy();
    expect(stop?.message).toContain(`--account-id ${ACCOUNT_ID}`);
    expect(stop?.message).toContain(`--account-id ${other}`);
    expect(store.commands()).toEqual(["whoami --json"]);

    expect((await store.deploy(["--yes", "--account-id", "c".repeat(32)]))?.message).toContain("cannot use account");
    store.forgetCalls();
    expect(await store.deploy(["--yes", "--account-id", other])).toBeNull();
    expect(store.config().account_id).toBe(other);
    expect(store.account().calls.slice(1).every(({ accountEnv }: { accountEnv: string }) => accountEnv === other)).toBe(true);
    // The recorded account is used from then on, and cannot be changed by a flag.
    expect(await store.deploy(["--yes"], { env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID } })).toBeNull();
    expect((await store.deploy(["--account-id", ACCOUNT_ID]))?.message).toContain("cannot move it");
    expect((await store.deploy(["--account-id", ACCOUNT_ID]))?.message).not.toContain("Nothing was created");
  });

  it("takes the account from the environment", async () => {
    store.changeAccount((state) => { state.accounts.push({ id: "b".repeat(32), name: "Client" }); });
    expect(await store.deploy(["--yes"], { env: { CLOUDFLARE_ACCOUNT_ID: "b".repeat(32) } })).toBeNull();
    expect(store.config().account_id).toBe("b".repeat(32));
  });

  it("refuses bad options, and shows help without touching Cloudflare", async () => {
    for (const argv of [["--force"], ["extra"], ["--name", "Bad Name"], ["--name", "a".repeat(56)], ["--account-id", "short"]]) {
      expect((await store.deploy(argv))?.exitCode).toBe(2);
    }
    expect(await store.deploy(["--", "--help"])).toBeNull();
    expect(said()).toContain("Usage: pnpm run deploy");
    expect(store.commands()).toEqual([]);
  });
});

describe("another deploy", () => {
  it("creates nothing and leaves the Worker's key alone, even when .env has another", async () => {
    await store.deploy();
    store.live("CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users VALUES ('owner')");
    const config = readFileSync(join(store.root, "wrangler.jsonc"), "utf8");
    store.forgetCalls();
    store.setKey(TWO);
    expect(await store.deploy([])).toBeNull();
    expect(created()).toEqual([]);
    expect(store.commands().filter((command: string) => / list\b/.test(command) && !command.startsWith("secret"))).toEqual([]);
    expect(deploys()).toEqual(["deploy --no-experimental-provision"]);
    expect(store.account().workers["camp-shop"].secrets.EMDASH_ENCRYPTION_KEY).toBe(sha256(ONE));
    expect(readFileSync(join(store.root, "wrangler.jsonc"), "utf8")).toBe(config);
    expect(said()).toContain("EMDASH_ENCRYPTION_KEY was not changed");
    expect(said()).not.toContain(TWO);
  });

  it("does not call it live unless Wrangler names a version and Cloudflare lists the key", async () => {
    store.changeAccount((state) => { state.silentDeploy = true; });
    expect((await store.deploy())?.message).toContain("without naming a new version");
    expect(said()).not.toContain("Your store is live");
    for (const afterDeploy of ["absent", "unclear"]) {
      lose("camp-shop");
      store.forgetCalls();
      store.changeAccount((state) => { state.silentDeploy = false; state.afterDeploy = afterDeploy; });
      const stop = await store.deploy();
      expect(stop?.message).toContain("The store was deployed to https://camp-shop.camp.workers.dev, but Cloudflare did not confirm");
      expect(stop?.message).toContain("Back up EMDASH_ENCRYPTION_KEY");
      expect(stop?.message).not.toContain("nothing was deployed");
    }
  });

  it("names a store after its package, or asks for a name", async () => {
    writeFileSync(join(store.root, "package.json"), JSON.stringify({ name: "@camp/My_Shop.v2" }));
    await store.deploy(["--dry-run"]);
    expect(said()).toContain("Worker   my-shop-v2");
    for (const name of [undefined, "___"]) {
      writeFileSync(join(store.root, "package.json"), JSON.stringify({ name }));
      expect((await store.deploy(["--dry-run"]))?.message).toContain("Pass --name");
    }
  });

  it("ignores Wrangler settings that would send the deploy somewhere else", async () => {
    expect(await store.deploy(["--yes"], { env: { WRANGLER_CI_OVERRIDE_NAME: "other", CLOUDFLARE_API_BASE_URL: "https://other.example.test", WRANGLER_LOG_SANITIZE: "false" } })).toBeNull();
    const ours = { WRANGLER_SEND_METRICS: "false", WRANGLER_WRITE_LOGS: "false", WRANGLER_LOG: "log", WRANGLER_LOG_SANITIZE: "true",
      // Set, so the .env Wrangler loads by itself cannot change them.
      CLOUDFLARE_API_BASE_URL: "https://api.cloudflare.com/client/v4" };
    expect(store.account().calls.every(({ argv }: { argv: string[] }) => argv.includes("--env="))).toBe(true);
    for (const { argv, wranglerEnv } of store.account().calls) expect(wranglerEnv).toEqual(argv[0] === "deploy" ? { ...ours, WRANGLER_CI_OVERRIDE_NAME: "camp-shop" } : ours);
  });

  it("keeps the owner's routes and bindings, and refuses a second name on the same data", async () => {
    await store.deploy();
    const path = join(store.root, "wrangler.jsonc");
    writeFileSync(path, readFileSync(path, "utf8").replace("\"preview_urls\": false,", "\"preview_urls\": false,\n\"routes\": [{ \"pattern\": \"shop.example.test\", \"custom_domain\": true }],"));
    expect(await store.deploy()).toBeNull();
    expect(JSON.parse(readFileSync(join(store.root, "dist/server/wrangler.json"), "utf8")).routes).toEqual([{ pattern: "shop.example.test", custom_domain: true }]);
    expect((await store.deploy(["--name", "second-shop"]))?.message).toContain("--name cannot change it");
    // Nor can a lost name, or a second database Wrangler could take for this one.
    const good = readFileSync(path, "utf8");
    writeFileSync(path, good.replace(/"name": "camp-shop",/, ""));
    expect((await store.deploy())?.message).toContain("but not its name");
    writeFileSync(path, good.replace(/"d1_databases": \[/, `"d1_databases": [{ "binding": "OTHER", "database_name": "DB", "database_id": "22222222-2222-2222-2222-222222222222" },`));
    expect((await store.deploy())?.message).toContain("exactly one D1 database called DB");
  });

  it.each([
    ["d1 create camp-shop-db", []],
    ["r2 bucket create camp-shop-media", ["d1 create camp-shop-db"]],
    ["kv namespace create camp-shop-session", ["d1 create camp-shop-db", "r2 bucket create camp-shop-media"]],
  ])("resumes after `%s` failed", async (failing, done) => {
    store.changeAccount((state) => { state.fail = { [failing]: "Cloudflare is unavailable [code: 1101]" }; });
    expect((await store.deploy())?.message).toContain("Cloudflare is unavailable");
    expect(deploys()).toEqual([]);
    const first = store.config();
    store.changeAccount((state) => { state.fail = {}; });
    store.forgetCalls();
    expect(await store.deploy()).toBeNull();
    expect(created()).toHaveLength(3 - done.length);
    for (const command of done) expect(created()).not.toContain(command);
    if (done.length > 0) expect(store.config().d1_databases).toEqual(first.d1_databases);
  });

  it("resumes after a failed build and a failed upload, leaving no key behind", async () => {
    expect((await store.deploy(["--yes"], { env: { FAKE_BUILD_FAILS: "1" } }))?.message).toContain("The build failed");
    expect(store.devVars()).toBe(false);
    expect(deploys()).toEqual([]);

    store.changeAccount((state) => { state.deployError = "In order to use Dynamic Workers, you must switch to a paid plan at https://dash.cloudflare.com/x/workers/plans. [code: 10195]"; });
    expect((await store.deploy())?.message).toContain("Workers Free plan");
    expect(existsSync(store.account().secretsFile.path)).toBe(false);
    store.changeAccount((state) => { state.deployError = "Something else [code: 1]"; });
    expect((await store.deploy())?.message).toContain("Wrangler could not deploy");
    expect(existsSync(store.account().secretsFile.path)).toBe(false);

    store.changeAccount((state) => { delete state.deployError; });
    expect(await store.deploy()).toBeNull();
    expect(created()).toHaveLength(3);
    expect(said()).not.toContain(ONE);
  });

  it("records a resource whose creation is interrupted by Ctrl-C, then stops", async () => {
    const child = store.spawnDeploy();
    await expect.poll(() => { try { return store.account().d1.length; } catch { return 0; } }, { timeout: 30_000 }).toBe(1);
    child.kill("SIGINT");
    expect(await new Promise((done) => child.once("exit", done))).toBe(130);
    expect(created()).toEqual(["d1 create camp-shop-db"]);
    expect(store.config().d1_databases[0].database_id).toBe(store.account().d1[0].uuid);
    store.forgetCalls();
    expect(await store.deploy()).toBeNull();
    expect(created()).toEqual(["r2 bucket create camp-shop-media", "kv namespace create camp-shop-session"]);
  });

  it("removes the secrets file and stops Wrangler on Ctrl-C during the upload", async () => {
    store.changeAccount((state) => { state.hangOnDeploy = true; });
    const child = store.spawnDeploy();
    const printed = await new Promise<string>((done) => {
      let text = "";
      const collect = (chunk: Buffer) => { text += chunk; if (text.includes("debug: [hidden]")) done(text); };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
    });
    expect(printed).not.toContain(ONE);
    expect(readdirSync(store.temp).filter((name) => name.startsWith("dinkus-deploy-"))).toHaveLength(1);
    await expect.poll(store.hangingPid, { timeout: 30_000 }).toBeTruthy();
    child.kill("SIGINT");
    expect(await new Promise((done) => child.once("exit", done))).toBe(130);
    expect(readdirSync(store.temp).filter((name) => name.startsWith("dinkus-deploy-"))).toEqual([]);
    await expect.poll(() => { try { return process.kill(store.hangingPid()!, 0); } catch { return false; } }, { timeout: 10_000 }).toBe(false);
  });
});

describe("what is not this store's", () => {
  it.each([
    ["d1", { uuid: "11111111-1111-1111-1111-111111111111", name: "camp-shop-db" }, "D1 database camp-shop-db (ID 11111111-1111-1111-1111-111111111111)"],
    ["r2", { name: "camp-shop-media" }, "R2 bucket camp-shop-media"],
    ["kv", { id: "d".repeat(32), title: "camp-shop-session" }, "KV namespace camp-shop-session"],
  ])("stops at an unrecorded %s with the same name and creates nothing", async (kind, entry, shown) => {
    store.changeAccount((state) => { state[kind].push(entry); });
    const stop = await store.deploy();
    expect(stop?.message).toContain(shown);
    expect(stop?.message).toContain("will not use them on its own");
    expect(created()).toEqual([]);
    expect(store.config().account_id).toBeUndefined();
    // Another name is the way out.
    expect(await store.deploy(["--yes", "--name", "camp-shop-2"])).toBeNull();
  });

  it("finds a bucket past the first page of the list, and never adopts one Cloudflare refuses to create", async () => {
    store.changeAccount((state) => { state.r2SecondPage = [{ name: "camp-shop-media" }]; });
    expect((await store.deploy())?.message).toContain("R2 bucket camp-shop-media");
    expect(created()).toEqual([]);
    store.changeAccount((state) => { state.r2SecondPage = []; state.fail = { "r2 bucket create camp-shop-media": "The bucket you tried to create already exists, and you own it. [code: 10004]" }; });
    expect((await store.deploy())?.message).toContain("already exists, and you own it");
    expect(store.config().r2_buckets).toBeUndefined();
    expect(deploys()).toEqual([]);
  });

  it("stops at a Worker that runs on another database, whatever wrangler.jsonc records", async () => {
    await store.deploy();
    store.forgetCalls();
    for (const bindings of [[{ type: "d1", name: "DB", id: "22222222-2222-2222-2222-222222222222" }], [{ type: "plain_text", name: "OTHER" }], []]) {
      store.changeAccount((state) => { state.workers["camp-shop"].bindings = bindings; });
      expect((await store.deploy())?.message).toContain("does not run on the database");
    }
    expect(deploys()).toEqual([]);
  });

  it("stops at a Worker with the store's name that this store never recorded", async () => {
    store.changeAccount((state) => { state.workers["camp-shop"] = { secrets: {} }; });
    expect((await store.deploy())?.message).toContain("a Worker named camp-shop already exists");
    expect(created()).toEqual([]);
  });

  it("stops when a list cannot be read", async () => {
    store.changeAccount((state) => { state.fail = { "r2 bucket list": "Please enable R2 through the Cloudflare Dashboard. [code: 10042]" }; });
    expect((await store.deploy())?.message).toContain("Please enable R2");
    expect(created()).toEqual([]);
  });
});

describe("the key when the Worker is gone", () => {
  beforeEach(async () => { await store.deploy(); });

  it("restores a matching key", async () => {
    await saveSecret(ONE);
    lose("camp-shop");
    expect(await store.deploy()).toBeNull();
    expect(store.account().workers["camp-shop"].secrets.EMDASH_ENCRYPTION_KEY).toBe(sha256(ONE));
  });

  it("stops for the recovery key when .env has another, none, or only some of them", async () => {
    await saveSecret(ONE);
    lose("camp-shop");
    store.forgetCalls();
    for (const key of [TWO, ""]) {
      store.setKey(key);
      expect((await store.deploy())?.message).toContain("Restore your saved recovery key");
    }
    await saveSecret(TWO, "second");
    store.setKey(ONE);
    expect((await store.deploy())?.message).toContain("Restore your saved recovery key");
    expect(deploys()).toEqual([]);
    store.setKey(`${TWO},${ONE}`);
    expect(await store.deploy()).toBeNull();
    for (const key of [ONE, TWO]) expect(said()).not.toContain(key);
  });

  it("applies the same rule when the Worker is there without its key", async () => {
    await saveSecret(ONE);
    store.changeAccount((state) => { state.workers["camp-shop"].secrets = { OTHER: "x" }; });
    store.setKey(TWO);
    expect((await store.deploy())?.message).toContain("Restore your saved recovery key");
    store.setKey(ONE);
    expect(await store.deploy()).toBeNull();
    expect(store.account().workers["camp-shop"].secrets).toMatchObject({ OTHER: "x", EMDASH_ENCRYPTION_KEY: sha256(ONE) });
  });

  it("ignores settings that are not encrypted, and stops at an encrypted one it cannot read", async () => {
    store.live("CREATE TABLE options (name TEXT PRIMARY KEY, value TEXT NOT NULL)");
    store.live("INSERT INTO options VALUES (?, ?)", "site:title", JSON.stringify("Camp"));
    lose("camp-shop");
    expect(await store.deploy()).toBeNull();
    lose("camp-shop");
    store.live("INSERT INTO options VALUES (?, ?)", "plugin:x:settings:broken", "{\"$emdash\":\"plugin-setting\",\"kid\":");
    store.live("INSERT INTO options VALUES (?, ?)", "site:note", JSON.stringify("about plugin-setting"));
    store.forgetCalls();
    expect((await store.deploy())?.message).toContain("cannot match to a key");
    expect(deploys()).toEqual([]);
  });

  it("finds encrypted settings in a restored table whatever its case", async () => {
    await saveSecret(ONE);
    store.live("ALTER TABLE options RENAME TO other; ALTER TABLE other RENAME TO Options");
    lose("camp-shop");
    store.setKey(TWO);
    expect((await store.deploy())?.message).toContain("Restore your saved recovery key");
  });

  it("stops when Cloudflare's answer about the key or the database is unclear", async () => {
    store.forgetCalls();
    // One answer without the key, one with it.
    store.changeAccount((state) => { state.workers["camp-shop"].secrets = {}; state.settingsAlsoShow = [{ type: "secret_text", name: "EMDASH_ENCRYPTION_KEY" }]; });
    expect((await store.deploy())?.message).toContain("two answers");
    store.changeAccount((state) => { state.fail = { "secret list": "Authentication error [code: 10000]" }; });
    expect((await store.deploy())?.message).toContain("Authentication error");
    lose("camp-shop");
    store.changeAccount((state) => { state.fail = { "d1 execute DB": "D1 is overloaded" }; });
    expect((await store.deploy())?.message).toContain("D1 is overloaded");
    expect(deploys()).toEqual([]);
  });
});

describe("a plugin installed from the Registry and also built in", () => {
  const install = (id: string, source: string) => {
    store.live("CREATE TABLE IF NOT EXISTS _plugin_state (plugin_id TEXT PRIMARY KEY, source TEXT NOT NULL)");
    store.live("INSERT OR REPLACE INTO _plugin_state VALUES (?, ?)", id, source);
  };

  it("stops before the upload and says to keep the data", async () => {
    await store.deploy();
    store.mount(COMMERCE);
    install(COMMERCE, "registry");
    store.forgetCalls();
    const stop = await store.deploy();
    expect(stop?.message).toContain(`DinkusKit Commerce (${COMMERCE})`);
    expect(stop?.message).toContain("KEEPING ITS DATA");
    install(COMMERCE, "marketplace");
    expect((await store.deploy())?.message).toContain("KEEPING ITS DATA");
    expect(deploys()).toEqual([]);
    // Uninstalled in the admin, the store's own copy takes over with a config row.
    install(COMMERCE, "config");
    expect(await store.deploy()).toBeNull();
  });

  it("lets a store keep a Registry plugin it does not build in", async () => {
    await store.deploy();
    store.mount(COMMERCE);
    install("r_mzfpqg3qrtx5yhul", "registry");
    expect(await store.deploy()).toBeNull();
  });

  it("deploys onto a fresh database without the table, and stops when the build cannot be read", async () => {
    store.mount(COMMERCE);
    expect(await store.deploy()).toBeNull();
    store.forgetCalls();
    writeFileSync(join(store.root, "build.mjs"), `${readFileSync(join(store.root, "build.mjs"), "utf8")}\nwriteFileSync("dist/server/chunks/middleware.mjs", "");`);
    expect((await store.deploy())?.message).toContain("Could not find which plugins this build runs");
    expect(deploys()).toEqual([]);
  });
});

describe("the build output", () => {
  const afterBuild = (code: string) => writeFileSync(join(store.root, "build.mjs"), `${readFileSync(join(store.root, "build.mjs"), "utf8")}\n${code}`);

  it("is refused when it holds the key or lost what protects it", async () => {
    await store.deploy();
    store.forgetCalls();
    const build = readFileSync(join(store.root, "build.mjs"), "utf8");
    for (const [code, problem] of [
      ["writeFileSync('dist/server/wrangler.json', JSON.stringify({ ...config, secrets: undefined }));", "does not match wrangler.jsonc"],
      ["writeFileSync('dist/server/wrangler.json', JSON.stringify({ ...config, name: 'other' }));", "does not match wrangler.jsonc"],
      ["writeFileSync('dist/server/chunks/leak.mjs', readFileSync('.env', 'utf8'));", "contained EMDASH_ENCRYPTION_KEY"],
    ] as const) {
      writeFileSync(join(store.root, "build.mjs"), build);
      afterBuild(code);
      const stop = await store.deploy();
      expect(stop?.message).toContain(problem);
    }
    expect(existsSync(join(store.root, "dist"))).toBe(false);
    // A key in another env file the build loads counts too.
    writeFileSync(join(store.root, ".env.local"), `EMDASH_ENCRYPTION_KEY=${TWO}\n`);
    writeFileSync(join(store.root, "build.mjs"), build);
    afterBuild("writeFileSync('dist/server/chunks/leak.mjs', readFileSync('.env.local', 'utf8'));");
    expect((await store.deploy())?.message).toContain("contained EMDASH_ENCRYPTION_KEY");
    // So does a Cloudflare login. A directory that only looks like an env file is left alone.
    mkdirSync(join(store.root, ".env.d"));
    writeFileSync(join(store.root, ".env.local"), "CLOUDFLARE_API_TOKEN=another-synthetic-login\n");
    const login = await store.deploy();
    expect(login?.message).toContain("or a Cloudflare login");
    expect(login?.message).not.toContain("another-synthetic-login");
    // A build that fails after writing the key is cleaned up as well.
    expect((await store.deploy(["--yes"], { env: { FAKE_BUILD_FAILS: "1" } }))?.message).toContain("The build failed");
    for (const path of store.projectFiles().filter((file) => file.includes("/dist/"))) expect(readFileSync(path, "utf8")).not.toContain(ONE);
    expect(deploys()).toEqual([]);
    expect(said()).not.toContain(ONE);
  });
});

describe("the starter's wrangler.jsonc", () => {
  // A store that has deployed has its own values in the file; the template must not.
  it.skipIf(readFileSync("starter/wrangler.jsonc", "utf8").includes("\"account_id\""))("is the one these tests start from", () => {
    expect(readFileSync("starter/wrangler.jsonc", "utf8")).toBe(readFileSync("tests/fixtures/starter-wrangler.jsonc", "utf8"));
  });

  it("holds the generated starter config's own values and no one's account", () => {
    const starter = store.config();
    for (const key of ["name", "account_id", "d1_databases", "r2_buckets", "kv_namespaces", "ratelimits"]) expect(starter).not.toHaveProperty(key);
    const filled = {
      ...starter, name: "camp-shop", account_id: ACCOUNT_ID, vars: { ...starter.vars, EMDASH_SITE_URL: "https://camp-shop.camp.workers.dev" },
      d1_databases: [{ binding: "DB", database_name: "camp-shop-db", database_id: "11111111-1111-1111-1111-111111111111" }],
      r2_buckets: [{ binding: "MEDIA", bucket_name: "camp-shop-media" }], kv_namespaces: [{ binding: "SESSION", id: "d".repeat(32) }],
      ratelimits: [{ name: "RATE_LIMITER", namespace_id: "12345", simple: { limit: 120, period: 60 } }],
    };
    const variables = {
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID, DINKUS_WORKER_NAME: "camp-shop", DINKUS_D1_DATABASE_NAME: "camp-shop-db",
      DINKUS_D1_DATABASE_ID: "11111111-1111-1111-1111-111111111111", DINKUS_R2_BUCKET_NAME: "camp-shop-media",
      DINKUS_SESSION_KV_ID: "d".repeat(32), DINKUS_RATE_LIMIT_NAMESPACE_ID: "12345", EMDASH_SITE_URL: "https://camp-shop.camp.workers.dev",
    };
    expect(starterBuildConfig(filled)).toEqual(registryConfig(variables, { starter: true }));
    // A Registry store built in CI keeps its own defaults.
    expect(registryConfig(variables)).toMatchObject({ workers_dev: false, vars: { DINKUS_EMDASH_ADMIN_ENABLED: "0" } });
    expect(registryConfig(variables)).not.toHaveProperty("secrets");
  });

  it("gives every store name its own steady rate-limit namespace", () => {
    expect(rateLimitNamespace("camp-shop")).toBe(rateLimitNamespace("camp-shop"));
    expect(rateLimitNamespace("camp-shop")).not.toBe(rateLimitNamespace("camp-shop-2"));
    for (const name of ["a", "camp-shop", "z".repeat(55)]) {
      const id = Number(rateLimitNamespace(name));
      expect(Number.isInteger(id) && id >= 1 && id <= 4294967295).toBe(true);
    }
  });

  it("upgrades a retained pre-inventory wrangler.jsonc without losing existing bindings, migration tags, or comments", async () => {
    const starter = store.config();
    // Simulate a pre-PR retained wrangler.jsonc that already had its own DO binding and migration tag v1.
    const preInventory = {
      ...starter,
      name: "camp-shop",
      account_id: ACCOUNT_ID,
      vars: { ...starter.vars, EMDASH_SITE_URL: "https://camp-shop.camp.workers.dev" },
      d1_databases: [{ binding: "DB", database_name: "camp-shop-db", database_id: "11111111-1111-1111-1111-111111111111" }],
      r2_buckets: [{ binding: "MEDIA", bucket_name: "camp-shop-media" }],
      kv_namespaces: [{ binding: "SESSION", id: "d".repeat(32) }],
      ratelimits: [{ name: "RATE_LIMITER", namespace_id: "12345", simple: { limit: 120, period: 60 } }],
      durable_objects: { bindings: [{ name: "CUSTOM_DO", class_name: "CustomObject" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["CustomObject"] }],
    };
    const upgraded = upgradeInventoryConfig(preInventory);
    expect(upgraded.changed).toBe(true);
    expect(upgraded.config.durable_objects.bindings).toEqual([
      { name: "CUSTOM_DO", class_name: "CustomObject" },
      { name: "INVENTORY_POOL", class_name: "InventoryPool" },
    ]);
    expect(upgraded.config.migrations).toEqual([
      { tag: "v1", new_sqlite_classes: ["CustomObject"] },
      { tag: "v2", new_sqlite_classes: ["InventoryPool"] },
    ]);
    // Idempotent on repeat run
    expect(upgradeInventoryConfig(upgraded.config).changed).toBe(false);
    // Upgraded config passes starterBuildConfig cleanly
    expect(starterBuildConfig(upgraded.config).durable_objects.bindings).toHaveLength(2);

    // Full deploy on a retained pre-PR wrangler.jsonc (no durable_objects or migrations) upgrades in place cleanly.
    const rawPath = join(store.root, "wrangler.jsonc");
    const preText = readFileSync(rawPath, "utf8")
      .replace(/\n\s*\/\/ Store Worker[\s\S]*?"migrations":[^\n]+\n/u, "\n");
    expect(preText).not.toContain("INVENTORY_POOL");
    writeFileSync(rawPath, preText);
    expect(await store.deploy(["--yes"], { spawn })).toBeNull();
    const after = store.config();
    expect(after.durable_objects.bindings).toContainEqual({ name: "INVENTORY_POOL", class_name: "InventoryPool" });
    expect(after.migrations).toContainEqual({ tag: "v1", new_sqlite_classes: ["InventoryPool"] });
    expect(readFileSync(rawPath, "utf8")).toContain("// Every deploy keeps the Worker's saved key");
  });

  it("preserves an owner's saved custom INVENTORY_STORE binding in starterBuildConfig and rejects invalid ones", () => {
    const starter = store.config();
    const customStore = {
      storeId: "https://shop.custom.example",
      siteId: "custom-site",
      poolId: "warehouse-west",
      locationId: "loc-west-1",
      returnsId: "loc-returns-9",
    };
    const filled = {
      ...starter,
      name: "camp-shop",
      account_id: ACCOUNT_ID,
      vars: { ...starter.vars, EMDASH_SITE_URL: "https://camp-shop.camp.workers.dev", INVENTORY_STORE: customStore },
      d1_databases: [{ binding: "DB", database_name: "camp-shop-db", database_id: "11111111-1111-1111-1111-111111111111" }],
      r2_buckets: [{ binding: "MEDIA", bucket_name: "camp-shop-media" }],
      kv_namespaces: [{ binding: "SESSION", id: "d".repeat(32) }],
      ratelimits: [{ name: "RATE_LIMITER", namespace_id: "12345", simple: { limit: 120, period: 60 } }],
    };
    expect(starterBuildConfig(filled).vars.INVENTORY_STORE).toEqual(customStore);

    const invalid = {
      ...filled,
      vars: { ...filled.vars, INVENTORY_STORE: { ...customStore, returnsId: customStore.locationId } },
    };
    expect(() => starterBuildConfig(invalid)).toThrow("Invalid Store Worker inventory binding configuration");
  });
});
