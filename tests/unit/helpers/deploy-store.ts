import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";

import { expect } from "vitest";

import { runDeploy } from "../../../scripts/deploy.mjs";
import { fakeWrangler } from "./fake-wrangler.mjs";

/** A well-formed EmDash key made of one repeated byte: never a real one. */
export const testKey = (byte: number) => `emdash_enc_v1_${Buffer.alloc(32, byte).toString("base64url")}`;
export const ACCOUNT_ID = "a".repeat(32);
export const API_TOKEN = "synthetic-login-for-tests";
export const COMMERCE = "r_gshdrqaldna3r7sn";
const FAKE_WRANGLER = resolve("tests/unit/helpers/fake-wrangler.mjs");

/** Answers Wrangler commands without a process each, which is ten times faster; the build is still a real child. */
const spawnFast = ((command: string, args: string[], options: { env: Record<string, string> }) => {
  if (args[0] !== FAKE_WRANGLER) return spawn(command, args, options as object);
  const { status, stdout, stderr } = fakeWrangler(args.slice(1), options.env);
  const child = Object.assign(new EventEmitter(), { stdout: Readable.from([stdout]), stderr: Readable.from([stderr]) });
  let open = 2;
  for (const stream of [child.stdout, child.stderr]) stream.on("end", () => { open -= 1; if (open === 0) child.emit("close", status); });
  return child;
}) as unknown as typeof spawn;

// Stands in for `astro build`: what the adapter writes, including the plain-text key EmDash's build leaves behind.
const FAKE_BUILD = `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const config = JSON.parse(readFileSync("runs/registry/wrangler.jsonc", "utf8"));
mkdirSync("dist/server/chunks", { recursive: true });
writeFileSync("dist/server/.dev.vars", readFileSync(".env", "utf8"));
const plugins = JSON.parse(readFileSync("mounted.json", "utf8"));
writeFileSync("dist/server/chunks/middleware.mjs", "var sandboxedPlugins = " + JSON.stringify(plugins.map((id) => ({ id, code: 'id: "r_not_a_plugin"' }))) + ";");
writeFileSync("dist/server/wrangler.json", JSON.stringify({ ...config, main: "entry.mjs" }));
writeFileSync("built.json", JSON.stringify({ keyInEnv: "EMDASH_ENCRYPTION_KEY" in process.env, profile: process.env.DINKUS_HOSTING_PROFILE }));
if (process.env.FAKE_BUILD_FAILS) process.exit(1);
`;

