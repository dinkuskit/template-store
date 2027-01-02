// `pnpm run deploy`: this store, live on the owner's own Cloudflare account. Safe to run again: it reuses what
// wrangler.jsonc records, creates only what is missing, and never replaces the store's encryption key.
import { spawn as spawnChild } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import ts from "typescript";
import { registryBuildEnv, starterBuildConfig, upgradeInventoryConfig } from "./build-registry.mjs";
import { registryConfigPath } from "./registry-access.mjs";
import { decideKeyAction, DeployStop, holdSignals, KEY_NAME, localSecrets, readLocalKey, SETUP_TOKEN_NAME, withCleanup, withSecretsFile, workerKeyState } from "./lib/deploy-key.mjs";
import { cloudflareAccount, commandRunner, needsWorkersPaid, pinnedWrangler, readStoreConfig, saveStoreBinding, saveStoreConfig, STORE_CONFIG } from "./lib/deploy-wrangler.mjs";

export const HELP = `Usage: pnpm run deploy [options]

Puts this store live on your own Cloudflare account. Use "pnpm run deploy":
plain "pnpm deploy" is a different command built into pnpm.

Before you start:
  - You need the Cloudflare Workers Paid plan. The store runs its plugins in
    Worker Loader and is larger than the Free plan allows.
  - A workers.dev address cannot send order email. Add your own domain to
    Cloudflare Email Sending, or set up SMTP in Settings > Email.

Options:
  --name <worker-name>  Name of the store's Worker (first deploy only)
  --account-id <id>     Cloudflare account to use, if you have several
  --dry-run             Show what would happen; create, build and deploy nothing
  --yes, -y             Create the listed resources without asking. It never
                        overrides a stop, reuses an unrecorded resource or
                        replaces a key
  --help, -h            Show this help

The first run creates a D1 database, an R2 bucket and a KV namespace and saves
their IDs in ${STORE_CONFIG}. Commit that file: later runs reuse them.`;

/** Names for the owner; any plugin that is both built in and installed stops the deploy. */
const PLUGINS = {
  r_gshdrqaldna3r7sn: "DinkusKit Commerce",
  r_3brsc2on3bu673rn: "DinkusKit Payments",
  r_u4r5iuhb2q7onxac: "DinkusKit Email",
  r_ehdlg5cxkb3ffqvr: "DinkusKit Ship",
  r_mzfpqg3qrtx5yhul: "DinkusKit Tax",
  r_7cua2iofljiwi4na: "DinkusKit Coupons",
  r_t7rmn7qidmbmuyge: "DinkusKit Reviews",
  r_fjzjvld3ssb4j63o: "DinkusKit Commerce (beta)",
  r_sffx6l4z6mpqliki: "DinkusKit Payments (beta)",
  r_nhb4yqdnowdmkxyu: "DinkusKit Ship (beta)",
};
/** What a store keeps on Cloudflare: where wrangler.jsonc records it, and the name a new one gets. */
const RESOURCES = [
  { kind: "d1", what: "D1 database", key: "d1_databases", binding: "DB", idField: "database_id", nameField: "database_name", suffix: "db", unmade: "00000000-0000-0000-0000-000000000000" },
  { kind: "r2", what: "R2 bucket", key: "r2_buckets", binding: "MEDIA", idField: "bucket_name", nameField: "bucket_name", suffix: "media", unmade: "unmade" },
  { kind: "kv", what: "KV namespace", key: "kv_namespaces", binding: "SESSION", idField: "id", suffix: "session", unmade: "0".repeat(32) },
];
const [DATABASE] = RESOURCES;
const entryOf = (config, { key, binding }) => config[key]?.find((entry) => entry.binding === binding);
const recordedId = (config, resource) => entryOf(config, resource)?.[resource.idField];
const isAccountId = (value) => /^[0-9a-f]{32}$/i.test(value);
/** Room for "-session" within Cloudflare's 63 characters. */
const isWorkerName = (value) => /^[a-z0-9](?:[a-z0-9-]{0,53}[a-z0-9])?$/.test(value);

function options(argv) {
  // pnpm hands on the "--" of `pnpm run deploy -- --dry-run`.
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      help: { type: "boolean", short: "h" }, "dry-run": { type: "boolean" }, yes: { type: "boolean", short: "y" },
      name: { type: "string" }, "account-id": { type: "string" },
    } }));
  } catch (error) {
    throw new DeployStop(`${error.message}\nRun \`pnpm run deploy --help\`.`, 2);
  }
  if (values.name !== undefined && !isWorkerName(values.name)) {
    throw new DeployStop("--name takes lowercase letters, numbers and dashes, up to 55 characters.", 2);
  }
  if (values["account-id"] !== undefined && !isAccountId(values["account-id"])) {
    throw new DeployStop("--account-id takes the 32-character account ID from the Cloudflare dashboard.", 2);
  }
  return values;
}

