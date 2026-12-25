#!/usr/bin/env node

/**
 * Proves that what a merchant gets is a store of its own. It packs starter/ from the commit that is checked out, checks
 * the archive and its size, unpacks it outside every repository, and does there what a merchant does: install, open the
 * shop, a product and the cart, type-check, build, test, and try a deploy without one. There is no GitHub token, `git`
 * only logs and fails, and pnpm starts with an empty store.
 *
 * Usage: node scripts/scaffold-proof.mjs [--release-gate] [--keep]
 *   (neither)       Candidate mode, for pull requests. npm has no @dinkuskit/host yet, so this commit's packages/host is
 *                   packed and the unpacked copy gets one override that installs it. The archive itself isn't changed.
 *   --release-gate  The archive as it is: no override, `pnpm install --frozen-lockfile`, npm only.
 *   --keep          Leaves the folder it worked in, and says where.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { buildStarterArtifact, readTar } from "./lib/starter-archive.mjs";
import { BEFORE_THE_SPLIT, currentBudget, overBudget } from "./lib/starter-budget.mjs";

const root = resolve(import.meta.dirname, "..");
const HOST = "@dinkuskit/host";
const LARGEST = 15;
const PRODUCT = "/products/demo-mug";
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];

/** The store's own entry in a pnpm lockfile, name to the version package.json asked for, and every package it locks. */
export function readLockfile(text) {
  const direct = {};
  const packages = new Set();
  let section = "";
  let importer = "";
  let name = "";
  for (const line of text.split("\n")) {
    const top = /^(\S[^:]*):/u.exec(line);
    if (top) section = top[1];
    else if (section === "importers") {
      importer = /^ {2}(\S.*):$/u.exec(line)?.[1] ?? importer;
      name = /^ {6}'?([^' ]+)'?:$/u.exec(line)?.[1] ?? name;
      const specifier = /^ {8}specifier: (.+)$/u.exec(line)?.[1];
      if (specifier && importer === ".") direct[name] = specifier.replace(/^'(.*)'$/u, "$1");
    } else if (section === "packages") {
      const found = /^ {2}'?([^' ]+)'?:$/u.exec(line)?.[1];
      if (found) packages.add(found);
    }
  }
  return { direct, packages };
}

/** How the lockfile and package.json differ. `awaitsHost` when all that is missing is the package npm doesn't have. */
export function lockfileGaps(pkg, lockfile) {
  const wanted = Object.assign({}, ...DEPENDENCY_FIELDS.map((field) => pkg[field]));
  const { direct, packages } = readLockfile(lockfile);
  const gaps = [
    ...Object.entries(wanted).filter(([name, range]) => direct[name] !== range).map(([name, range]) => ({ name, why: direct[name] ? `locked for ${direct[name]}, not ${range}` : "not locked" })),
    ...Object.keys(direct).filter((name) => !(name in wanted)).map((name) => ({ name, why: "locked, but not in package.json" })),
  ];
  if (packages.size === 0) gaps.push({ name: "pnpm-lock.yaml", why: "locks nothing" });
  return { gaps, awaitsHost: gaps.length === 1 && gaps[0].name === HOST && gaps[0].why === "not locked" };
}

/** A folder no repository or workspace is above, so that nothing outside the archive can help it. */
function outsideFolder() {
  const folder = mkdtempSync(join(realpathSync(process.platform === "win32" ? process.env.TEMP : "/tmp"), "scaffold-proof-"));
  for (let above = dirname(folder); ; above = dirname(above)) {
    const found = [".git", "package.json", "pnpm-workspace.yaml", "node_modules"].find((name) => existsSync(join(above, name)));
    if (found) throw new Error(`${join(above, found)} is above the proof's folder, so the store wouldn't be on its own`);
    if (above === dirname(above)) return folder;
  }
}

/** Where pnpm itself is, past version managers' stand-ins, which look for their settings in the home folder. */
function pnpmCommand() {
  const own = process.env.npm_execpath;
  if (own && /pnpm/u.test(own) && existsSync(own)) return own;
  const found = process.env.PATH.split(delimiter).filter((dir) => !/[\\/]shims$/u.test(dir)).map((dir) => join(dir, "pnpm")).find(existsSync);
  if (!found) throw new Error("pnpm is not on PATH");
  return realpathSync(found);
}

