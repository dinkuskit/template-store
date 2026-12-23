// The store's Cloudflare account as `pnpm run deploy` sees it: one Wrangler child per question, answers read strictly.
// An answer this cannot read stops the deploy; it is never taken for "nothing there".
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { experimental_patchConfig, experimental_readRawConfig } from "wrangler";
import { DeployStop, KEY_NAME, withCleanup } from "./deploy-key.mjs";

export const STORE_CONFIG = "wrangler.jsonc";
/** The version whose wording and output this reads (package.json pins it exactly). */
export const WRANGLER_VERSION = "4.145.0";
const API = "https://api.cloudflare.com/client/v4";
const D1_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KV_ID = /^[0-9a-f]{32}$/i;

/** The project's own pinned Wrangler, as a command. */
export function pinnedWrangler(root) {
  const path = createRequire(join(root, "package.json")).resolve("wrangler/package.json");
  const { version } = JSON.parse(readFileSync(path, "utf8"));
  if (version !== WRANGLER_VERSION) {
    throw new DeployStop(`This command reads Wrangler ${WRANGLER_VERSION}, but ${version} is installed. Run \`pnpm install --frozen-lockfile\`.`);
  }
  return [process.execPath, join(dirname(path), "bin/wrangler.js")];
}

export function readStoreConfig(root) {
  const config = join(root, STORE_CONFIG);
  if (!existsSync(config)) throw new DeployStop(`${STORE_CONFIG} is missing. Restore it from your store's Git history.`);
  try {
    return experimental_readRawConfig({ config }).rawConfig;
  } catch {
    throw new DeployStop(`${STORE_CONFIG} is not valid JSON. Fix it and run the command again.`);
  }
}

/** Saves values in wrangler.jsonc, keeping its comments. The file is replaced whole, so a crash never leaves half. */
export function saveStoreConfig(root, patch) {
  const next = join(root, `.${STORE_CONFIG}.${process.pid}.jsonc`);
  try {
    copyFileSync(join(root, STORE_CONFIG), next);
    experimental_patchConfig(next, patch, false);
    renameSync(next, join(root, STORE_CONFIG));
  } finally {
    rmSync(next, { force: true });
  }
}

/** Saves one binding in a list such as d1_databases, over the entry with the same binding name if there is one. */
export function saveStoreBinding(root, key, entry) {
  const list = readStoreConfig(root)[key] ?? [];
  const at = list.findIndex(({ binding, name }) => (binding ?? name) === (entry.binding ?? entry.name));
  const next = at === -1 ? [...list, entry] : list.map((existing, index) => (index === at ? { ...existing, ...entry } : existing));
  saveStoreConfig(root, { [key]: next });
}

/**
 * Runs commands for one deploy. `secrets` holds every value that must never be shown; it is read on each line, so a
 * value added later (the API token) is covered too.
 */
export function commandRunner({ root, env, log, secrets, spawn }) {
  const redact = (text) => [...secrets].reduce((out, secret) => out.replaceAll(secret, "[hidden]"), text);
  // Wrangler's own switches can point a deploy at another Worker, so none are inherited.
  const inherited = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("WRANGLER_")
    // The key reaches Wrangler only through the secrets file, and named environments are not used.
    && ![KEY_NAME, "CLOUDFLARE_ENV"].includes(name)));
  const childEnv = { ...inherited, NO_COLOR: "1", FORCE_COLOR: "0", WRANGLER_SEND_METRICS: "false",
    // Wrangler's log file and debug output could hold the API token or the uploaded key.
    WRANGLER_WRITE_LOGS: "false", WRANGLER_LOG: "log", WRANGLER_LOG_SANITIZE: "true" };

  async function run(command, { extraEnv = {}, show = false } = {}) {
    // In its own process group a Ctrl-C reaches only this command, which then ends the whole group: a build step left
    // running could write the key again after it was cleaned up.
    const grouped = process.platform !== "win32";
    const child = spawn(command[0], command.slice(1), {
      cwd: root, env: { ...childEnv, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"], detached: grouped,
    });
    let running = child.pid !== undefined;
    const end = () => {
      if (!running) return;
      if (grouped) process.kill(-child.pid, "SIGKILL");
      else child.kill();
    };
    return withCleanup(end, () => new Promise((done, fail) => {
      const output = { stdout: "", stderr: "" };
      for (const stream of ["stdout", "stderr"]) {
        child[stream].setEncoding("utf8").on("data", (chunk) => { output[stream] += chunk; });
        if (show) createInterface({ input: child[stream] }).on("line", (line) => log(redact(line)));
      }
      child.on("error", () => fail(new DeployStop(`Could not start ${command[0]}.`)));
      child.on("close", (status) => { running = false; done({ status: status ?? 1, ...output }); });
    }));
  }
  return { run, redact };
}

function readJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** The questions and changes a deploy needs, on the picked account. */
export function cloudflareAccount({ root, wrangler, runner, fetch, secrets }) {
  // Wrangler also loads .env on its own, but never over a variable that has a value.
  let accountEnv = { CLOUDFLARE_API_BASE_URL: API };
  const config = ["--config", join(root, STORE_CONFIG)];
  // "--env=" is the store itself, never a named environment with an account and database of its own.
  const call = (args, options = {}) => runner.run([...wrangler, ...args, "--env="], { ...options, extraEnv: { ...accountEnv, ...options.extraEnv } });

  function failed(doing, result) {
    const said = stripVTControlCharacters(runner.redact(`${result.stderr}\n${result.stdout}`)).trim();
    return new DeployStop(`Could not ${doing}.${said ? `\nWrangler said:\n${said}` : ""}`);
  }
  async function json(doing, args, valid) {
    const result = await call(args);
    const value = result.status === 0 ? readJson(result.stdout) : undefined;
    if (value === undefined || !valid(value)) throw failed(doing, result);
    return value;
  }
  const named = (key) => (value) => Array.isArray(value) && value.every((entry) => typeof entry?.[key] === "string");

  let login;
  /** One read from Cloudflare's API, for what Wrangler has no command for. `noneCode` is its "there is none" error. */
  async function api(doing, path, noneCode) {
    if (!login) {
      // This answer holds the credential, so no part of it is ever shown, even on failure.
      login = readJson((await call(["auth", "token", "--json", ...config])).stdout);
      if (!login?.token && !(login?.key && login.email)) throw new DeployStop("Could not read your Cloudflare login from Wrangler. Run `pnpm exec wrangler login` and try again.");
      secrets.add(login.token ?? login.key);
    }
    const headers = login.token ? { Authorization: `Bearer ${login.token}` } : { "X-Auth-Key": login.key, "X-Auth-Email": login.email };
    let answer;
    try {
      answer = await (await fetch(`${API}/accounts/${accountEnv.CLOUDFLARE_ACCOUNT_ID}/${path}`, { headers })).json();
    } catch {
      throw new DeployStop(`Could not ${doing}. Check your connection and run the command again.`);
    }
    if (answer?.success === true && answer.result) return answer.result;
    if (answer?.success === false && answer.errors?.some?.(({ code }) => code === noneCode)) return null;
    const said = answer?.errors?.map?.(({ code, message }) => `${message} [code: ${code}]`).join("; ");
    throw new DeployStop(`Could not ${doing}.${said ? ` Cloudflare said: ${runner.redact(said)}` : ""}`);
  }

  const lists = {
    d1: async () => (await json("list D1 databases", ["d1", "list", "--json", ...config], named("name")))
      .map(({ name, uuid }) => ({ name, id: uuid })),
    kv: async () => (await json("list KV namespaces", ["kv", "namespace", "list", ...config], named("title")))
      .map(({ title, id }) => ({ name: title, id })),
    // `r2 bucket list` has no JSON output and shows only the first page, so `taken` also asks for the exact name.
    r2: async () => {
      const result = await call(["r2", "bucket", "list", ...config]);
      const text = stripVTControlCharacters(result.stdout);
      if (result.status !== 0 || !text.includes("Listing buckets...")) throw failed("list R2 buckets", result);
      return [...text.matchAll(/^name:\s+(\S+)\s*$/gm)].map(([, name]) => ({ name, id: name }));
    },
  };
  const creates = {
    d1: { args: ["d1", "create"], what: "D1 database", id: (out) => out.match(/"database_id":\s*"([^"]+)"/)?.[1], valid: D1_ID },
    kv: { args: ["kv", "namespace", "create"], what: "KV namespace", id: (out) => out.match(/"id":\s*"([^"]+)"/)?.[1], valid: KV_ID },
    r2: { args: ["r2", "bucket", "create"], what: "R2 bucket", id: (out, name) => (out.includes(`Created bucket '${name}'`) ? name : undefined), valid: /./ },
  };

  return {
    useAccount(id) { accountEnv = { ...accountEnv, CLOUDFLARE_ACCOUNT_ID: id }; },

    /** Who is logged in, or null when nobody is. */
    async whoami() {
      const result = await call(["whoami", "--json", ...config]);
      const user = readJson(result.stdout);
      if (user?.loggedIn === false) return null;
      if (result.status !== 0 || user?.loggedIn !== true || !Array.isArray(user.accounts)) throw failed("check your Cloudflare login", result);
      return user;
    },

    /** Creates one resource and returns its ID. A name that is taken is an error, never adopted. */
    async create(kind, name) {
      const { args, what, id, valid } = creates[kind];
      const result = await call([...args, name, ...config]);
      if (result.status !== 0) throw failed(`create the ${what} ${name}`, result);
      const created = id(stripVTControlCharacters(result.stdout), name)
        ?? (await lists[kind]()).find((entry) => entry.name === name)?.id;
      if (!created || !valid.test(created)) {
        throw new DeployStop(`Cloudflare created the ${what} ${name}, but its ID could not be read. Look it up in the Cloudflare dashboard and add it to ${STORE_CONFIG}.`);
      }
      return created;
    },

    secretList: (worker) => call(["secret", "list", "--name", worker, "--format", "json", ...config]),
    failed,

    /** Rows of one read-only query on the store's live database, named by its binding so the saved ID is what is read. */
    async query(sql) {
      const answer = await json("read the store's database", ["d1", "execute", "DB", "--remote", "--json", "--command", sql, ...config],
        (value) => Array.isArray(value) && value.length === 1 && value[0]?.success === true && Array.isArray(value[0].results));
      return answer[0].results;
    },

    /** The resource that already has this name, if there is one. */
    async taken(kind, name) {
      const listed = (await lists[kind]()).find((entry) => entry.name === name);
      if (listed || kind !== "r2") return listed;
      // 10006: no such bucket.
      return (await api(`look for the R2 bucket ${name}`, `r2/buckets/${name}`, 10006)) && { name, id: name };
    },

    /** The bindings the Worker runs with now, or null when it does not exist. */
    async workerBindings(worker) {
      const settings = await api(`read the Worker ${worker}`, `workers/scripts/${worker}/settings`, 10007);
      if (settings && !Array.isArray(settings.bindings)) throw new DeployStop(`Could not read what the Worker ${worker} is connected to, so nothing was deployed.`);
      return settings?.bindings ?? null;
    },

    /** The account's workers.dev subdomain, or null when it has none yet. */
    async subdomain() {
      const answer = await api("read your workers.dev subdomain", "workers/subdomain", 10007);
      if (answer && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(answer.subdomain ?? "")) throw new DeployStop("Cloudflare did not return your workers.dev subdomain.");
      return answer?.subdomain ?? null;
    },

    deploy: (worker, secretsFile) => call(["deploy", "--config", resolve(root, "dist/server/wrangler.json"),
      // Without this Wrangler would replace a missing bucket with a new, empty one.
      "--no-experimental-provision", ...(secretsFile ? ["--secrets-file", secretsFile] : [])],
      // Set to the checked name, so nothing else can redirect the upload.
      { show: true, extraEnv: { WRANGLER_CI_OVERRIDE_NAME: worker } }),
  };
}

/**
 * Whether Cloudflare refused the Workers Free plan. Worker Loader answers "In order to use Dynamic Workers, you must
 * switch to a paid plan ... [code: 10195]" (cloudflare/workers-sdk#13264); too large a Worker is told to upgrade to one.
 */
export function needsWorkersPaid(output) {
  return /\[code: 10195\]|paid plan/i.test(output);
}