/** A store checkout and a Cloudflare account that exist only in a temporary directory. */
export function deployStore({ parent = tmpdir() } = {}) {
  const home = mkdtempSync(join(parent, "deploy-test-"));
  const root = join(home, "store");
  const temp = join(home, "tmp");
  const database = join(home, "d1.sqlite");
  const accountFile = join(home, "account.json");
  mkdirSync(root);
  mkdirSync(temp);
  cpSync("tests/fixtures/starter-wrangler.jsonc", join(root, "wrangler.jsonc"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "camp-shop" }));
  writeFileSync(join(root, "mounted.json"), "[]");
  writeFileSync(join(root, "build.mjs"), FAKE_BUILD);
  writeFileSync(join(root, ".env"), `# local\nEMDASH_ENCRYPTION_KEY=${testKey(1)}\n`);
  new DatabaseSync(database).close();
  writeFileSync(accountFile, JSON.stringify({
    loggedIn: true, token: API_TOKEN, accounts: [{ id: ACCOUNT_ID, name: "Camp" }],
    d1: [], r2: [], kv: [], workers: {}, calls: [], database,
  }));

  const account = () => JSON.parse(readFileSync(accountFile, "utf8"));
  const output: string[] = [];
  /** What only the person at the terminal saw. */
  const shown: string[] = [];
  /** Cloudflare's API as the deploy reads it. */
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${API_TOKEN}`);
    const { pathname } = new URL(String(url));
    const state = account();
    const none = (code: number, message: string) => Response.json({ success: false, errors: [{ code, message }], result: null }, { status: 404 });
    if (pathname.endsWith("/workers/subdomain")) return Response.json({ success: true, result: { subdomain: "camp" } });
    const worker = pathname.match(/\/workers\/scripts\/([^/]+)\/settings$/)?.[1];
    if (worker) return state.workers[worker] ? Response.json({ success: true, result: { bindings: [
      ...(state.workers[worker].bindings ?? []), ...Object.keys(state.workers[worker].secrets).map((name) => ({ type: "secret_text", name })), ...(state.settingsAlsoShow ?? []),
    ] } }) : none(10007, "This Worker does not exist on your account.");
    const bucket = pathname.match(/\/r2\/buckets\/([^/]+)$/)?.[1];
    if (bucket) return [...state.r2, ...(state.r2SecondPage ?? [])].some(({ name }: { name: string }) => name === bucket) ? Response.json({ success: true, result: { name: bucket } }) : none(10006, "The specified bucket does not exist.");
    throw new Error(`unexpected request: ${pathname}`);
  };
  return {
    root, temp, output, shown, account, api,
    changeAccount(change: (state: ReturnType<typeof account>) => void) {
      const state = account();
      change(state);
      writeFileSync(accountFile, JSON.stringify(state));
    },
    /** Runs SQL on the store's live database, as the deployed store would have. */
    live(sql: string, ...values: string[]) {
      const db = new DatabaseSync(database);
      if (values.length > 0) db.prepare(sql).run(...values);
      else db.exec(sql);
      db.close();
    },
    setKey: (value: string) => writeFileSync(join(root, ".env"), `EMDASH_ENCRYPTION_KEY=${value}\n`),
    mount: (...ids: string[]) => writeFileSync(join(root, "mounted.json"), JSON.stringify(ids)),
    config: () => JSON.parse(readFileSync(join(root, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "")),
    /** The Wrangler commands of the latest run, without the --config and --env= they all have. */
    commands: () => account().calls.map(({ argv }: { argv: string[] }) => argv.filter((arg, index) => arg !== "--env=" && arg !== "--config" && argv[index - 1] !== "--config").join(" ")),
    forgetCalls() { this.changeAccount((state) => { state.calls = []; }); output.length = 0; shown.length = 0; },
    async deploy(argv: string[] = ["--yes"], options: Record<string, unknown> = {}) {
      const { env, ...rest } = options as { env?: Record<string, string> };
      try {
        await runDeploy({
          argv, root, log: (line: string) => { output.push(line); },
          env: { PATH: process.env.PATH!, HOME: home, FAKE_ACCOUNT: accountFile, ...env },
          wrangler: [process.execPath, FAKE_WRANGLER], prepareStep: [process.execPath, "--version"], buildStep: [process.execPath, "build.mjs"], spawn: spawnFast,
          fetch: api,
          ask: async () => null,
          showSecret: (line: string) => { shown.push(line); },
          ...rest,
        });
        return null;
      } catch (error) {
        output.push((error as Error).message);
        return error as Error & { exitCode?: number };
      }
    },
    /** The same deploy in its own process, for signals. */
    spawnDeploy() {
      const program = `import { expect } from "vitest";

import { runDeploy } from ${JSON.stringify(resolve("scripts/deploy.mjs"))};
        await runDeploy({ argv: ["--yes"], root: ${JSON.stringify(root)}, wrangler: [process.execPath, ${JSON.stringify(FAKE_WRANGLER)}],
          prepareStep: [process.execPath, "--version"], buildStep: [process.execPath, "build.mjs"],
          fetch: async (url) => String(url).endsWith("/subdomain")
            ? Response.json({ success: true, result: { subdomain: "camp" } })
            : Response.json({ success: false, errors: [{ code: String(url).includes("/r2/") ? 10006 : 10007 }] }) });`;
      return spawn(process.execPath, ["--input-type=module", "-e", program], {
        cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH!, HOME: home, TMPDIR: temp, FAKE_ACCOUNT: accountFile },
      });
    },
    /** The process id of a fake Wrangler that hangs, once there is one. */
    hangingPid: () => (existsSync(`${accountFile}.pid`) ? Number(readFileSync(`${accountFile}.pid`, "utf8")) : undefined),
    /** Every file the deploy left in the project, for finding a leaked key. */
    projectFiles: () => readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name !== ".env").map((entry) => join(entry.parentPath, entry.name)),
    devVars: () => existsSync(join(root, "dist/server/.dev.vars")),
    remove: () => rmSync(home, { recursive: true, force: true }),
  };
}