function pickAccount({ user, config, env, wanted, recorded }) {
  const saved = config.account_id;
  if (recorded && !saved) throw new DeployStop(`${STORE_CONFIG} records this store's resources but not their account_id. Add it, so they are never looked for in the wrong account.`);
  if (saved && wanted && wanted !== saved) throw new DeployStop(`${STORE_CONFIG} puts this store in account ${saved}, and --account-id cannot move it.${recorded ? "" : " Nothing was created there yet: delete account_id from the file to pick another."}`);
  const pinned = wanted ?? saved ?? env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (pinned) {
    if (!isAccountId(pinned)) throw new DeployStop("The Cloudflare account ID must be 32 hexadecimal characters.");
    // A token without permission to list accounts sees none; Cloudflare then checks the ID itself.
    if (user.accounts.length > 0 && !user.accounts.some(({ id }) => id === pinned)) {
      throw new DeployStop(`Your Cloudflare login cannot use account ${pinned}. Log in as someone who can: pnpm exec wrangler login`);
    }
    return pinned;
  }
  if (user.accounts.length === 1) return user.accounts[0].id;
  if (user.accounts.length === 0) throw new DeployStop("Your Cloudflare login lists no accounts. Name one with --account-id <id>.");
  throw new DeployStop(["You have several Cloudflare accounts. Pick one and run the command again:",
    ...user.accounts.map(({ id, name }) => `  pnpm run deploy --account-id ${id}   # ${name}`)].join("\n"));
}