/** Only what a merchant's shell has: nothing of this repository, of CI or of whoever runs this comes along. */
function merchantsShell(folder) {
  const bin = join(folder, "bin");
  const home = join(folder, "home");
  const gitLog = join(folder, "git.log");
  for (const dir of [bin, home, join(folder, "tmp")]) mkdirSync(dir);
  writeFileSync(gitLog, "");
  const script = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  script("git", `echo "git $*" >> '${gitLog}'\necho 'git is not available here' >&2\nexit 128`);
  const pnpm = pnpmCommand();
  // A script says so in its first line; anything else is a program.
  const isScript = /\.[cm]?js$/u.test(pnpm) || readFileSync(pnpm).subarray(0, 64).toString("latin1").startsWith("#!/usr/bin/env node");
  script("pnpm", `exec ${isScript ? `'${process.execPath}' ` : ""}'${pnpm}' "$@"`);
  script("node", `exec '${process.execPath}' "$@"`);
  return {
    gitLog,
    env: {
      PATH: [bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter), HOME: home, TMPDIR: join(folder, "tmp"), LANG: "C.UTF-8", CI: "1",
      GITHUB_TOKEN: "", GH_TOKEN: "", ASTRO_TELEMETRY_DISABLED: "1", WRANGLER_SEND_METRICS: "false", ASTRO_DEV_BACKGROUND: "0",
    },
  };
}

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer().once("error", fail);
    probe.listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => done(port)); });
  });
}

const seconds = (since) => Number(((performance.now() - since) / 1000).toFixed(1));

class Proof {
  constructor({ env, store }) { this.env = env; this.store = store; this.times = {}; }

  /** Runs one command the way a merchant types it, and stops the proof when it fails. */
  run(label, args, { env = {}, cwd = this.store, expect = () => true } = {}) {
    const started = performance.now();
    const { status, stdout, stderr, error } = spawnSync("pnpm", args, { cwd, env: { ...this.env, ...env }, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    const output = `${stdout ?? ""}${stderr ?? ""}`;
    if (status !== 0 || !expect(output)) throw new Error(`${label} failed (pnpm ${args.join(" ")}, exit ${status ?? error?.message}):\n${output.trim().split("\n").slice(-60).join("\n")}`);
    this.times[label] = seconds(started);
    console.log(`ok   ${label} (${this.times[label]}s)`);
    return output;
  }

  /** Starts the demo store with its own command, and shops in it from outside. */
  async shop(started) {
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const server = spawn("pnpm", ["dev:fresh"], { cwd: this.store, env: { ...this.env, DINKUS_DEV_PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let log = "";
    let ended = false;
    for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => { log += chunk; });
    const closed = new Promise((done) => server.once("close", () => { ended = true; done(); }));
    const get = async (path, init) => {
      const response = await fetch(origin + path, { redirect: "manual", signal: AbortSignal.timeout(60_000), ...init });
      return { status: response.status, headers: response.headers, body: await response.text() };
    };
    const cookies = ({ headers }) => headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
    const must = (what, ok) => { if (!ok) throw new Error(what); };
    try {
      const until = async (path, ready) => {
        const deadline = Date.now() + 120_000;
        let last;
        do {
          must("the dev server stopped", !ended);
          last = await get(path).catch((error) => ({ status: String(error), body: "" }));
          if (last.status === 200 && ready(last.body)) return last;
          await sleep(300);
        } while (Date.now() < deadline);
        throw new Error(`${path} never was ready: ${last.status}`);
      };
      await until("/", () => true);
      // The owner signs in, which fills the demo shop.
      const signIn = await get("/_emdash/api/setup/dev-bypass");
      must(`signing in answered ${signIn.status}`, signIn.status === 200);
      await get("/_emdash/admin", { headers: { cookie: cookies(signIn) } });
      await until("/", (html) => html.includes(`href="${PRODUCT}"`));
      this.times["scaffold to usable storefront"] = seconds(started);
      const page = await until(PRODUCT, (html) => html.includes('action="/cart/add"'));
      const id = /name="id" value="([^"]+)"/u.exec(page.body)?.[1];
      must("the product page has no product to add", id);
      const added = await get("/cart/add", { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ id, quantity: "1" }) });
      must(`adding to the cart answered ${added.status}`, added.status === 303);
      const cart = await get("/cart", { headers: { cookie: cookies(added) } });
      must("the cart does not show what was added", cart.status === 200 && cart.body.includes("Ceramic Mug"));
      for (const path of ["/playground", "/proof", "/connect-to-dinkuskit", "/api/proof/stock"]) {
        const { status } = await get(path);
        must(`${path} answered ${status}: a store has no such page`, status === 404 || status === 403);
      }
    } catch (error) {
      throw new Error(`the storefront failed: ${error.message}\n${log.trim().split("\n").slice(-40).join("\n")}`);
    } finally {
      if (!ended) process.kill(-server.pid, "SIGTERM");
      await Promise.race([closed, sleep(10_000).then(() => { if (!ended) process.kill(-server.pid, "SIGKILL"); })]);
    }
    console.log(`ok   home, product and cart pages (${this.times["scaffold to usable storefront"]}s from the archive to a filled shop)`);
  }
}

