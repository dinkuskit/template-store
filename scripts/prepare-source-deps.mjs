import { readFileSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";

// Commerce's source, for its storefront helpers and types: the store's own pin, and the release the playground runs
// (dinkuskit.playgroundPlugins.commerce), whose storage and seed helpers have to match that release.

const root = resolve(import.meta.dirname, "..");
const sourceRoot = resolve(root, ".artifacts/source-deps");
const { sourcePins, playgroundPlugins } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).dinkuskit ?? {};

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

async function prepare(name, { repository, commit } = {}) {
  if (repository !== "https://github.com/dinkuskit/commerce.git" || !/^[0-9a-f]{40}$/u.test(commit)) {
    throw new Error("package.json Commerce source pins must be the public git repository and a full commit.");
  }
  const target = resolve(sourceRoot, name);
  const observed = git(["rev-parse", "HEAD"], target, true);
  if (observed.status !== 0 || observed.stdout.trim() !== commit) {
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
      throw new Error("Prepared Commerce source did not resolve to the exact pinned commit.");
    }
  }
  console.log(`source prep: ${name} ${commit.slice(0, 12)} ready`);
}

await prepare("commerce", sourcePins?.commerce);
await prepare("playground-commerce", playgroundPlugins?.commerce);
