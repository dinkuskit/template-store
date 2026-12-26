#!/usr/bin/env node
/**
 * Local production preview. Loads `.env` when it is there, including the encryption key Astro
 * preview does not read on its own, and fills in a localhost site address so admin setup can run.
 * A value already in the shell wins. Deploy and Registry builds still require their own HTTPS address.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";

const root = join(import.meta.dirname, "..");
const envPath = join(root, ".env");
if (existsSync(envPath)) {
  const saved = parseEnv(readFileSync(envPath, "utf8"));
  for (const [name, value] of Object.entries(saved)) {
    if (process.env[name] === undefined) process.env[name] = value;
  }
}

const args = process.argv.slice(2);
const portFlag = args.findIndex((arg) => arg === "--port");
const port = (portFlag >= 0 ? args[portFlag + 1] : undefined) || process.env.PORT || "4321";
if (!process.env.EMDASH_SITE_URL?.trim() && process.env.DINKUS_HOSTING_PROFILE !== "cloudflare") {
  process.env.EMDASH_SITE_URL = `http://localhost:${port}`;
}

const astro = join(dirname(createRequire(import.meta.url).resolve("astro/package.json")), "bin/astro.mjs");
const child = spawn(process.execPath, [astro, "preview", ...args], { cwd: root, env: process.env, stdio: "inherit" });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
