// What `pnpm run deploy` may do with EMDASH_ENCRYPTION_KEY, the key every saved plugin secret (a Stripe key, an SMTP
// login) is encrypted with. Losing or replacing it makes those secrets unreadable for good, so anything unclear stops
// the deploy. Nothing here prints the key or puts it in an error.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv, stripVTControlCharacters } from "node:util";

export const KEY_NAME = "EMDASH_ENCRYPTION_KEY";
/** The secret in the owner's one-time setup link, which src/features/security/bootstrap-gate.ts checks. */
export const SETUP_TOKEN_NAME = "DINKUS_BOOTSTRAP_TOKEN";
const KEY_PREFIX = "emdash_enc_v1_";
const KEY_PATTERN = /^emdash_enc_v1_[A-Za-z0-9_-]{43}$/;
const KID_PATTERN = /^[0-9a-f]{8}$/;

/** A deploy that stopped on purpose, with a message for the store's owner. */
export class DeployStop extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "DeployStop";
    this.exitCode = exitCode;
  }
}

/**
 * The key ids of an EMDASH_ENCRYPTION_KEY value, as emdash/src/config/secrets.ts derives them: the first 8 hex
 * characters of the SHA-256 of the 32 decoded bytes. The value may list several keys separated by commas (a rotation).
 */