function unpack(files, store) {
  for (const { path, data, executable } of files) {
    mkdirSync(dirname(join(store, path)), { recursive: true });
    writeFileSync(join(store, path), data, { flag: "wx", mode: executable ? 0o755 : 0o644 });
  }
}

/** Packs this commit's host the way it will be published. */
function packHost(folder) {
  const { status, stdout, stderr } = spawnSync("pnpm", ["pack", "--pack-destination", folder], { cwd: join(root, "packages/host"), encoding: "utf8" });
  const name = readdirSync(folder).find((file) => file.endsWith(".tgz"));
  if (status !== 0 || !name) throw new Error(`packing ${HOST} failed:\n${stdout}${stderr}`);
  return join(folder, name);
}

function report(manifest, files, budget) {
  const signed = (value) => `${value > 0 ? "+" : ""}${value}`;
  return [
    ...["fileCount", "unpackedBytes"].map((key) => `${key}: ${manifest[key]} (budget ${budget[key]}; was ${BEFORE_THE_SPLIT[key]}, ${signed(manifest[key] - BEFORE_THE_SPLIT[key])})`),
    `largest ${LARGEST} files:`,
    ...files.toSorted((a, b) => b.data.length - a.data.length || (a.path < b.path ? -1 : 1)).slice(0, LARGEST).map(({ path, data }) => `  ${String(data.length).padStart(8)}  ${path}`),
  ].join("\n");
}

