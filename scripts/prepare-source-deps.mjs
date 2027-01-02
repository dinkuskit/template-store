import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { headOf, stripNestedGit, writePinStamp } from "./lib/pinned-build.mjs";

// The source of the Commerce release the playground runs (dinkuskit.playgroundPlugins.commerce), whose storage and seed
// helpers have to match that release. Only the playground and its tests need it: a store takes Commerce from npm.

const root = resolve(import.meta.dirname, "..");
const sourceRoot = resolve(root, ".artifacts/source-deps");
const { playgroundPlugins, sourcePins } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).dinkuskit ?? {};

function git(args, cwd = root, allowFailure = false) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: allowFailure ? "pipe" : "inherit",
  });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`git ${args[0]} failed with status ${result.status ?? "unknown"}`);
  }
  return result;
}

const ALLOWED_SOURCE_REPOS = new Set([
  "https://github.com/dinkuskit/commerce.git",
  "https://github.com/dinkuskit/inventory.git",
]);

async function prepare(name, { repository, commit } = {}) {
  if (!ALLOWED_SOURCE_REPOS.has(repository) || !/^[0-9a-f]{40}$/u.test(commit)) {
    throw new Error(`package.json's ${name} source pin must be a public DinkusKit git repository and a full commit.`);
  }
  const target = resolve(sourceRoot, name);
  if (headOf(target) !== commit) {
    if (!target.startsWith(`${sourceRoot}/`)) {
      throw new Error("Refusing to replace a source dependency outside .artifacts/source-deps.");
    }
    rmSync(target, { recursive: true, force: true });
    await mkdir(dirname(target), { recursive: true });
    git(["init", target]);
    git(["remote", "add", "origin", repository], target);
    git(["fetch", "--depth", "1", "origin", commit], target);
    git(["checkout", "--detach", "FETCH_HEAD"], target);
    const verified = git(["rev-parse", "HEAD"], target, true);
    if (verified.status !== 0 || verified.stdout.trim() !== commit) {
      throw new Error(`Prepared ${name} source did not resolve to the exact pinned commit.`);
    }
  }
  writePinStamp(target, commit);
  stripNestedGit(target);
  console.log(`source prep: ${name} ${commit.slice(0, 12)} ready`);
}

await prepare("playground-commerce", playgroundPlugins?.commerce);
await prepare("proof-inventory", sourcePins?.inventory);
// Proof-only domain barrel: omits Cloudflare/admin handlers that import zod outside node_modules.
writeFileSync(
  resolve(sourceRoot, "proof-inventory/proof-entry.ts"),
  [
    'export * from "./service/src/domain/opening-balance.ts";',
    'export * from "./service/src/domain/location-registry.ts";',
    'export * from "./service/src/domain/inventory-read.ts";',
    'export * from "./service/src/features/managed-sku/index.ts";',
    'export * from "./service/src/features/stock-adjustment/index.ts";',
    'export * from "./service/src/features/stock-transfer/index.ts";',
    'export * from "./service/src/features/stock-reservation/index.ts";',
    'export * from "./service/src/features/checkout-inventory/index.ts";',
    'export * from "./service/src/application/set-opening-balance.ts";',
    'export * from "./service/src/application/location-registry.ts";',
    'export * from "./service/src/application/read-inventory.ts";',
    'export * from "./service/src/storage/inventory-store.ts";',
    "",
  ].join("\n"),
);
