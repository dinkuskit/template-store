import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { stripNestedGit, writePinStamp } from "./pinned-build.mjs";

/*
 * The Registry builds the host checkout proof is written against, each made once from the exact public commit the
 * store pins (package.json dinkuskit.sourcePins) under ignored .artifacts.
 */
const root = resolve(import.meta.dirname, "../..");
const { sourcePins } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).dinkuskit;

function run(command, args, cwd) {
  const done = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (done.status !== 0) throw new Error(`${command} ${args.join(" ")} failed in ${cwd}:\n${`${done.stdout}${done.stderr}`.slice(-2000)}`);
}

/** Commerce's own build marks it as the Registry one; the others are packed the way the Registry packs them. */
async function build(name, dir) {
  if (existsSync(resolve(dir, "package-lock.json"))) {
    run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], dir);
  }
  if (name === "commerce") {
    run("npm", ["run", "build"], dir);
    return;
  }
  const { bundlePlugin } = await import("@emdash-cms/plugin-cli");
  const out = resolve(dir, ".host-build"), { tarballPath } = await bundlePlugin({ dir, outDir: out });
  run("tar", ["-xzf", tarballPath, "-C", out], dir);
}
const files = (name, dir) => (name === "commerce"
  ? { manifest: resolve(dir, "dist/sandbox/manifest.json"), code: resolve(dir, "dist/sandbox/plugin.mjs") }
  : { manifest: resolve(dir, ".host-build/manifest.json"), code: resolve(dir, ".host-build/backend.js") });

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** Longer than any build takes, so a lock this old was left by a stopped one. */
const LOCK_MS = 5 * 60_000;

/** The built plugin and the checkout it came from. Test files run side by side, so the first one builds and the others wait. */
export async function pinnedPlugin(name) {
  const { commit } = sourcePins[name], dir = resolve(root, ".artifacts/host-plugins", name, commit), { manifest, code } = files(name, dir);
  const ready = () => existsSync(manifest) && existsSync(code);
  const lock = `${dir}.lock`;
  while (!ready()) {
    mkdirSync(resolve(dir, ".."), { recursive: true });
    try { mkdirSync(lock); } catch {
      if (Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > LOCK_MS) rmSync(lock, { recursive: true, force: true });
      await sleep(250);
      continue;
    }
    const work = `${dir}.work`;
    try {
      if (ready()) break;
      // Built beside its place and moved there whole, so a stopped build is never taken for a finished one.
      rmSync(work, { recursive: true, force: true });
      mkdirSync(work, { recursive: true });
      run("git", ["init", "--quiet"], work);
      run("git", ["fetch", "--quiet", "--depth", "1", `https://github.com/dinkuskit/${name}.git`, commit], work);
      run("git", ["checkout", "--quiet", "--detach", commit], work);
      await build(name, work);
      writePinStamp(work, commit);
      stripNestedGit(work);
      rmSync(dir, { recursive: true, force: true });
      renameSync(work, dir);
    } finally { rmSync(lock, { recursive: true, force: true }); }
  }
  if (existsSync(dir)) {
    writePinStamp(dir, commit);
    stripNestedGit(dir);
  }
  return { dir, commit, manifest: JSON.parse(readFileSync(manifest, "utf8")), code: readFileSync(code, "utf8") };
}