function pickName({ root, config, wanted, recorded }) {
  if (recorded && wanted && wanted !== config.name) {
    throw new DeployStop(`This store's Worker is ${config.name} (${STORE_CONFIG}). A second Worker on the same database would break both, so --name cannot change it.`);
  }
  if (recorded && !config.name) throw new DeployStop(`${STORE_CONFIG} records this store's resources but not its name. Add the Worker's name, so a second one is not made on the same database.`);
  const name = wanted ?? config.name
    ?? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name?.replace(/^@[^/]*\//, "").toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-").slice(0, 55).replace(/^-+|-+$/g, "");
  if (!name || !isWorkerName(name)) throw new DeployStop("The store needs a name of lowercase letters, numbers and dashes, up to 55 characters. Pass --name <worker-name>.");
  return name;
}

/** A rate-limit namespace is any number unique in the account; the store's name always gives the same one. */
export function rateLimitNamespace(name) {
  return String((createHash("sha256").update(name).digest().readUInt32BE(0) % 4294967295) + 1);
}

/** The key ids on every encrypted setting. A database EmDash has not filled yet has none. */
async function storedKeyIds(cloudflare) {
  if (!(await hasTable(cloudflare, "options"))) return [];
  // A broken row that might be one counts too, with no key id, and stops the deploy.
  const rows = await cloudflare.query(`SELECT DISTINCT CASE WHEN json_valid(value) THEN json_extract(value, '$.kid') END AS kid FROM options
    WHERE CASE WHEN json_valid(value) THEN json_extract(value, '$."$emdash"') = 'plugin-setting' ELSE value LIKE '%plugin-setting%' END`);
  return rows.map(({ kid }) => kid);
}

async function anyRows(cloudflare, from) {
  const [row] = await cloudflare.query(`SELECT count(*) AS found FROM ${from}`);
  if (!Number.isInteger(row?.found)) throw new DeployStop("Could not read the store's database, so nothing was deployed.");
  return row.found > 0;
}

const hasTable = (cloudflare, table) => anyRows(cloudflare, `sqlite_master WHERE type IN ('table', 'view') AND lower(name) = '${table}'`);

/** Whether the first person to finish EmDash's setup would still get the admin account. */
async function adminUnclaimed(cloudflare, vars) {
  // The same two switches as src/features/security/bootstrap-gate.ts.
  if (vars.DINKUS_EMDASH_ADMIN_ENABLED !== "1" || vars.DINKUS_REGISTRY_ACCESS_ENABLED === "1") return false;
  return !(await hasTable(cloudflare, "users") && await anyRows(cloudflare, "users"));
}

/**
 * Whether the Worker has the key, once it is certain the Worker is this store's: it must already run on the recorded
 * database. A copied or stale wrangler.jsonc, or a new Worker someone gave the same name, would not.
 */
async function readWorkerKey(cloudflare, name, databaseId) {
  const result = await cloudflare.secretList(name);
  const state = workerKeyState(result, name);
  if (state === "unclear") throw cloudflare.failed(`tell whether the Worker ${name} already has ${KEY_NAME}, so nothing was deployed`, result);
  if (state === "no-worker" || !databaseId) return state;
  const bindings = await cloudflare.workerBindings(name);
  const database = bindings?.find((binding) => binding.type === "d1" && binding.name === "DB");
  if (!database || (database.id ?? database.database_id) !== databaseId) {
    throw new DeployStop(`Nothing was deployed: the Worker ${name} does not run on the database ${STORE_CONFIG} records, so it may be another store. Restore this store's saved ${STORE_CONFIG}. If the Worker is an empty draft you made, delete it in the Cloudflare dashboard and run the command again.`);
  }
  if (state === "absent" && bindings.some((binding) => binding.name === KEY_NAME)) {
    throw new DeployStop(`Cloudflare gave two answers about whether the Worker has ${KEY_NAME}, so nothing was deployed. Run the command again in a minute.`);
  }
  return state;
}

async function keyAction({ localKey, cloudflare, workerKey, hasDatabase }) {
  const storedKids = workerKey === "present" || !hasDatabase ? [] : await storedKeyIds(cloudflare);
  return decideKeyAction({ workerKey, storedKids, localKey });
}

/** The plugins the build runs from the store's own config, read from the built Worker itself. */
export function mountedPluginIds(serverDir) {
  const ids = new Set();
  let found = false;
  for (const file of readdirSync(serverDir, { recursive: true }).filter((path) => /\.m?js$/.test(path))) {
    const text = readFileSync(join(serverDir, file), "utf8");
    if (!text.includes("sandboxedPlugins")) continue;
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /^sandboxedPlugins(?:\$\d+)?$/.test(node.name.text)
        && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
        found = true;
        for (const plugin of node.initializer.elements) {
          const id = ts.isObjectLiteralExpression(plugin) && plugin.properties.find((property) => property.name?.getText(source).replace(/["']/g, "") === "id")?.initializer;
          if (!id || !ts.isStringLiteralLike(id)) throw new DeployStop("Could not read which plugins this build runs, so nothing was deployed.");
          ids.add(id.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    visit(source);
  }
  if (!found) throw new DeployStop("Could not find which plugins this build runs, so nothing was deployed.");
  return ids;
}

/**
 * EmDash runs both copies of a plugin that is installed from the Registry and also built into the store, which for
 * Commerce or Payments can mean every payment step twice.
 */
async function refuseDoublePlugins(cloudflare, serverDir) {
  const builtIn = mountedPluginIds(serverDir);
  if (!(await hasTable(cloudflare, "_plugin_state"))) return;
  const installed = await cloudflare.query("SELECT plugin_id FROM _plugin_state WHERE source IN ('registry', 'marketplace')");
  if (!installed.every(({ plugin_id }) => typeof plugin_id === "string")) throw new DeployStop("Could not read which plugins are installed, so nothing was deployed.");
  const rows = installed.filter(({ plugin_id }) => builtIn.has(plugin_id));
  if (rows.length === 0) return;
  throw new DeployStop([
    "Nothing was deployed: this version of the store has these plugins built in, and they are also installed from the Registry.",
    ...rows.map(({ plugin_id }) => `  - ${PLUGINS[plugin_id] ?? plugin_id} (${plugin_id})`),
    "Both copies would run at once. In your store's admin, open Plugins and uninstall each one,",
    "KEEPING ITS DATA: leave \"Also delete plugin storage data\" unticked. Then run the command again.",
  ].join("\n"));
}

const filesIn = (directory) => (existsSync(directory)
  ? readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name))
  : []);
const devVars = (dist) => filesIn(dist).filter((path) => basename(path).startsWith(".dev.vars"));

/** The build copies the local key into dist/server/.dev.vars in plain text. */
export function removeDevVars(dist) {
  for (const path of devVars(dist)) rmSync(path, { force: true });
  if (devVars(dist).length > 0) throw new DeployStop("Could not delete .dev.vars from dist. It holds your encryption key: delete it by hand. Nothing was deployed.");
}

async function build({ root, secrets, runner, buildStep, buildConfig, log }) {
  const dist = join(root, "dist");
  const configPath = join(root, registryConfigPath);
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(buildConfig, null, 2)}\n`);
  log("Building the store. This takes a minute or two.");
  let leaked = false;
  // Also after a failed or interrupted build: no secret stays behind in dist.
  await withCleanup(() => {
    removeDevVars(dist);
    if (filesIn(dist).some((path) => { const bytes = readFileSync(path); return [...secrets].some((secret) => bytes.includes(secret)); })) {
      leaked = true;
      rmSync(dist, { recursive: true, force: true });
    }
  }, async () => {
    const { status } = await runner.run(buildStep, { extraEnv: { ...registryBuildEnv({}, buildConfig, { starter: true }), CLOUDFLARE_ENV: "" }, show: true });
    if (status !== 0) throw new DeployStop("The build failed; see the lines above. Nothing was deployed.");
  });
  if (leaked) {
    throw new DeployStop(`The build output contained ${KEY_NAME} or a Cloudflare login, so it was deleted and nothing was deployed. Keep both out of the store's code.`);
  }
  assertBuiltConfig(join(dist, "server/wrangler.json"), buildConfig);
  return join(dist, "server");
}

/** The adapter writes the config that is deployed; it must still name this store and still require its key. */
function assertBuiltConfig(path, wanted) {
  let built;
  try { built = JSON.parse(readFileSync(path, "utf8")); } catch { throw new DeployStop("The build wrote no readable dist/server/wrangler.json. Nothing was deployed."); }
  const same = built.name === wanted.name && built.account_id === wanted.account_id
    && RESOURCES.every((resource) => recordedId(built, resource) === recordedId(wanted, resource))
    && built.secrets?.required?.includes(KEY_NAME) && !Object.hasOwn(built.vars ?? {}, KEY_NAME)
    && built.vars?.EMDASH_SITE_URL === wanted.vars.EMDASH_SITE_URL;
  if (!same) throw new DeployStop(`The built config does not match ${STORE_CONFIG}. Nothing was deployed.`);
}

async function askInTerminal(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(?:es)?$/i.test((await prompt.question(question)).trim()); } finally { prompt.close(); }
}

/** Shows a secret to the person at the terminal, or is null when there is none: a CI log or a file would keep it. */
const ownTerminal = (env) => (process.stdin.isTTY && process.stdout.isTTY && !env.CI ? (line) => { process.stdout.write(`${line}\n`); } : null);

/** One deploy. Throws DeployStop when it stops on purpose; the options after `argv` are for tests. */
export async function runDeploy({
  argv, root, env = process.env, log = console.log, ask = askInTerminal, showSecret = ownTerminal(env), fetch = globalThis.fetch, spawn = spawnChild,
  wrangler = pinnedWrangler(root),
  buildStep = ["pnpm", "exec", "astro", "build"],
}) {
  const flags = options(argv);
  if (flags.help) return log(HELP);
  // Read once: the key that is checked is the key that is uploaded.
  const localKey = readLocalKey(root);
  const secrets = new Set(localSecrets(root, env));
  const runner = commandRunner({ root, env, log, secrets, spawn });
  const cloudflare = cloudflareAccount({ root, wrangler, runner, fetch, secrets });

  log("Your store needs the Cloudflare Workers Paid plan.");
  log("A workers.dev address cannot send order email: that needs your own domain or SMTP.");

  // 1. Who and where.
  const config = readStoreConfig(root);
  for (const { key } of [...RESOURCES, { key: "ratelimits" }]) {
    if (config[key] !== undefined && !(Array.isArray(config[key]) && config[key].every((entry) => entry && typeof entry === "object"))) {
      throw new DeployStop(`"${key}" in ${STORE_CONFIG} must be a list of bindings.`);
    }
  }
  const user = await cloudflare.whoami();
  if (!user) throw new DeployStop("You are not logged in to Cloudflare. Run `pnpm exec wrangler login`, then run this command again.");
  const recorded = RESOURCES.some((resource) => recordedId(config, resource));
  const accountId = pickAccount({ user, config, env, wanted: flags["account-id"], recorded });
  const name = pickName({ root, config, wanted: flags.name, recorded });
  cloudflare.useAccount(accountId);

  // 2. Everything that can stop the deploy is read before anything is created.
  const missing = RESOURCES.filter((resource) => !recordedId(config, resource)).map((resource) => ({ ...resource, name: `${name}-${resource.suffix}` }));
  const conflicts = [];
  for (const resource of missing) {
    const taken = await cloudflare.taken(resource.kind, resource.name);
    if (taken) conflicts.push({ ...resource, id: taken.id });
  }
  if (conflicts.length > 0) {
    throw new DeployStop([
      `Nothing was changed: your Cloudflare account already has these, and ${STORE_CONFIG} does not record them.`,
      ...conflicts.map(({ what, name: taken, id }) => `  - ${what} ${taken}${id && id !== taken ? ` (ID ${id})` : ""}`),
      "They may hold another store's data, so this command will not use them on its own.",
      ...(recorded ? [] : ["If they are not this store's, pick another name: pnpm run deploy --name <worker-name>."]),
      `If they are, restore this store's saved ${STORE_CONFIG}, or add:`,
      ...conflicts.map((resource) => `  "${resource.key}": [${JSON.stringify(bindingEntry(resource, resource.id))}]`),
      `  "account_id": "${accountId}", "name": "${name}"`,
    ].join("\n"));
  }
  const workerKey = await readWorkerKey(cloudflare, name, recordedId(config, DATABASE));
  if (workerKey !== "no-worker" && missing.length > 0) {
    throw new DeployStop(`Nothing was changed: a Worker named ${name} already exists, and ${STORE_CONFIG} does not record all of this store's resources. ${recorded ? "Restore" : "Pick another name with --name, or restore"} this store's saved ${STORE_CONFIG}.`);
  }
  const hasDatabase = !missing.some(({ kind }) => kind === "d1");
  const planned = await keyAction({ localKey, cloudflare, workerKey, hasDatabase });
  let siteUrl = config.vars?.EMDASH_SITE_URL;
  if (!siteUrl) {
    // Wrangler turns workers.dev off by itself for a store with routes.
    if (!(config.workers_dev ?? !(config.routes ?? config.route))) throw new DeployStop(`This store is not on workers.dev, so add its own address to "vars" in ${STORE_CONFIG}: "EMDASH_SITE_URL": "https://shop.example.com". Nothing was changed.`);
    const subdomain = await cloudflare.subdomain();
    if (!subdomain) throw new DeployStop(`Your Cloudflare account has no workers.dev subdomain yet. Pick one at https://dash.cloudflare.com/${accountId}/workers/onboarding, then run this command again.`);
    siteUrl = `https://${name}.${subdomain}.workers.dev`;
  }

  const limiter = { name: "RATE_LIMITER", namespace_id: rateLimitNamespace(name), simple: { limit: 120, period: 60 } };
  const limited = config.ratelimits?.some((limit) => limit.name === limiter.name);
  const inventoryUpgrade = upgradeInventoryConfig(config);
  // A mistake in wrangler.jsonc shows here, before anything exists, with stand-ins for what is not made yet.
  siteUrl = checkedBuildConfig({
    ...inventoryUpgrade.config, name, account_id: accountId, vars: { ...config.vars, EMDASH_SITE_URL: siteUrl },
    ...(limited ? {} : { ratelimits: [...(config.ratelimits ?? []), limiter] }),
    ...Object.fromEntries(missing.map((resource) => [resource.key, [
      ...(config[resource.key] ?? []).filter(({ binding }) => binding !== resource.binding), bindingEntry(resource, resource.unmade)]])),
  }).vars.EMDASH_SITE_URL;

  log(`\nAccount  ${accountId}\nWorker   ${name}\nAddress  ${siteUrl}`);
  for (const resource of RESOURCES) {
    const created = missing.find(({ kind }) => kind === resource.kind);
    log(created ? `Create   ${resource.what} ${created.name}` : `Reuse    ${resource.what} ${recordedId(config, resource)}`);
  }
  log(planned === "keep" ? `Key      the Worker keeps its saved ${KEY_NAME}` : `Key      ${KEY_NAME} is uploaded from .env`);
  if (flags["dry-run"]) return log("\nDry run: nothing was created, built or deployed.");
  if (missing.length > 0 && !flags.yes) {
    const agreed = await ask("\nCreate these and deploy? [y/N] ");
    if (agreed === null) throw new DeployStop("Nothing was changed. Run this in a terminal to confirm, or pass --yes.");
    if (!agreed) throw new DeployStop("Nothing was changed.");
  }

  // 3. The account and name first, so an interrupted run resumes in the same place; then each ID as soon as it exists.
  if (config.account_id !== accountId || config.name !== name) saveStoreConfig(root, { name, account_id: accountId });
  for (const resource of missing) {
    await holdSignals(async () => {
      const id = await cloudflare.create(resource.kind, resource.name);
      saveStoreBinding(root, resource.key, bindingEntry(resource, id));
    });
    log(`Created the ${resource.what} ${resource.name}`);
  }
  if (!limited) saveStoreBinding(root, "ratelimits", limiter);
  if (inventoryUpgrade.changed) saveStoreConfig(root, inventoryUpgrade.patch);
  if (config.vars?.EMDASH_SITE_URL !== siteUrl) saveStoreConfig(root, { vars: { EMDASH_SITE_URL: siteUrl } });

  // 4. Build, then check the live store again right before the upload: minutes have passed.
  const buildConfig = checkedBuildConfig(readStoreConfig(root));
  const serverDir = await build({ root, secrets, runner, buildStep, buildConfig, log });
  await refuseDoublePlugins(cloudflare, serverDir);
  const databaseId = recordedId(buildConfig, DATABASE);
  const action = await keyAction({ localKey, cloudflare, workerKey: await readWorkerKey(cloudflare, name, databaseId), hasDatabase: true });
  const unclaimed = await adminUnclaimed(cloudflare, buildConfig.vars);
  // Made anew on each deploy until there is an admin, and kept nowhere but in the Worker and on the owner's screen.
  const setupToken = unclaimed && showSecret ? randomBytes(32).toString("hex") : null;
  if (setupToken) secrets.add(setupToken);
  // Wrangler keeps every saved secret the file does not name, so the key is in it only when it is uploaded.
  const uploads = { ...(action === "upload" ? { [KEY_NAME]: localKey } : {}), ...(setupToken ? { [SETUP_TOKEN_NAME]: setupToken } : {}) };
  const deployed = Object.keys(uploads).length > 0
    ? await withSecretsFile(uploads, (file) => cloudflare.deploy(name, file))
    : await cloudflare.deploy(name);
  if (deployed.status !== 0) {
    throw new DeployStop(needsWorkersPaid(`${deployed.stdout}\n${deployed.stderr}`)
      ? `Cloudflare refused the deploy because this account is on the Workers Free plan. Switch to Workers Paid at https://dash.cloudflare.com/${accountId}/workers/plans, then run the command again. What was created is saved and will be reused.`
      : "Wrangler could not deploy the store; its error is above. What was created is saved, so you can run the command again.");
  }
  if (!/Current Version ID: [0-9a-f-]{36}/.test(deployed.stdout)) {
    throw new DeployStop("Wrangler ended without naming a new version, so the store was probably not updated. Read its lines above.");
  }
  const backup = action === "upload"
    ? `Back up ${KEY_NAME} from .env somewhere safe. It is your recovery key: without it, saved payment and email settings cannot be read.`
    : `The Worker's ${KEY_NAME} was not changed. Keep your saved recovery key safe.`;
  if (workerKeyState(await cloudflare.secretList(name), name) !== "present") {
    throw new DeployStop(`The store was deployed to ${siteUrl}, but Cloudflare did not confirm that the Worker has ${KEY_NAME}. Run this command again before saving any payment or email settings.\n${backup}`);
  }

  log(`\nYour store is live: ${siteUrl}`);
  if (setupToken) {
    log("Create your admin account: paste this link into your browser's address bar. Nobody can make one without it.");
    showSecret(`  ${siteUrl}/_emdash/admin?setup=${setupToken}`);
    log("Keep the link to yourself. It stops working once your account exists; a new deploy before then replaces it.");
  } else if (unclaimed) {
    log("The admin has no account yet, and opens only with a one-time setup link. Run `pnpm run deploy` yourself in a terminal to get a new one.");
  } else {
    log(`Your admin: ${siteUrl}/_emdash/admin`);
  }
  log(`Commit ${STORE_CONFIG}, so the next deploy finds this store's data.`);
  log(backup);
}

function checkedBuildConfig(config) {
  try {
    return starterBuildConfig(config);
  } catch (error) {
    throw new DeployStop(`${STORE_CONFIG} cannot be deployed: ${error.message}.`);
  }
}

function bindingEntry({ binding, idField, nameField, name }, id) {
  return { binding, ...(nameField ? { [nameField]: name } : {}), [idField]: id };
}

if (import.meta.main) {
  try {
    await runDeploy({ argv: process.argv.slice(2), root: resolve(import.meta.dirname, "..") });
  } catch (error) {
    if (!(error instanceof DeployStop)) throw error;
    console.error(`\n${error.message}`);
    process.exitCode = error.exitCode;
  }
}
