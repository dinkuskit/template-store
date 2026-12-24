import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

/**
 * The settings a store may keep in `.env` that EmDash does not read from there: it copies only EMDASH_ENCRYPTION_KEY.
 * None is a secret, and nothing else in the file is used or named.
 */
export const STORE_ENV_NAMES = Object.freeze(["DINKUS_STOREFRONT_PROFILE", "EMDASH_SITE_URL", "DINKUS_EMAIL_FROM"]);

/** Fills in those settings from `.env`. One the shell, CI or `pnpm run deploy` already set always wins, even empty. */
export function loadStoreEnv(root, env = process.env) {
  const path = resolve(root, ".env");
  if (!existsSync(path)) return;
  const saved = parseEnv(readFileSync(path, "utf8"));
  for (const name of STORE_ENV_NAMES) {
    const value = saved[name]?.trim();
    if (value && env[name] === undefined) env[name] = value;
  }
}
