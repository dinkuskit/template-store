import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { withSecretsFile, workerKeyState } from "../../starter/scripts/lib/deploy-key.mjs";
import { cloudflareAccount, commandRunner, needsWorkersPaid, pinnedWrangler, saveStoreBinding, saveStoreConfig } from "../../starter/scripts/lib/deploy-wrangler.mjs";
import { ACCOUNT_ID, API_TOKEN, testKey } from "./helpers/deploy-store.js";

// The real pinned Wrangler against a pretend Cloudflare API on this machine: the words and shapes the deploy reads.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const DATABASE_ID = "11111111-1111-1111-1111-111111111111";
const KV_ID = "d".repeat(32);
const VERSION_ID = "33333333-3333-3333-3333-333333333333";
const base = `/accounts/${ACCOUNT_ID}`;
const home = mkdtempSync(join(tmpdir(), "deploy-wrangler-"));
type Answer = { result?: unknown; error?: { code: number; message: string }; status?: number };
let answers: Record<string, Answer>;
let requests: { method: string; path: string; body: string; headers: object }[];
let server: Server;
let api: string;
const notFound = { error: { code: 10007, message: "This Worker does not exist on your account." }, status: 404 };

beforeAll(async () => {
  cpSync("tests/fixtures/starter-wrangler.jsonc", join(home, "wrangler.jsonc"));
  // What a store's .env could try: Wrangler loads the file by itself, and the deploy's own values must win.
  writeFileSync(join(home, ".env"), `WRANGLER_CI_OVERRIDE_NAME=other-worker\nCLOUDFLARE_ACCOUNT_ID=${"b".repeat(32)}\nCLOUDFLARE_ENV=staging\n`);
  saveStoreBinding(home, "d1_databases", { binding: "DB", database_name: "camp-shop-db", database_id: DATABASE_ID });
  saveStoreConfig(home, { env: { staging: { name: "staging-shop", account_id: "b".repeat(32), d1_databases: [{ binding: "DB", database_name: "staging-db", database_id: "22222222-2222-2222-2222-222222222222" }] } } });
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const path = decodeURIComponent(request.url!.split("?")[0]!);
      requests.push({ method: request.method!, path, body, headers: request.headers });
      const answer = answers[`${request.method} ${path}`] ?? { error: { code: 9999, message: `unexpected ${request.method} ${path}` }, status: 404 };
      response.writeHead(answer.status ?? 200, { "Content-Type": "application/json" });
      const laterPage = Number(new URL(request.url!, api).searchParams.get("page") ?? 1) > 1;
      response.end(JSON.stringify({ success: !answer.error, errors: answer.error ? [answer.error] : [], messages: [], result: laterPage ? [] : answer.result ?? null, result_info: { page: 1, per_page: 1000, count: 1, total_count: 1, total_pages: 1 } }));
    });
  });
  await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); rmSync(home, { recursive: true, force: true }); });

function account({ token = API_TOKEN as string | null, login = {}, log = (_line: string) => {} } = {}) {
  requests = [];
  const secrets = new Set<string>([testKey(1)]);
  const [node, wrangler] = pinnedWrangler(resolve(".")) as [string, string];
  const runner = commandRunner({ root: home, log, secrets, spawn, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, ...(token ? { CLOUDFLARE_API_TOKEN: token } : {}), ...login } });
  const cloudflare = cloudflareAccount({
    root: home, runner, secrets,
    // The deploy pins Cloudflare's own API address, so it is changed only inside the test's Wrangler.
    wrangler: [node, "--import", `data:text/javascript,process.env.CLOUDFLARE_API_BASE_URL=${JSON.stringify(api)}`, wrangler],
    fetch: ((url: string, init: RequestInit) => fetch(url.replace("https://api.cloudflare.com/client/v4", api), init)) as typeof fetch,
  });
  cloudflare.useAccount(ACCOUNT_ID);
  return cloudflare;
}