export function keyIds(value) {
  const entries = (value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  return [...new Set(entries.map((entry) => {
    const body = entry.slice(KEY_PREFIX.length);
    const bytes = Buffer.from(body, "base64url");
    if (!KEY_PATTERN.test(entry) || bytes.length !== 32 || bytes.toString("base64url") !== body) {
      throw new DeployStop(`${KEY_NAME} in .env is not a valid EmDash key. Restore it from your backup; nothing was uploaded.`);
    }
    return createHash("sha256").update(bytes).digest("hex").slice(0, 8);
  }))];
}

/** The store's own key from `.env`, or null when there is none. Like EmDash, only commas count as none. */
export function readLocalKey(root) {
  const path = join(root, ".env");
  const value = existsSync(path) ? parseEnv(readFileSync(path, "utf8"))[KEY_NAME]?.trim() : "";
  return value?.replace(/[\s,]/g, "") ? value : null;
}

/**
 * Values that must never be shown or built in: keys and Cloudflare logins from the environment and from every local
 * env file the build or Wrangler may load.
 */
export function localSecrets(root, env) {
  const files = readdirSync(root, { withFileTypes: true }).filter((entry) => !entry.isDirectory() && /^\.(?:env|dev\.vars)(?:\.|$)/.test(entry.name));
  return [env, ...files.map(({ name }) => parseEnv(readFileSync(join(root, name), "utf8")))]
    .flatMap((source) => [KEY_NAME, "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY"].flatMap((name) => source[name]?.split(",") ?? []))
    // Anything shorter is no key, and hiding it would garble the output.
    .map((value) => value.trim()).filter((value) => value.length > 15);
}

/**
 * Whether the Worker has the key, from `wrangler secret list --format json`: "present", "absent", "no-worker", or
 * "unclear". Wrangler has no code for a missing Worker, only this text (4.145.0, src/secret/index.ts), so a change
 * in it reads as unclear and stops the deploy.
 */
export function workerKeyState({ status, stdout, stderr }, workerName) {
  if (status === 0) {
    let secrets;
    try { secrets = JSON.parse(stdout); } catch { return "unclear"; }
    if (!Array.isArray(secrets) || !secrets.every((secret) => typeof secret?.name === "string")) return "unclear";
    return secrets.some(({ name }) => name === KEY_NAME) ? "present" : "absent";
  }
  // Wrangler draws its errors in color, with the later lines indented.
  const said = stripVTControlCharacters(`${stdout}\n${stderr}`).replace(/\s+/g, " ");
  const missing = `Worker "${workerName}" not found. If this is a new Worker, run \`wrangler deploy\` first to create it.`;
  return said.includes(missing) ? "no-worker" : "unclear";
}

/**
 * The key decision. `storedKids` are the key ids on the encrypted settings in the store's database.
 *
 *   Worker's key           encrypted settings             action
 *   present                any                            "keep": deploy without touching it, whatever .env holds
 *   absent or no Worker    none                           "upload" from .env
 *   absent or no Worker    all match a key in .env        "upload" from .env (a restore)
 *   absent or no Worker    any without a match in .env    stop: restore the recovery key
 *   anything else          any                            stop
 */
export function decideKeyAction({ workerKey, storedKids, localKey }) {
  if (workerKey === "present") return "keep";
  if (workerKey !== "absent" && workerKey !== "no-worker") {
    throw new DeployStop(`Could not tell whether the Worker already has ${KEY_NAME}, so nothing was deployed. Fix the Wrangler error above and run the command again.`);
  }
  if (!Array.isArray(storedKids) || !storedKids.every((kid) => KID_PATTERN.test(kid ?? ""))) {
    throw new DeployStop("The database has encrypted settings this command cannot match to a key, so nothing was deployed.");
  }
  const local = localKey ? keyIds(localKey) : [];
  if (storedKids.length === 0) {
    if (local.length === 0) {
      throw new DeployStop(`No ${KEY_NAME} in .env. Create one with \`pnpm exec emdash secrets generate --write .env\`, back it up, then run the command again.`);
    }
    return "upload";
  }
  if (storedKids.every((kid) => local.includes(kid))) return "upload";
  throw new DeployStop([
    "Restore your saved recovery key.",
    `This store's database has settings encrypted with a key the Worker no longer has, and ${local.length > 0 ? "the key in .env is a different one" : ".env has no key"}.`,
    `Put your saved ${KEY_NAME} back in .env and run the command again. Do not generate a new one: the saved settings would become unreadable.`,
    `Key id${storedKids.length === 1 ? "" : "s"} needed: ${storedKids.join(", ")} (check a key with \`emdash secrets fingerprint\`).`,
  ].join("\n"));
}

const cleanups = new Set();
let holds = 0;
let pendingSignal = null;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

function leave(signal) {
  for (const cleanup of [...cleanups].reverse()) {
    try { cleanup(); } catch { /* the next cleanup still has to run */ }
  }
  process.exit(128 + constants.signals[signal]);
}

function onSignal(signal) {
  // A second Ctrl-C leaves at once.
  if (holds > 0 && pendingSignal === null) pendingSignal = signal;
  else leave(signal);
}

/** Runs `work`, then `cleanup`, which must be synchronous: it also runs on Ctrl-C, SIGTERM and SIGHUP. */
export async function withCleanup(cleanup, work) {
  if (cleanups.size === 0) for (const signal of SIGNALS) process.on(signal, onSignal);
  const entry = () => cleanup();
  cleanups.add(entry);
  try {
    return await work();
  } finally {
    try {
      cleanup();
    } finally {
      cleanups.delete(entry);
      if (cleanups.size === 0) for (const signal of SIGNALS) process.off(signal, onSignal);
    }
  }
}

/** Holds Ctrl-C until `work` ends: a created resource's ID has to reach wrangler.jsonc first. */
export async function holdSignals(work) {
  return withCleanup(() => {}, async () => {
    holds += 1;
    try {
      return await work();
    } finally {
      holds -= 1;
      if (holds === 0 && pendingSignal) leave(pendingSignal);
    }
  });
}

/** Gives `use` the path of a private file with these secrets for `wrangler deploy --secrets-file`, gone when `use` ends. */
export async function withSecretsFile(secrets, use) {
  let directory;
  return withCleanup(() => { if (directory) rmSync(directory, { recursive: true, force: true }); }, async () => {
    directory = mkdtempSync(join(tmpdir(), "dinkus-deploy-"));
    chmodSync(directory, 0o700);
    const file = join(directory, "secrets.json");
    writeFileSync(file, JSON.stringify(secrets), { mode: 0o600, flag: "wx" });
    return use(file);
  });
}
