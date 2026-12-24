#!/usr/bin/env node

/**
 * Brings starter/pnpm-lock.yaml up to date with starter/package.json, from npm alone and away from this repository's
 * workspace. Run it after changing one of the store's versions. It starts from this repository's own pnpm-lock.yaml, so a
 * merchant gets the versions the tests here ran with, also of the packages the store's packages need.
 *
 * While npm has no @dinkuskit/host, the lockfile can't name it: everything else is locked, and `pnpm install
 * --frozen-lockfile` in a store fails until this has run once after the first publish. Nothing is made up in its place.
 *
 * Usage: node scripts/update-starter-lockfile.mjs
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HOST = "@dinkuskit/host";
const starter = resolve(import.meta.dirname, "../starter");
const pkg = JSON.parse(readFileSync(join(starter, "package.json"), "utf8"));

const answer = await fetch(`https://registry.npmjs.org/${HOST.replace("/", "%2f")}`, { headers: { accept: "application/vnd.npm.install-v1+json" } });
if (!answer.ok && answer.status !== 404) throw new Error(`npm answered ${answer.status} for ${HOST}`);

const folder = mkdtempSync(join(tmpdir(), "starter-lock-"));
try {
  if (answer.status === 404) delete pkg.dependencies[HOST];
  writeFileSync(join(folder, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  copyFileSync(join(starter, "pnpm-workspace.yaml"), join(folder, "pnpm-workspace.yaml"));
  copyFileSync(join(starter, "../pnpm-lock.yaml"), join(folder, "pnpm-lock.yaml"));
  const { status, error } = spawnSync("pnpm", ["install", "--lockfile-only", "--no-frozen-lockfile"], { cwd: folder, stdio: "inherit" });
  if (error) throw error;
  if (status !== 0) process.exitCode = 1;
  else {
    copyFileSync(join(folder, "pnpm-lock.yaml"), join(starter, "pnpm-lock.yaml"));
    console.log(answer.status === 404 ? `starter/pnpm-lock.yaml: up to date, without ${HOST}, which npm doesn't have yet` : "starter/pnpm-lock.yaml: up to date");
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