describe("the pinned Wrangler", () => {
  it("says who is logged in, and that nobody is", async () => {
    answers = {
      "GET /user/tokens/verify": { result: { id: "t", status: "active" } }, "GET /user": { result: { email: "owner@example.test" } },
      "GET /accounts": { result: [{ id: ACCOUNT_ID, name: "Camp" }] },
      "GET /memberships": { result: [{ id: "m", account: { id: ACCOUNT_ID, name: "Camp" } }] },
    };
    expect((await account().whoami())?.accounts).toMatchObject([{ id: ACCOUNT_ID, name: "Camp" }]);
    expect(await account({ token: null }).whoami()).toBeNull();
  });

  it("tells a Worker with the key, without it, missing, and an error apart", async () => {
    const path = `GET ${base}/workers/scripts/camp-shop/secrets`;
    const state = async () => workerKeyState(await account().secretList("camp-shop"), "camp-shop");
    answers = { [path]: { result: [{ name: "EMDASH_ENCRYPTION_KEY", type: "secret_text" }] } };
    expect(await state()).toBe("present");
    answers = { [path]: { result: [] } };
    expect(await state()).toBe("absent");
    answers = { [path]: notFound };
    expect(await state()).toBe("no-worker");
    answers = { [path]: { error: { code: 10000, message: "Authentication error" }, status: 403 } };
    expect(await state()).toBe("unclear");
  });

  it("lists and creates the store's resources, and refuses a taken name", async () => {
    answers = {
      [`GET ${base}/d1/database`]: { result: [{ name: "camp-shop-db", uuid: DATABASE_ID }] },
      [`GET ${base}/r2/buckets`]: { result: { buckets: [{ name: "first-page", creation_date: "2026-12-01T00:00:00.000Z" }] } },
      [`GET ${base}/r2/buckets/second-page`]: { result: { name: "second-page" } },
      [`GET ${base}/r2/buckets/free`]: { error: { code: 10006, message: "The specified bucket does not exist." }, status: 404 },
      [`GET ${base}/storage/kv/namespaces`]: { result: [{ id: KV_ID, title: "camp-shop-session" }] },
    };
    const cloudflare = account();
    expect(await cloudflare.taken("d1", "camp-shop-db")).toEqual({ name: "camp-shop-db", id: DATABASE_ID });
    expect(await cloudflare.taken("d1", "free")).toBeUndefined();
    expect(await cloudflare.taken("kv", "camp-shop-session")).toEqual({ name: "camp-shop-session", id: KV_ID });
    expect(await cloudflare.taken("r2", "first-page")).toBeTruthy();
    expect(await cloudflare.taken("r2", "second-page")).toBeTruthy();
    expect(await cloudflare.taken("r2", "free")).toBeFalsy();
    // A new account has no buckets at all.
    answers[`GET ${base}/r2/buckets`] = { result: { buckets: [] } };
    expect(await cloudflare.taken("r2", "free")).toBeFalsy();

    answers = {
      [`POST ${base}/d1/database`]: { result: { name: "camp-shop-db", uuid: DATABASE_ID } },
      [`POST ${base}/r2/buckets`]: { result: {} },
      [`POST ${base}/storage/kv/namespaces`]: { result: { id: KV_ID, title: "camp-shop-session" } },
    };
    const before = readFileSync(join(home, "wrangler.jsonc"), "utf8");
    expect(await cloudflare.create("d1", "camp-shop-db")).toBe(DATABASE_ID);
    expect(await cloudflare.create("r2", "camp-shop-media")).toBe("camp-shop-media");
    expect(await cloudflare.create("kv", "camp-shop-session")).toBe(KV_ID);
    // Only the deploy writes wrangler.jsonc.
    expect(readFileSync(join(home, "wrangler.jsonc"), "utf8")).toBe(before);
    answers = { [`POST ${base}/r2/buckets`]: { error: { code: 10004, message: "The bucket you tried to create already exists, and you own it." }, status: 409 } };
    await expect(cloudflare.create("r2", "camp-shop-media")).rejects.toThrow("already exists, and you own it");
  });

  it("reads the live database by its saved ID, and never takes an error for an empty answer", async () => {
    answers = { [`POST ${base}/d1/database/${DATABASE_ID}/query`]: { result: [{ results: [{ kid: "0123abcd" }], success: true, meta: {} }] } };
    expect(await account().query("SELECT 1")).toEqual([{ kid: "0123abcd" }]);
    answers = { [`POST ${base}/d1/database/${DATABASE_ID}/query`]: { error: { code: 7500, message: "no such table: options" }, status: 400 } };
    await expect(account().query("SELECT 1")).rejects.toThrow("no such table: options");
  });

  it("hands over a login that is then hidden, for what only the API answers", async () => {
    answers = {
      [`GET ${base}/workers/subdomain`]: { result: { subdomain: "camp" } },
      [`GET ${base}/workers/scripts/camp-shop/settings`]: { result: { bindings: [{ type: "d1", name: "DB", id: DATABASE_ID }] } },
      [`GET ${base}/workers/scripts/missing/settings`]: notFound,
    };
    const cloudflare = account();
    expect(await cloudflare.subdomain()).toBe("camp");
    expect(await cloudflare.workerBindings("camp-shop")).toEqual([{ type: "d1", name: "DB", id: DATABASE_ID }]);
    expect(await cloudflare.workerBindings("missing")).toBeNull();
    // An API key and email work as well as a token.
    expect(await account({ token: null, login: { CLOUDFLARE_API_KEY: "synthetic-key-for-tests", CLOUDFLARE_EMAIL: "owner@example.test" } }).subdomain()).toBe("camp");
    expect(requests.at(-1)?.headers).toMatchObject({ "x-auth-key": "synthetic-key-for-tests", "x-auth-email": "owner@example.test" });
    answers = { [`GET ${base}/workers/subdomain`]: { error: { code: 10000, message: `Authentication error for ${API_TOKEN}` }, status: 403 } };
    await expect(cloudflare.subdomain()).rejects.toThrow("Authentication error for [hidden]");
  });

  it("uploads the key from the file, and without one asks Cloudflare to keep the saved key", async () => {
    mkdirSync(join(home, "dist/server"), { recursive: true });
    writeFileSync(join(home, "dist/server/entry.mjs"), "export default { fetch() { return new Response('ok'); } };\n");
    writeFileSync(join(home, "dist/server/wrangler.json"), JSON.stringify({
      name: "camp-shop", account_id: ACCOUNT_ID, main: "entry.mjs", compatibility_date: "2026-10-07", no_bundle: true, workers_dev: true, preview_urls: false,
      secrets: { required: ["EMDASH_ENCRYPTION_KEY"] },
    }));
    const live = {
      [`GET ${base}/workers/subdomain`]: { result: { subdomain: "camp" } },
      [`GET ${base}/workers/scripts/camp-shop/deployments`]: { result: { deployments: [] } },
      [`POST ${base}/workers/scripts/camp-shop/versions`]: { result: { id: VERSION_ID, startup_time_ms: 1, metadata: {}, resources: { script: { etag: "e" } } } },
      [`POST ${base}/workers/scripts/camp-shop/deployments`]: { result: { id: VERSION_ID } },
      [`PATCH ${base}/workers/scripts/camp-shop/script-settings`]: { result: {} },
      [`PUT ${base}/workers/scripts/camp-shop`]: { result: { id: "camp-shop", tag: "t", etag: "e", startup_time_ms: 1, deployment_id: VERSION_ID } },
      [`GET ${base}/workers/workers/camp-shop`]: { result: { subdomain: { enabled: true, previews_enabled: false } } },
      [`GET ${base}/workers/scripts/camp-shop/subdomain`]: { result: { enabled: true, previews_enabled: false } },
      [`POST ${base}/workers/scripts/camp-shop/subdomain`]: { result: { enabled: true, previews_enabled: false } },
    };
    const lines: string[] = [];
    // Wrangler sends a first upload to the script and a later one to its versions.
    const uploaded = () => JSON.parse(requests.filter(({ body }) => body.includes("\"main_module\"")).at(-1)!.body.match(/\r\n\r\n(\{"main_module".*?\})\r\n/)![1]!).bindings;
    const cloudflare = account({ log: (line) => { lines.push(line); } });

    answers = { ...live, [`GET ${base}/workers/services/camp-shop`]: notFound };
    // A new Worker without the key is refused by Wrangler itself, before anything is uploaded.
    const without = await cloudflare.deploy("camp-shop");
    expect(without.status).not.toBe(0);
    expect(without.stderr).toContain("required secrets have not been set: EMDASH_ENCRYPTION_KEY");
    expect(requests.some(({ method }) => method !== "GET")).toBe(false);

    const first = await withSecretsFile({ EMDASH_ENCRYPTION_KEY: testKey(1) }, (file: string) => cloudflare.deploy("camp-shop", file));
    expect(first).toMatchObject({ status: 0, stdout: expect.stringContaining(`Current Version ID: ${VERSION_ID}`) });
    expect(uploaded()).toEqual([{ name: "EMDASH_ENCRYPTION_KEY", type: "secret_text", text: testKey(1) }]);

    answers = { ...live, [`GET ${base}/workers/services/camp-shop`]: { result: { id: "camp-shop", default_environment: { environment: "production", script: { tag: "t", last_deployed_from: "wrangler" } } } },
      [`GET ${base}/workers/scripts/camp-shop/secrets`]: { result: [{ name: "EMDASH_ENCRYPTION_KEY", type: "secret_text" }] } };
    const second = await cloudflare.deploy("camp-shop");
    expect(second.status).toBe(0);
    expect(uploaded()).toEqual([{ name: "EMDASH_ENCRYPTION_KEY", type: "inherit" }]);
    expect(lines.join("\n")).not.toContain(testKey(1));

    // A new setup link on a store that has its key: only the link's token is sent, and Cloudflare is asked to keep the rest.
    const metadata = () => JSON.parse(requests.filter(({ body }) => body.includes("\"main_module\"")).at(-1)!.body.match(/\r\n\r\n(\{"main_module".*?\})\r\n/)![1]!);
    const token = "0123456789abcdef".repeat(4);
    expect((await withSecretsFile({ DINKUS_BOOTSTRAP_TOKEN: token }, (file: string) => cloudflare.deploy("camp-shop", file))).status).toBe(0);
    expect(metadata().bindings).toEqual([{ name: "EMDASH_ENCRYPTION_KEY", type: "inherit" }, { name: "DINKUS_BOOTSTRAP_TOKEN", type: "secret_text", text: token }]);
    expect(metadata().keep_bindings).toEqual(expect.arrayContaining(["secret_text"]));

    answers[`POST ${base}/workers/scripts/camp-shop/versions`] = { error: { code: 10195, message: "In order to use Dynamic Workers, you must switch to a paid plan at https://dash.cloudflare.com/x/workers/plans." }, status: 403 };
    const refused = await cloudflare.deploy("camp-shop");
    expect(refused.status).not.toBe(0);
    expect(needsWorkersPaid(refused.stderr)).toBe(true);
    expect(needsWorkersPaid("Authentication error [code: 10000]")).toBe(false);
  });
});
