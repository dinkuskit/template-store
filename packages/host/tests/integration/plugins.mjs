import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";

/*
 * The Registry builds the host is written against, each made once from its exact public commit under ignored
 * .artifacts. These are the merged contracts, not releases: the store's own pins (package.json) are older.
 */
const root = resolve(import.meta.dirname, "../../../..");
const PINS = {
  commerce: "7a012546f3042decc49a98f2d2cc3f4beae3934d",
  payments: "129108c3a11de7db22a1ab82faa609c6e535f71e",
  ship: "86f2497fd74fbe049f02ef6d5a51d4f692784db9",
};

function run(command, args, cwd) {
  const done = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (done.status !== 0) throw new Error(`${command} ${args.join(" ")} failed in ${cwd}:\n${`${done.stdout}${done.stderr}`.slice(-2000)}`);
}

/** Commerce's own build marks it as the Registry one; the others are packed the way the Registry packs them. */
async function build(name, dir) {
  if (name === "commerce") {
    run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], dir);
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
  const commit = PINS[name], dir = resolve(root, ".artifacts/host-plugins", name, commit), { manifest, code } = files(name, dir);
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
      rmSync(dir, { recursive: true, force: true });
      renameSync(work, dir);
    } finally { rmSync(lock, { recursive: true, force: true }); }
  }
  return { dir, commit, manifest: JSON.parse(readFileSync(manifest, "utf8")), code: readFileSync(code, "utf8") };
}
