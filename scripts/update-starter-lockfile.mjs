#!/usr/bin/env node

/**
 * Brings starter/pnpm-lock.yaml up to date with starter/package.json, from npm alone and away from this repository's
 * workspace. Run it after changing one of the store's versions. It starts from this repository's own pnpm-lock.yaml, so a
 * merchant gets the versions the tests here ran with, also of the packages the store's packages need.
 *
 * `@dinkuskit/host` must be on npm. A missing package, a non-2xx registry answer, or metadata without the published
 * versions fails closed: the existing starter lockfile is left unchanged.
 *
 * Usage: node scripts/update-starter-lockfile.mjs
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const HOST = "@dinkuskit/host";

export async function readPublishedHost(
  fetchImpl = fetch,
  registry = process.env.STARTER_LOCK_REGISTRY || "https://registry.npmjs.org",
) {
  const answer = await fetchImpl(`${registry.replace(/\/$/u, "")}/${HOST.replace("/", "%2f")}`, {
    headers: { accept: "application/vnd.npm.install-v1+json" },
  });
  if (!answer.ok) {
    throw new Error(`npm answered ${answer.status} for ${HOST}; starter/pnpm-lock.yaml was left unchanged`);
  }
  const metadata = await answer.json();
  const latest = metadata?.["dist-tags"]?.latest;
  if (!latest || !metadata?.versions?.[latest]) {
    throw new Error(`${HOST} metadata omitted expected versions; starter/pnpm-lock.yaml was left unchanged`);
  }
  return metadata;
}

export async function updateStarterLockfile({
  fetchImpl = fetch,
  registry,
  starter = resolve(import.meta.dirname, "../starter"),
  rootLockfile = resolve(import.meta.dirname, "../pnpm-lock.yaml"),
} = {}) {
  await readPublishedHost(fetchImpl, registry);
  const pkg = JSON.parse(readFileSync(join(starter, "package.json"), "utf8"));
  if (!pkg.dependencies?.[HOST]) {
    throw new Error(`starter/package.json must depend on ${HOST}; starter/pnpm-lock.yaml was left unchanged`);
  }

  const folder = mkdtempSync(join(tmpdir(), "starter-lock-"));
  try {
    writeFileSync(join(folder, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
    copyFileSync(join(starter, "pnpm-workspace.yaml"), join(folder, "pnpm-workspace.yaml"));
    copyFileSync(rootLockfile, join(folder, "pnpm-lock.yaml"));
    const { status, error } = spawnSync("pnpm", ["install", "--lockfile-only", "--no-frozen-lockfile"], { cwd: folder, stdio: "inherit" });
    if (error) throw error;
    if (status !== 0) {
      process.exitCode = 1;
      return;
    }
    copyFileSync(join(folder, "pnpm-lock.yaml"), join(starter, "pnpm-lock.yaml"));
    console.log("starter/pnpm-lock.yaml: up to date");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const invokedDirectly = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  try {
    await updateStarterLockfile();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