async function main() {
  let options;
  try {
    ({ values: options } = parseArgs({ options: { "release-gate": { type: "boolean" }, keep: { type: "boolean" } } }));
  } catch (error) {
    console.error(`${error.message}\nusage: node scripts/scaffold-proof.mjs [--release-gate] [--keep]`);
    return 2;
  }
  const release = options["release-gate"] === true;
  const started = performance.now();
  console.log(`scaffold proof: ${release ? "release gate" : "candidate"}`);

  // 1. The archive, on its own. buildStarterArtifact has already refused files, links or ties that aren't the merchant's.
  const { archive, manifest } = buildStarterArtifact(root);
  const files = readTar(gunzipSync(archive));
  const summary = report(manifest, files, currentBudget());
  console.log(`${JSON.stringify(manifest, null, 2)}\n${summary}`);
  const over = overBudget(manifest);
  if (over.length > 0) throw new Error(over.join("\n"));
  const read = (path) => String(files.find((file) => file.path === path).data);
  const pkg = JSON.parse(read("package.json"));
  const { gaps, awaitsHost } = lockfileGaps(pkg, read("pnpm-lock.yaml"));
  if (gaps.length > 0 && (release || !awaitsHost)) {
    throw new Error([
      ...gaps.map(({ name, why }) => `pnpm-lock.yaml: ${name} is ${why}`),
      awaitsHost ? `Publish ${HOST}, then run \`pnpm starter:lock\` and commit starter/pnpm-lock.yaml.` : "Run `pnpm starter:lock` and commit starter/pnpm-lock.yaml.",
    ].join("\n"));
  }
  console.log(`ok   archive, manifest, budget and lockfile${awaitsHost ? ` (${HOST} is not on npm yet, so not locked)` : ""}`);

  // 2. A merchant's computer.
  const folder = outsideFolder();
  const store = join(folder, "store");
  try {
    const hostArchive = release ? null : packHost(folder);
    const { env, gitLog } = merchantsShell(folder);
    const proof = new Proof({ env, store });

    const scaffolded = performance.now();
    unpack(files, store);
    if (hostArchive) appendFileSync(join(store, "pnpm-workspace.yaml"), `overrides:\n  '${HOST}': ${JSON.stringify(`file:${hostArchive}`)}\n`);
    const version = spawnSync("pnpm", ["--version"], { cwd: store, env, encoding: "utf8" }).stdout?.trim();
    if (version !== manifest.expectedPnpm) throw new Error(`the store runs pnpm ${version}, not ${manifest.expectedPnpm}`);
    proof.run("install", ["install", release ? "--frozen-lockfile" : "--no-frozen-lockfile"]);
    if (hostArchive) {
      const before = readLockfile(read("pnpm-lock.yaml")).packages;
      const after = readLockfile(readFileSync(join(store, "pnpm-lock.yaml"), "utf8")).packages;
      const changed = [...before.symmetricDifference(after)].filter((name) => !name.startsWith(`${HOST}@`));
      if (changed.length > 0) throw new Error(`the override changed more than ${HOST}, so this isn't what the lockfile gives a merchant: ${changed.join(", ")}`);
    }
    const installed = JSON.parse(readFileSync(join(store, "node_modules", HOST, "package.json"), "utf8"));
    if (`^${installed.version}` !== pkg.dependencies[HOST] && installed.version !== pkg.dependencies[HOST]) throw new Error(`${HOST} ${installed.version} is installed; package.json asks for ${pkg.dependencies[HOST]}`);
    await proof.shop(scaffolded);
    proof.run("typecheck", ["typecheck"]);
    proof.run("build", ["build"]);
    proof.run("test", ["test"]);

    // 3. The deploy command, up to where it would change something. Wrangler's answers are the deploy tests' own.
    const account = join(folder, "account.json");
    writeFileSync(account, JSON.stringify({ loggedIn: true, accounts: [{ id: "0123456789abcdef0123456789abcdef", name: "Scaffold proof" }], token: "not-a-token", d1: [], kv: [], r2: [], workers: {}, calls: [] }));
    proof.run("encryption key", ["exec", "emdash", "secrets", "generate", "--write", ".env"]);
    const config = readFileSync(join(store, "wrangler.jsonc"), "utf8");
    proof.run("pnpm run deploy --dry-run", ["run", "deploy", "--dry-run"], {
      env: { FAKE_ACCOUNT: account, NODE_OPTIONS: `--import=${pathToFileURL(join(root, "scripts/lib/cloudflare-stand-in.mjs")).href}` },
      expect: (output) => /Dry run: nothing was created, built or deployed\./u.test(output),
    });
    const changes = JSON.parse(readFileSync(account, "utf8")).calls.map(({ argv }) => argv.join(" ")).filter((call) => /^(?:deploy|secret put|secret bulk)\b|\bcreate\b/u.test(call));
    if (changes.length > 0 || readFileSync(join(store, "wrangler.jsonc"), "utf8") !== config) throw new Error(`the dry run changed something: ${changes.join("; ")}`);

    // 4. The Worker it would upload, bundled by the real Wrangler.
    proof.run("Worker build", ["run", "build:registry"], { env: {
      CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", DINKUS_WORKER_NAME: "scaffold-proof", DINKUS_D1_DATABASE_NAME: "scaffold-proof",
      DINKUS_D1_DATABASE_ID: "00000000-0000-4000-8000-000000000000", DINKUS_R2_BUCKET_NAME: "scaffold-proof", DINKUS_SESSION_KV_ID: "0123456789abcdef0123456789abcdef",
      DINKUS_RATE_LIMIT_NAMESPACE_ID: "12345", EMDASH_SITE_URL: "https://store.example.test",
    } });
    proof.run("wrangler deploy --dry-run", ["exec", "wrangler", "deploy", "--dry-run", "--config", "dist/server/wrangler.json"], { expect: (output) => /--dry-run: exiting now/u.test(output) });

    const asked = readFileSync(gitLog, "utf8").trim();
    if (asked) throw new Error(`the store asked for git:\n${asked}`);
    console.log("ok   nothing asked for git");
    proof.times["whole proof"] = seconds(started);
    const times = Object.entries(proof.times).map(([name, time]) => `${name}: ${time}s`).join("\n");
    console.log(`times:\n${times.replace(/^/gmu, "  ")}\nscaffold proof: PASS (${release ? "release gate" : "candidate"})`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Scaffold proof\n\n\`\`\`\n${summary}\n\n${times}\n\`\`\`\n`);
    return 0;
  } finally {
    if (options.keep) console.log(`kept: ${folder}`);
    else rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`scaffold proof: FAIL\n${error.message}`);
    process.exitCode = 1;
  }
}
